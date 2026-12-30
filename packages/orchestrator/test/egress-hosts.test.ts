import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../src/cli.js";
import {
  EGRESS_BASELINE_ALLOW,
  EGRESS_DNS_PASSTHROUGH,
  EGRESS_IMAGE,
} from "../src/container/egress.js";
import {
  dockerfileBaseImages,
  egressHosts,
  readDockerfiles,
  readProviderPlugins,
  type EgressInput,
} from "../src/egress/hosts.js";
import { readImageSources } from "../src/egress/sources.js";
import { baseImageRef, gatewayImageRepository } from "../src/replica.js";
import {
  CADDY_IMAGE_PINNED,
  CLOUDFLARED_IMAGE_PINNED,
  TRAEFIK_IMAGE_PINNED,
} from "../src/host/layout.js";
import { initHost } from "../src/init-host.js";
import {
  REDIS_IMAGE,
  REDIS_REST_IMAGE,
  S3_IMAGE,
  S3_INIT_IMAGE,
} from "../src/pod/build.js";
import { accessProvider } from "../src/providers/access/index.js";
import type { HostSpec } from "../src/schema/host.js";
import { registryHost } from "../src/schema/safe.js";
import { freshSpec, loadSpec, REPO_ROOT } from "./helpers/specs.js";

/**
 * `egress hosts`: the hosts a host needs, computed from the pin file, the images, the fleet and the
 * gateway. The acceptance: the list for the live run's host (the `docker` profile, images
 * built on the machine) holds `cdn.playwright.dev`, the host the live run found by failing.
 */

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "egress-hosts-"));

/** The live run's host: what `init host --profile docker` writes. */
function liveRunHost(): { spec: HostSpec; file: string; dir: string } {
  const dir = tmp();
  const r = initHost({ dir, profile: "docker", id: "local" });
  expect(r.ok).toBe(true);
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
      expect(why).toContain(
        `the engine: the provider plugin of @pulumi/${name}`,
      );
  });
});

