import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import {
  EGRESS_BASELINE_ALLOW,
  EGRESS_DNS_PASSTHROUGH,
  EGRESS_IMAGE,
} from "../src/container/egress.ts";
import {
  dockerfileBaseImages,
  egressHosts,
  readDockerfiles,
  readProviderPlugins,
  type EgressInput,
} from "../src/egress/hosts.ts";
import { readImageSources } from "../src/egress/sources.ts";
import {
  baseImageRef,
  gatewayImageRepository,
} from "../src/replica/replica.ts";
import {
  CADDY_IMAGE_PINNED,
  CLOUDFLARED_IMAGE_PINNED,
  TRAEFIK_IMAGE_PINNED,
} from "../src/host/layout.ts";
import { initHost } from "../src/init/init-host.ts";
import {
  REDIS_IMAGE,
  REDIS_REST_IMAGE,
  S3_IMAGE,
  S3_INIT_IMAGE,
} from "../src/pod/build.ts";
import { accessProvider } from "../src/providers/access/index.ts";
import type { HostSpec } from "../src/schema/host.ts";
import { registryHost } from "../src/schema/safe.ts";
import { freshSpec, loadSpec, REPO_ROOT } from "./helpers/specs.ts";

/**
 * `egress hosts`: the hosts a host needs, computed from the pin file, the images, the fleet and the
 * gateway. The acceptance: the list for the live run's host (the `docker` profile, images
 * built on the machine) holds `cdn.playwright.dev`, the host the live run found by failing.
 */

const tmp = () => tempDir("egress-hosts-");

/** The live run's host: what `init host --profile docker` writes. */
function liveRunHost(): { spec: HostSpec; file: string; dir: string } {
  const dir = tmp();
  const r = initHost({ dir, profile: "docker", id: "local" });
  assert.equal(r.ok, true);
  const file = path.join(dir, r.written[0]!);
  return { spec: r.spec!, file, dir };
}

const input = (
  spec: HostSpec,
  over: Partial<EgressInput> = {},
): EgressInput => ({
  spec,
  sources: readImageSources(REPO_ROOT),
  dockerfiles: readDockerfiles(spec, REPO_ROOT),
  plugins: readProviderPlugins(),
  ...over,
});

const names = (i: EgressInput) => egressHosts(i).map((h) => h.host);

describe("the engine's plugins", () => {
  it("are those of every provider package a program is given, Docker and Command among them", () => {
    const why = egressHosts(input(liveRunHost().spec)).find(
      (h) => h.host === "get.pulumi.com",
    )!.why;
    for (const name of ["cloudflare", "command", "docker", "hcloud", "random"])
      assert.ok(
        why.includes(`the engine: the provider plugin of @pulumi/${name}`),
      );
  });
});

describe("the engine's infrastructure program", () => {
  it("is fetched from its release, served from GitHub's assets", () => {
    const why = (host: string) =>
      egressHosts(input(liveRunHost().spec, { plugins: [] })).find(
        (h) => h.host === host,
      )?.why;
    assert.ok(
      why("github.com")?.includes(
        "the engine: the infrastructure program it runs",
      ),
    );
    assert.ok(
      why("release-assets.githubusercontent.com")?.includes(
        "where that release is served",
      ),
    );
  });
});