describe("the engine's infrastructure program", () => {
  it("is fetched from its release, served from GitHub's assets", () => {
    const why = (host: string) =>
      egressHosts(input(liveRunHost().spec, { plugins: [] })).find(
        (h) => h.host === host,
      )?.why;
    expect(why("github.com")).toContain(
      "the engine: the infrastructure program it runs",
    );
    expect(why("release-assets.githubusercontent.com")).toContain(
      "where that release is served",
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
      expect({ host, listed: list.includes(host) }).toEqual({
        host,
        listed: true,
      });
    // Names that are this machine are never listed: the gateway answers on gateway.localhost.
    expect(list.filter((h) => /localhost|^127\./.test(h))).toEqual([]);
    // One host per line: sorted, no repeats, nothing that is not a name.
    expect([...list].sort()).toEqual(list);
    expect(new Set(list).size).toBe(list.length);
    for (const h of list) expect(h).toMatch(/^(\*\.)?[a-z0-9.-]+\.[a-z]+$/);
  });

  it("says why each host is listed", () => {
    const hosts = egressHosts(input(liveRunHost().spec));
    const why = (h: string) => hosts.find((x) => x.host === h)?.why ?? [];
    expect(why("cdn.playwright.dev").join("\n")).toMatch(
      /images\/sources\.json: Playwright's Chromium download/,
    );
    expect(why("registry-1.docker.io").join("\n")).toContain(
      "images/base/Dockerfile, which builds the pods' image",
    );
    expect(why("get.pulumi.com").join("\n")).toContain(
      "the provider plugin of @pulumi/cloudflare",
    );
    for (const h of hosts) expect(h.why.length).toBeGreaterThan(0);
  });

  it("a host that pulls its images from a registry reaches the registry, not the downloads of a build", () => {
    const spec = freshSpec({
      gateway: { host: "gateway.acme.example", imageTag: "v2.0.0" },
    } as Parameters<typeof freshSpec>[0]);
    const hosts = egressHosts(input(spec));
    const list = hosts.map((h) => h.host);
    expect(list).toEqual(
      expect.arrayContaining([
        "ghcr.io",
        "pkg-containers.githubusercontent.com",
        "registry-1.docker.io",
      ]),
    );
    for (const built of ["cdn.playwright.dev", "storage.googleapis.com"])
      expect(list).not.toContain(built);
    const why = (h: string) =>
      hosts.find((x) => x.host === h)?.why.join("\n") ?? "";
    // The apt repositories are the server's (the engine installs Docker and Tailscale on a server it
    // owns), not the image build's.
    expect(why("download.docker.com")).toContain("the server's docker's apt");
    expect(why("download.docker.com")).not.toContain("(amd64)");
    expect(why("pkgs.tailscale.com")).toContain("the server's tailscale's apt");
    // The tunnel's client comes from Docker Hub (the ingress names its image).
    expect(why("registry-1.docker.io")).toContain("cloudflare/cloudflared");
    expect(why("ghcr.io")).toContain("(the gateway)");
    // Its gateway's public name is reached by pods and people, and the gateway calls GitHub.
    expect(why("gateway.acme.example")).toContain("the gateway");
    expect(why("token.actions.githubusercontent.com")).toContain("the gateway");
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
    expect(offered).toContain("mcp.stripe.com");
    expect(names(input(host({ host: "tools.acme.example" })))).toEqual(
      expect.arrayContaining(offered),
    );
    // By the reason, not the name: a host may be needed for something else too (npm's registry is).
    const reasons = Object.values(readImageSources(REPO_ROOT).runtime.tools);
    const said = (i: ReturnType<typeof input>) =>
      egressHosts(i).filter((h) =>
        h.why.some((w) => reasons.some((r) => w.includes(r))),
      );
    expect(said(input(host({ host: "tools.acme.example" })))).toHaveLength(
      offered.length,
    );
    expect(said(input(host()))).toEqual([]);
  });

  it("each seam states what it reaches: the tunnel's edge, the tailnet, the server's apt repositories", () => {
    // The small team's host: Hetzner, a Cloudflare tunnel, Tailscale.
    const spec = loadSpec(
      path.join(REPO_ROOT, "examples/teams/small-team/.hq/hosts/acme-dev.yml"),
    );
    const hosts = egressHosts(input(spec));
    const why = (h: string) =>
      hosts.find((x) => x.host === h)?.why.join("\n") ?? "";
    expect(why("region1.v2.argotunnel.com")).toMatch(
      /the ingress: .*tunnel edge \(port 7844/,
    );
    expect(why("region2.v2.argotunnel.com")).toContain("the ingress");
    for (const h of [
      "controlplane.tailscale.com",
      "login.tailscale.com",
      "log.tailscale.com",
      "*.tailscale.com",
    ])
      expect({ h, why: why(h) }).toEqual({
        h,
        why: expect.stringContaining("the private network"),
      });
    // A server the engine owns: Docker and Tailscale from their apt repositories, sysbox from its
    // release (followed to where GitHub serves release assets).
    expect(why("download.docker.com")).toContain(
      "the server's docker's apt key",
    );
    expect(why("pkgs.tailscale.com")).toContain(
      "the server's tailscale's apt repository",
    );
    expect(why("github.com")).toContain("only with `host converge --sysbox`");
    expect(why("release-assets.githubusercontent.com")).toContain("sysbox");
    // No ACME authority: the tunnel carries the certificates.
    expect(hosts.map((h) => h.host)).not.toContain(
      "acme-v02.api.letsencrypt.org",
    );
  });

  it("a host that terminates its own TLS reaches its ACME authority, the one it names when it names one", () => {
    const direct = loadSpec(path.join(REPO_ROOT, "examples/.hq/hosts/ssh.yml"));
    const caddy = loadSpec(
      path.join(REPO_ROOT, "examples/.hq/hosts/caddy-direct.yml"),
    );
    const list = (s: HostSpec) => names(input(s));
    expect(list(direct)).toContain("acme-v02.api.letsencrypt.org");
    expect(list(direct)).not.toContain("acme.zerossl.com");
    expect(list(caddy)).toEqual(
      expect.arrayContaining([
        "acme-v02.api.letsencrypt.org",
        "acme.zerossl.com",
      ]),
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
    expect(list(staged)).toContain("acme-staging-v02.api.letsencrypt.org");
    expect(list(staged)).not.toContain("acme-v02.api.letsencrypt.org");
    // No private network here, so no tailnet names (its apt repository is the converge's).
    expect(list(direct)).not.toContain("controlplane.tailscale.com");
    expect(list(direct)).not.toContain("*.tailscale.com");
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
    expect(reaches.length).toBeGreaterThan(0);
    for (const host of reaches)
      expect({ host, covered: covered(host) }).toEqual({ host, covered: true });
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
    expect(why("github.com")).toContain("the pods clone acme/web");
    expect(why("github.com")).toContain("the pods clone acme/api");
    expect(why("api.github.com")).toContain(
      "the engine reads acme/api's dev-container file",
    );
    expect(why("api.github.com")).toContain("discovers repositories");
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
    for (const host of EGRESS_BASELINE_ALLOW) expect(list).toContain(host);
    expect(list).toEqual(
      expect.arrayContaining([
        "get.pulumi.com",
        "api.github.com",
        "plugins.other.dev",
      ]),
    );
  });

  it("reads a Dockerfile's base images, not its stages", () => {
    expect(
      dockerfileBaseImages(
        [
          "FROM node:22@sha256:aa AS app",
          "FROM app AS server",
          "FROM --platform=linux/amd64 ghcr.io/x/y:1",
          "FROM node:22@sha256:aa",
        ].join("\n"),
      ),
    ).toEqual(["node:22@sha256:aa", "ghcr.io/x/y:1"]);
    expect(
      dockerfileBaseImages(
        fs.readFileSync(
          path.join(REPO_ROOT, "apps/gateway/Dockerfile"),
          "utf8",
        ),
      ).map(registryHost),
    ).toEqual(["docker.io"]);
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
    expect(() => readImageSources(dir)).toThrow(
      /files\.overmind\.amd64: an asset carries exactly one checksum/,
    );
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
      expect(await run(["egress", "hosts", "--host", file], io)).toBe(0);
      expect(out).toContain("cdn.playwright.dev");
      expect(out.every((l) => !l.includes(" "))).toBe(true);
      expect(err.join("\n")).toMatch(/no fleet file at .*pass --fleet/);

      out.length = 0;
      expect(await run(["egress", "hosts", "--host", file, "--json"], io)).toBe(
        0,
      );
      const parsed = JSON.parse(out.join("\n")) as {
        host: string;
        hosts: { host: string; why: string[] }[];
      };
      expect(parsed.host).toBe("local");
      expect(parsed.hosts.map((h) => h.host)).toContain("cdn.playwright.dev");

      err.length = 0;
      expect(
        await run(
          ["egress", "hosts", "--host", file, "--fleet", "missing.yml"],
          io,
        ),
      ).toBe(1);
      expect(err.join("\n")).toMatch(/missing\.yml does not exist/);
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
    expect(registries.length).toBeGreaterThan(2);
    for (const registry of registries) {
      const served = Object.keys(sources.registries[registry] ?? {});
      expect({ registry, layers: served.length > 1 }).toEqual({
        registry,
        layers: true,
      });
    }
  });

  /**
   * LIVE, opt-in (`HQ_LIVE_REGISTRIES=1`, curl on the PATH, the network open to the registries): for
   * one pinned image of each registry, ask for a layer the way a pull does and check that the host the
   * registry redirects to is one the pin file lists for it. A registry that moves its layers to a new
   * host fails here, before an allowlist pasted from `egress hosts` fails a pull.
   */
  const live = process.env.HQ_LIVE_REGISTRIES === "1";
  (live ? it : it.skip).each(
    Object.keys(readImageSources(REPO_ROOT).registries).map((registry) => {
      const ref = PULLED.find(
        (r) => registryHost(r) === registry && r.includes("@sha256:"),
      );
      return [registry, ref] as const;
    }),
  )(
    "%s redirects a layer to a host the pin file lists",
    (registry, ref) => {
      expect(ref).toBeDefined();
      const host = new URL(layerRedirect(ref!)).hostname;
      const listed = Object.keys(sources.registries[registry]!);
      expect({ registry, host, listed: listed.includes(host) }).toEqual({
        registry,
        host,
        listed: true,
      });
    },
    60_000,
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