describe("egress hosts", () => {
  it("the live run's host: every host the run needed, cdn.playwright.dev among them", () => {
    const list = names(input(liveRunHost().spec));
    for (const host of [
      // The pin file: Playwright's Chromium (found by failing), the apt repositories, the
      // downloads and where GitHub's release assets are served from.
      "cdn.playwright.dev",
      "playwright.download.prss.microsoft.com",
      "deb.debian.org",
      "download.docker.com",
      "pkgs.tailscale.com",
      "registry.npmjs.org",
      "github.com",
      "release-assets.githubusercontent.com",
      "storage.googleapis.com",
      // The base images of the Dockerfiles built here, and Traefik: Docker Hub, its layers on the
      // host a blob request redirects to.
      "registry-1.docker.io",
      "auth.docker.io",
      "production.cloudfront.docker.com",
      // The engine's provider plugins.
      "get.pulumi.com",
    ])
      assert.deepEqual(
        { host, listed: list.includes(host) },
        {
          host,
          listed: true,
        },
      );
    // Names that are this machine are never listed: the gateway answers on gateway.localhost.
    assert.deepEqual(
      list.filter((h) => /localhost|^127\./.test(h)),
      [],
    );
    // One host per line: sorted, no repeats, nothing that is not a name.
    assert.deepEqual([...list].sort(), list);
    assert.equal(new Set(list).size, list.length);
    for (const h of list) assert.match(h, /^(\*\.)?[a-z0-9.-]+\.[a-z]+$/);
  });

  it("says why each host is listed", () => {
    const hosts = egressHosts(input(liveRunHost().spec));
    const why = (h: string) => hosts.find((x) => x.host === h)?.why ?? [];
    assert.match(
      why("cdn.playwright.dev").join("\n"),
      /images\/sources\.json: Playwright's Chromium download/,
    );
    assert.ok(
      why("registry-1.docker.io")
        .join("\n")
        .includes("images/base/Dockerfile, which builds the pods' image"),
    );
    assert.ok(
      why("get.pulumi.com")
        .join("\n")
        .includes("the provider plugin of @pulumi/cloudflare"),
    );
    for (const h of hosts) assert.ok(h.why.length > 0);
  });

  it("a host that pulls its images from a registry reaches the registry, not the downloads of a build", () => {
    const spec = freshSpec({
      gateway: { host: "gateway.acme.example", imageTag: "v2.0.0" },
    } as Parameters<typeof freshSpec>[0]);
    const hosts = egressHosts(input(spec));
    const list = hosts.map((h) => h.host);
    assert.deepEqual(
      [
        "ghcr.io",
        "pkg-containers.githubusercontent.com",
        "registry-1.docker.io",
      ].filter((x) => !list.includes(x)),
      [],
    );
    for (const built of ["cdn.playwright.dev", "storage.googleapis.com"])
      assert.ok(!list.includes(built));
    const why = (h: string) =>
      hosts.find((x) => x.host === h)?.why.join("\n") ?? "";
    // The apt repositories are the server's (the engine installs Docker and Tailscale on a server it
    // owns), not the image build's.
    assert.ok(why("download.docker.com").includes("the server's docker's apt"));
    assert.ok(!why("download.docker.com").includes("(amd64)"));
    assert.ok(
      why("pkgs.tailscale.com").includes("the server's tailscale's apt"),
    );
    // The tunnel's client comes from Docker Hub (the ingress names its image).
    assert.ok(why("registry-1.docker.io").includes("cloudflare/cloudflared"));
    assert.ok(why("ghcr.io").includes("(the gateway)"));
    // Its gateway's public name is reached by pods and people, and the gateway calls GitHub.
    assert.ok(why("gateway.acme.example").includes("the gateway"));
    assert.ok(
      why("token.actions.githubusercontent.com").includes("the gateway"),
    );
  });

  it("the services HQ offers by their own sign-in are listed only for a host that runs the tools server", () => {
    const host = (tools?: { host: string }) =>
      freshSpec({
        gateway: {
          host: "gateway.acme.example",
          imageTag: "v2.0.0",
          ...(tools ? { tools, defaultManagers: ["alice"] } : {}),
        },
      } as Parameters<typeof freshSpec>[0]);
    const offered = Object.keys(readImageSources(REPO_ROOT).runtime.tools);
    assert.ok(offered.includes("mcp.stripe.com"));
    const got = names(input(host({ host: "tools.acme.example" })));
    for (const x of offered) assert.ok(got.includes(x));
    // By the reason, not the name: a host may be needed for something else too (npm's registry is).
    const reasons = Object.values(readImageSources(REPO_ROOT).runtime.tools);
    const said = (i: ReturnType<typeof input>) =>
      egressHosts(i).filter((h) =>
        h.why.some((w) => reasons.some((r) => w.includes(r))),
      );
    assert.equal(
      said(input(host({ host: "tools.acme.example" }))).length,
      offered.length,
    );
    assert.deepEqual(said(input(host())), []);
  });

  it("each seam states what it reaches: the tunnel's edge, the tailnet, the server's apt repositories", () => {
    // The small team's host: Hetzner, a Cloudflare tunnel, Tailscale.
    const spec = loadSpec(
      path.join(REPO_ROOT, "examples/teams/small-team/.hq/hosts/acme-dev.yml"),
    );
    const hosts = egressHosts(input(spec));
    const why = (h: string) =>
      hosts.find((x) => x.host === h)?.why.join("\n") ?? "";
    assert.match(
      why("region1.v2.argotunnel.com"),
      /the ingress: .*tunnel edge \(port 7844/,
    );
    assert.ok(why("region2.v2.argotunnel.com").includes("the ingress"));
    for (const h of [
      "controlplane.tailscale.com",
      "login.tailscale.com",
      "log.tailscale.com",
      "*.tailscale.com",
    ])
      assert.ok(why(h).includes("the private network"), why(h));
    // A server the engine owns: Docker and Tailscale from their apt repositories, sysbox from its
    // release (followed to where GitHub serves release assets).
    assert.ok(
      why("download.docker.com").includes("the server's docker's apt key"),
    );
    assert.ok(
      why("pkgs.tailscale.com").includes(
        "the server's tailscale's apt repository",
      ),
    );
    assert.ok(why("github.com").includes("only with `host converge --sysbox`"));
    assert.ok(why("release-assets.githubusercontent.com").includes("sysbox"));
    // No ACME authority: the tunnel carries the certificates.
    assert.ok(
      !hosts.map((h) => h.host).includes("acme-v02.api.letsencrypt.org"),
    );
  });

  it("a host that terminates its own TLS reaches its ACME authority, the one it names when it names one", () => {
    const direct = loadSpec(path.join(REPO_ROOT, "examples/.hq/hosts/ssh.yml"));
    const caddy = loadSpec(
      path.join(REPO_ROOT, "examples/.hq/hosts/caddy-direct.yml"),
    );
    const list = (s: HostSpec) => names(input(s));
    assert.ok(list(direct).includes("acme-v02.api.letsencrypt.org"));
    assert.ok(!list(direct).includes("acme.zerossl.com"));
    assert.deepEqual(
      ["acme-v02.api.letsencrypt.org", "acme.zerossl.com"].filter(
        (x) => !list(caddy).includes(x),
      ),
      [],
    );
    const staged: HostSpec = {
      ...direct,
      ingress: {
        ...direct.ingress,
        tls: {
          ...direct.ingress.tls!,
          caServer: "https://acme-staging-v02.api.letsencrypt.org/directory",
        },
      },
    };
    assert.ok(list(staged).includes("acme-staging-v02.api.letsencrypt.org"));
    assert.ok(!list(staged).includes("acme-v02.api.letsencrypt.org"));
    // No private network here, so no tailnet names (its apt repository is the converge's).
    assert.ok(!list(direct).includes("controlplane.tailscale.com"));
    assert.ok(!list(direct).includes("*.tailscale.com"));
  });

  it("every name the private network reaches is one a pod's egress proxy resolves through", () => {
    const covered = (host: string) =>
      EGRESS_DNS_PASSTHROUGH.some((p) =>
        p.startsWith("*.")
          ? host.endsWith(p.slice(1)) || host === p
          : host === p,
      );
    const reaches = Object.keys(
      accessProvider({ access: { provider: "tailscale" } }).reaches,
    );
    assert.ok(reaches.length > 0);
    for (const host of reaches)
      assert.deepEqual(
        { host, covered: covered(host) },
        { host, covered: true },
      );
  });

  it("the repositories of the fleet, and discovery, are reached through GitHub", () => {
    const { spec } = liveRunHost();
    const hosts = egressHosts(
      input(spec, {
        repositories: ["https://github.com/acme/web", "acme/api"],
        discovers: true,
      }),
    );
    const why = (h: string) =>
      hosts.find((x) => x.host === h)?.why.join("\n") ?? "";
    assert.ok(why("github.com").includes("the pods clone acme/web"));
    assert.ok(why("github.com").includes("the pods clone acme/api"));
    assert.ok(
      why("api.github.com").includes(
        "the engine reads acme/api's dev-container file",
      ),
    );
    assert.ok(why("api.github.com").includes("discovers repositories"));
  });

  it("lists the pods' egress baseline and every provider plugin's own server", () => {
    const list = names(
      input(liveRunHost().spec, {
        plugins: [
          { name: "@pulumi/random" },
          {
            name: "@acme/pulumi",
            server: "github://api.github.com/acme/pulumi-acme",
          },
          { name: "@other/pulumi", server: "https://plugins.other.dev/x" },
        ],
      }),
    );
    for (const host of EGRESS_BASELINE_ALLOW) assert.ok(list.includes(host));
    assert.deepEqual(
      ["get.pulumi.com", "api.github.com", "plugins.other.dev"].filter(
        (x) => !list.includes(x),
      ),
      [],
    );
  });

  it("reads a Dockerfile's base images, not its stages", () => {
    assert.deepEqual(
      dockerfileBaseImages(
        [
          "FROM node:22@sha256:aa AS app",
          "FROM app AS server",
          "FROM --platform=linux/amd64 ghcr.io/x/y:1",
          "FROM node:22@sha256:aa",
        ].join("\n"),
      ),
      ["node:22@sha256:aa", "ghcr.io/x/y:1"],
    );
    assert.deepEqual(
      dockerfileBaseImages(
        fs.readFileSync(
          path.join(REPO_ROOT, "apps/gateway/Dockerfile"),
          "utf8",
        ),
      ).map(registryHost),
      ["docker.io"],
    );
  });

  it("refuses a pin file that is not one", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "images", "features", "src", "overmind"), {
      recursive: true,
    });
    fs.copyFileSync(
      path.join(REPO_ROOT, "images/sources.json"),
      path.join(dir, "images", "sources.json"),
    );
    const sources = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "images/features/src/overmind/sources.json"),
        "utf8",
      ),
    ) as { files: Record<string, { amd64: { sha256?: string } }> };
    delete sources.files.overmind!.amd64.sha256;
    fs.writeFileSync(
      path.join(dir, "images", "features", "src", "overmind", "sources.json"),
      JSON.stringify(sources),
    );
    assert.throws(() => readImageSources(dir), {
      message: /files\.overmind\.amd64: an asset carries exactly one checksum/,
    });
  });

  it("`egress hosts --host` prints one host per line, and --json says why", async () => {
    const { file, dir } = liveRunHost();
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
      env: {},
    };
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      assert.equal(await run(["egress", "hosts", "--host", file], io), 0);
      assert.ok(out.includes("cdn.playwright.dev"));
      assert.equal(
        out.every((l) => !l.includes(" ")),
        true,
      );
      assert.match(err.join("\n"), /no fleet file at .*pass --fleet/);

      out.length = 0;
      assert.equal(
        await run(["egress", "hosts", "--host", file, "--json"], io),
        0,
      );
      const parsed = JSON.parse(out.join("\n")) as {
        host: string;
        hosts: { host: string; why: string[] }[];
      };
      assert.equal(parsed.host, "local");
      assert.ok(parsed.hosts.map((h) => h.host).includes("cdn.playwright.dev"));

      err.length = 0;
      assert.equal(
        await run(
          ["egress", "hosts", "--host", file, "--fleet", "missing.yml"],
          io,
        ),
        1,
      );
      assert.match(err.join("\n"), /missing\.yml does not exist/);
    } finally {
      process.chdir(cwd);
    }
  });
});

/** Every image the engine pulls from a registry, by digest where it pins one. */
const PULLED = [
  TRAEFIK_IMAGE_PINNED,
  CLOUDFLARED_IMAGE_PINNED,
  CADDY_IMAGE_PINNED,
  EGRESS_IMAGE,
  REDIS_IMAGE,
  REDIS_REST_IMAGE,
  S3_IMAGE,
  S3_INIT_IMAGE,
  baseImageRef(),
  `${gatewayImageRepository()}:latest`,
  ...["images/base/Dockerfile", "apps/gateway/Dockerfile"].flatMap((f) =>
    dockerfileBaseImages(fs.readFileSync(path.join(REPO_ROOT, f), "utf8")),
  ),
];

describe("the registries' layer hosts", () => {
  const sources = readImageSources(REPO_ROOT);

  it("every registry the engine pulls from names where it serves its layers (not its API host alone)", () => {
    const registries = [...new Set(PULLED.map(registryHost))].sort();
    assert.ok(registries.length > 2);
    for (const registry of registries) {
      const served = Object.keys(sources.registries[registry] ?? {});
      assert.deepEqual(
        { registry, layers: served.length > 1 },
        {
          registry,
          layers: true,
        },
      );
    }
  });

  /**
   * LIVE, opt-in (`HQ_LIVE_REGISTRIES=1`, curl on the PATH, the network open to the registries): for
   * one pinned image of each registry, ask for a layer the way a pull does and check that the host the
   * registry redirects to is one the pin file lists for it. A registry that moves its layers to a new
   * host fails here, before an allowlist pasted from `egress hosts` fails a pull.
   */
  const live = process.env.HQ_LIVE_REGISTRIES === "1";
  for (const [registry, ref] of Object.keys(
    readImageSources(REPO_ROOT).registries,
  ).map((registry) => {
    const ref = PULLED.find(
      (r) => registryHost(r) === registry && r.includes("@sha256:"),
    );
    return [registry, ref] as const;
  }))
    (live ? it : it.skip)(
      `${registry} redirects a layer to a host the pin file lists`,
      () => {
        assert.notEqual(ref, undefined);
        const host = new URL(layerRedirect(ref!)).hostname;
        const listed = Object.keys(sources.registries[registry]!);
        assert.deepEqual(
          { registry, host, listed: listed.includes(host) },
          {
            registry,
            host,
            listed: true,
          },
        );
      },
    );
});

/** curl, through whatever proxy the environment names; stops the test on a transport error. */
function curl(args: string[]): string {
  const r = spawnSync("curl", ["-sS", "--max-time", "30", ...args], {
    encoding: "utf8",
  });
  if (r.status !== 0)
    throw new Error(`curl ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
}

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** The `Location` a registry answers a request for the first layer of `ref` (pinned by digest) with. */
function layerRedirect(ref: string): string {
  const registry = registryHost(ref);
  const api = registry === "docker.io" ? "registry-1.docker.io" : registry;
  const [name, digest] = ref.split("@") as [string, string];
  let repo = name.replace(/:[^/:]+$/, "");
  if (repo.startsWith(`${registry}/`)) repo = repo.slice(registry.length + 1);
  if (registry === "docker.io" && !repo.includes("/")) repo = `library/${repo}`;

  const challenge =
    /^www-authenticate: *Bearer (.*)$/im.exec(
      curl(["-o", "/dev/null", "-D", "-", `https://${api}/v2/`]),
    )?.[1] ?? "";
  const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
  const service = /service="([^"]+)"/.exec(challenge)?.[1];
  if (!realm) throw new Error(`${api} named no token realm`);
  const tokenUrl = new URL(realm);
  if (service) tokenUrl.searchParams.set("service", service);
  tokenUrl.searchParams.set("scope", `repository:${repo}:pull`);
  const auth = JSON.parse(curl([tokenUrl.toString()])) as {
    token?: string;
    access_token?: string;
  };
  const bearer = `Authorization: Bearer ${auth.token ?? auth.access_token}`;

  const manifest = (d: string): Record<string, unknown> => {
    const out = curl([
      "-H",
      bearer,
      "-H",
      `Accept: ${MANIFEST_TYPES}`,
      "-w",
      "\n%{http_code}",
      `https://${api}/v2/${repo}/manifests/${d}`,
    ]);
    const code = out.slice(out.lastIndexOf("\n") + 1);
    if (code !== "200")
      throw new Error(
        `${api}/${repo}@${d}: HTTP ${code} ${out.slice(0, 200)} (429 is the registry's rate limit: run again later)`,
      );
    return JSON.parse(out.slice(0, out.lastIndexOf("\n"))) as Record<
      string,
      unknown
    >;
  };
  let m = manifest(digest);
  if (Array.isArray(m.manifests))
    m = manifest((m.manifests as { digest: string }[])[0]!.digest);
  const layer = (m.layers as { digest: string }[])[0]!.digest;
  const [code, location] = curl([
    "-o",
    "/dev/null",
    "-H",
    bearer,
    "-w",
    "%{http_code} %{redirect_url}",
    `https://${api}/v2/${repo}/blobs/${layer}`,
  ]).split(" ") as [string, string | undefined];
  if (!/^30[1278]$/.test(code) || !location)
    throw new Error(
      `${api}/${repo} answered a layer with HTTP ${code}, not a redirect`,
    );
  return location;
}
