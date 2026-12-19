import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../src/cli.js";
import {
  egressHosts,
  readDockerfiles,
  readProviderPlugins,
} from "../src/egress/hosts.js";
import { readImageSources } from "../src/egress/sources.js";
import {
  FEATURE_NAMES,
  featureFlags,
  parseFeatures,
  resolveFeatureId,
} from "../src/features/catalog.js";
import {
  featuresBuildImages,
  installOrder,
  optionWords,
  readFeatureManifest,
  renderFeatureDockerfile,
  type FeatureManifest,
} from "../src/features/build.js";
import { renderMachineImageBuild } from "../src/host/images.js";
import { readDevcontainer } from "../src/devcontainer/read.js";
import { initHost } from "../src/init-host.js";
import type { HostSpec } from "../src/schema/host.js";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * The Features the engine ships (images/features/src): which ids a dev-container file may name, what a
 * file's `features` turns on, the image `hq features build` renders for exactly those, and what a pod
 * that asks for Claude Code only has to download (no Chromium).
 */
const MOSH = "ghcr.io/clankerlabs/features/mosh:1";
const CLAUDE = "ghcr.io/clankerlabs/features/claude-code:1";
const DIND = "ghcr.io/devcontainers/features/docker-in-docker:2";

const manifests = (names: readonly string[]): Record<string, FeatureManifest> =>
  Object.fromEntries(names.map((n) => [n, readFeatureManifest(REPO_ROOT, n)]));

describe("which `features` a dev-container file may name", () => {
  it("an engine Feature by its reference (any owner and tag), the standard docker-in-docker as inner-docker, and sshd as nothing", () => {
    expect(resolveFeatureId(MOSH)).toBe("mosh");
    expect(resolveFeatureId("ghcr.io/acme/features/claude-code")).toBe(
      "claude-code",
    );
    expect(
      resolveFeatureId(
        "ghcr.io/acme/features/claude-code@sha256:" + "a".repeat(64),
      ),
    ).toBe("claude-code");
    expect(resolveFeatureId(DIND)).toBe("inner-docker");
    expect(resolveFeatureId("ghcr.io/devcontainers/features/sshd:1")).toBe(
      "sshd",
    );
    for (const bad of [
      "ghcr.io/devcontainers/features/node:1",
      "ghcr.io/acme/features/nope:1",
      "mosh",
      "./local-feature",
    ])
      expect({ bad, id: resolveFeatureId(bad) }).toEqual({
        bad,
        id: undefined,
      });
  });

  it("parses the file's object into requests with their options, once each", () => {
    const r = parseFeatures({
      [MOSH]: {},
      [CLAUDE]: { version: "2.1.278" },
      [DIND]: {},
      "ghcr.io/devcontainers/features/sshd:1": {},
    });
    expect(r.errors).toEqual([]);
    expect(r.features.map((f) => f.name)).toEqual([
      "mosh",
      "claude-code",
      "inner-docker",
    ]);
    expect(r.features[1]!.options).toEqual({ version: "2.1.278" });
    expect(featureFlags(r.features)).toEqual({ innerDocker: true, mosh: true });
    expect(featureFlags([])).toEqual({ innerDocker: false, mosh: false });
  });

  it("refuses a Feature the engine does not ship, options that are not an object, and one Feature named twice", () => {
    const r = parseFeatures({
      "ghcr.io/devcontainers/features/node:1": {},
      [MOSH]: "yes",
      "ghcr.io/a/features/codex:1": {},
      "ghcr.io/b/features/codex:2": {},
    });
    expect(r.errors).toHaveLength(3);
    expect(r.errors[0]).toContain(
      "`ghcr.io/devcontainers/features/node:1` is refused",
    );
    expect(r.errors[0]).toContain(FEATURE_NAMES.join(", "));
    expect(r.errors[1]).toContain("takes an object of options");
    expect(r.errors[2]).toContain("are the same Feature (codex)");
    expect(parseFeatures([]).errors[0]).toContain("must be an object");
    expect(parseFeatures(undefined)).toEqual({ features: [], errors: [] });
  });
});

describe("the image `hq features build` renders", () => {
  it("is the slim base plus the asked Features in dependency order, one layer each, with their containerEnv", () => {
    const names = ["local-ci", "inner-docker", "claude-code"];
    const requests = parseFeatures(
      Object.fromEntries(
        names.map((n) => [`ghcr.io/clankerlabs/features/${n}:1`, {}]),
      ),
    ).features;
    const m = manifests(names);
    // No shipped Feature needs another at install time, so the file's order stands...
    expect(installOrder(requests, m).map((r) => r.name)).toEqual(names);
    // ...until one says it must come after another (the specification's `installsAfter`, by id).
    m["local-ci"] = { ...m["local-ci"]!, installsAfter: [DIND] };
    expect(installOrder(requests, m).map((r) => r.name)).toEqual([
      "inner-docker",
      "local-ci",
      "claude-code",
    ]);
    const text = renderFeatureDockerfile({
      from: "localhost/hq/factory-slim:1",
      requests,
      manifests: m,
    });
    expect(text.split("\n").filter((l) => l.startsWith("FROM "))).toEqual([
      "FROM localhost/hq/factory-slim:1",
    ]);
    const runs = text.split("\n").filter((l) => l.startsWith("RUN "));
    expect(runs).toEqual(
      ["inner-docker", "local-ci", "claude-code"].map(
        (n) =>
          `RUN --mount=type=bind,from=features,target=/tmp/factory-features /tmp/factory-features/install-feature.sh /tmp/factory-features/src/${n}`,
      ),
    );
    // Nothing of a Feature that was not asked for.
    expect(text).not.toMatch(
      /playwright|preview-browser|tailscale|postgres|overmind/,
    );
  });

  it("passes the options the file gives, quoted, after checking them against the manifest", () => {
    const m = manifests(["claude-code"]);
    const [request] = parseFeatures({
      [CLAUDE]: { version: "2.1.278", acpVersion: "0.100.0" },
    }).features;
    expect(optionWords(m["claude-code"]!, request!)).toEqual([
      "version=2.1.278",
      "acpVersion=0.100.0",
    ]);
    expect(
      renderFeatureDockerfile({
        from: "x:1",
        requests: [request!],
        manifests: m,
      }),
    ).toContain("src/claude-code 'version=2.1.278' 'acpVersion=0.100.0'");
    const bad = (options: Record<string, string | boolean>, why: RegExp) =>
      expect(() =>
        optionWords(m["claude-code"]!, {
          name: "claude-code",
          id: CLAUDE,
          options,
        }),
      ).toThrow(why);
    bad({ nope: "1" }, /has no option `nope`/);
    bad({ version: true }, /is a string/);
    bad(
      { version: "1; rm -rf /" },
      /holds a character an option value does not/,
    );
  });

  it("names the machine's CA build argument again, right after FROM, before any Feature runs", () => {
    const text = renderFeatureDockerfile({
      from: "localhost/hq/factory-slim:1",
      requests: parseFeatures({ [CLAUDE]: {} }).features,
      manifests: manifests(["claude-code"]),
    });
    const lines = text.split("\n");
    const from = lines.findIndex((l) => l.startsWith("FROM "));
    expect(lines[from + 1]).toBe("ARG NODE_EXTRA_CA_CERTS");
    expect(from).toBeLessThan(lines.findIndex((l) => l.startsWith("RUN ")));
  });

  it("sets a Feature's containerEnv as ENV", () => {
    const m = manifests(["mosh", "preview-browser"]);
    const requests = parseFeatures({
      [MOSH]: {},
      "ghcr.io/x/features/preview-browser:1": {},
    }).features;
    const text = renderFeatureDockerfile({
      from: "x:1",
      requests,
      manifests: m,
    });
    expect(text).toContain('ENV LANG="C.UTF-8"');
    expect(text).toContain(
      'ENV PLAYWRIGHT_BROWSERS_PATH="/opt/factory/browsers"',
    );
  });

  it("is built after the slim stage (unless --from names a base), as the build script's second image, from stdin, with the Features as a named context", () => {
    const requests = parseFeatures({ [CLAUDE]: {} }).features;
    const images = featuresBuildImages({
      tag: "ghcr.io/acme/app:factory",
      slimTag: "localhost/hq/factory-slim:1",
      requests,
      manifests: manifests(["claude-code"]),
    });
    expect(images.map((i) => i.ref)).toEqual([
      "localhost/hq/factory-slim:1",
      "ghcr.io/acme/app:factory",
    ]);
    expect(images[0]).toMatchObject({
      dockerfile: "images/base/Dockerfile",
      target: "slim",
    });
    const script = renderMachineImageBuild(images, "/opt/hq");
    expect(script).toContain("--target 'slim'");
    expect(script).toContain("--build-context features='images/features'");
    expect(script).toContain("--file - --tag 'ghcr.io/acme/app:factory'");
    expect(script).toMatch(
      /<<'HQ_DOCKERFILE'\n# syntax=docker\/dockerfile:1\n[\s\S]*FROM localhost\/hq\/factory-slim:1[\s\S]*\nHQ_DOCKERFILE\n/,
    );
    expect(spawnSync("bash", ["-n"], { input: script }).status).toBe(0);
    const from = featuresBuildImages({
      tag: "t:1",
      slimTag: "s:1",
      from: "ghcr.io/acme/base:1",
      requests,
      manifests: manifests(["claude-code"]),
    });
    expect(from.map((i) => i.ref)).toEqual(["t:1"]);
    expect(from[0]!.inline).toContain("FROM ghcr.io/acme/base:1");
  });
});

describe("what a pod that asks for Claude Code only has to download", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "features-egress-"));
  const r = initHost({ dir, profile: "docker", id: "here" });
  const spec: HostSpec = r.spec!;
  const hosts = (features?: string[]): string[] =>
    egressHosts({
      spec,
      sources: readImageSources(REPO_ROOT, features),
      dockerfiles: readDockerfiles(spec, REPO_ROOT),
      plugins: readProviderPlugins(),
    }).map((h) => h.host);

  it("lists Chromium's hosts for the default image and not for Claude Code alone", () => {
    const all = hosts();
    expect(all).toContain("cdn.playwright.dev");
    expect(all).toContain("playwright.download.prss.microsoft.com");
    const only = hosts(["claude-code"]);
    expect(only).not.toContain("cdn.playwright.dev");
    expect(only).not.toContain("playwright.download.prss.microsoft.com");
    expect(only).not.toContain("download.docker.com");
    expect(only).not.toContain("pkgs.tailscale.com");
    // What Claude Code does need is still there: the registry its package comes from.
    expect(only).toContain("registry.npmjs.org");
    expect(only.length).toBeLessThan(all.length);
    // A Feature that downloads Chromium brings the hosts back.
    expect(hosts(["claude-code", "preview-browser"])).toContain(
      "cdn.playwright.dev",
    );
  });

  it("`egress hosts --devcontainer <file>` reads the Features from the file", async () => {
    const file = path.join(dir, "devcontainer.json");
    const hostFile = path.join(dir, r.written[0]!);
    const list = async (
      features: Record<string, unknown>,
    ): Promise<string[]> => {
      fs.writeFileSync(
        file,
        JSON.stringify({ image: "ghcr.io/acme/app:factory", features }),
      );
      const out: string[] = [];
      const cwd = process.cwd();
      process.chdir(dir);
      try {
        expect(
          await run(
            ["egress", "hosts", "--host", hostFile, "--devcontainer", file],
            { out: (s) => out.push(s), err: () => {}, env: {} },
          ),
        ).toBe(0);
      } finally {
        process.chdir(cwd);
      }
      return out;
    };
    const claude = await list({ [CLAUDE]: {} });
    expect(claude).not.toContain("cdn.playwright.dev");
    expect(claude).toContain("registry.npmjs.org");
    expect(
      await list({ [CLAUDE]: {}, "ghcr.io/x/features/preview-browser:1": {} }),
    ).toContain("cdn.playwright.dev");
  });
});

describe("features list", () => {
  it("prints every Feature with its version, and --json its options and flag", async () => {
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: () => {}, env: {} };
    expect(await run(["features", "list"], io)).toBe(0);
    expect(out).toHaveLength(FEATURE_NAMES.length);
    expect(out.find((l) => l.startsWith("claude-code"))).toMatch(
      /^claude-code\s+1\.0\.0\s+/,
    );
    out.length = 0;
    expect(await run(["features", "list", "--json"], io)).toBe(0);
    const rows = JSON.parse(out.join("")) as {
      name: string;
      options: Record<string, unknown>;
      flag?: string;
    }[];
    expect(rows.map((x) => x.name)).toEqual([...FEATURE_NAMES].sort());
    expect(rows.find((x) => x.name === "inner-docker")!.flag).toBe(
      "innerDocker",
    );
    expect(rows.find((x) => x.name === "claude-code")!.options).toEqual({
      version: "2.1.351",
      acpVersion: "0.100.0",
    });
  });
});

describe("`features build --print`", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "features-print-"));
  const file = path.join(dir, "devcontainer.json");
  const print = async (
    args: string[],
  ): Promise<{ code: number; out: string[]; err: string[] }> => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(
      ["features", "build", "--devcontainer", file, ...args],
      {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        env: {},
      },
    );
    return { code, out, err };
  };

  it("prints the Dockerfile of the Features the file asks for, builds nothing, and needs no host or tag", async () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        image: "ghcr.io/acme/app:factory",
        features: { [CLAUDE]: {} },
      }),
    );
    const { code, out } = await print(["--print"]);
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("ARG NODE_EXTRA_CA_CERTS");
    expect(text).toContain(
      "install-feature.sh /tmp/factory-features/src/claude-code",
    );
    expect(text).not.toContain("preview-browser");
    expect(text).toMatch(/^FROM \S+factory-slim:\S+$/m);
    expect(text).toContain("--target slim");
    expect(text).toContain("--build-context features=images/features");
  });

  it("builds onto the image --from names, without asking for the slim stage", async () => {
    fs.writeFileSync(file, JSON.stringify({ features: { [CLAUDE]: {} } }));
    const { code, out } = await print([
      "--print",
      "--from",
      "ghcr.io/acme/base:1",
      "--tag",
      "t:1",
    ]);
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/^FROM ghcr.io\/acme\/base:1$/m);
    expect(text).not.toContain("--target slim");
  });

  it("is refused without --print when there is no host", async () => {
    fs.writeFileSync(file, JSON.stringify({ features: { [CLAUDE]: {} } }));
    const { code, err } = await print(["--tag", "t:1"]);
    expect(code).not.toBe(0);
    expect(err.join("\n")).toMatch(/--host/);
  });
});

describe("a file whose image is built on the slim base", () => {
  const base = {
    image: "ghcr.io/acme/app:factory",
    forwardPorts: [3000],
    portsAttributes: { "3000": { label: "web" } },
    customizations: {
      orchestrator: {
        image: { base: "ghcr.io/acme/factory-slim:1" },
        services: { postgres: { databases: ["app"] } },
      },
    },
  };
  const read = (doc: Record<string, unknown>) =>
    readDevcontainer(JSON.stringify(doc), {
      label: "devcontainer.json",
      hostRef: "./hosts/here.yml",
      repo: { name: "app", url: "https://github.com/acme/app" },
    });

  it("is warned that services.postgres needs the postgres Feature, because `features` installs nothing by itself", () => {
    const r = read({ ...base, features: { [CLAUDE]: {} } });
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.warnings.join("\n")).toMatch(
      /services\.postgres.*`postgres` Feature.*installs nothing by itself.*hq features build/,
    );
  });

  it("is warned the same when it names no Features at all", () => {
    expect(read(base).warnings.join("\n")).toMatch(
      /needs the `postgres` Feature/,
    );
  });

  it("is not warned when the Feature is named, or when the image is built on the default base (it carries every Feature)", () => {
    const named = read({
      ...base,
      features: { "ghcr.io/x/features/postgres:1": {} },
    });
    expect(named.warnings.join("\n")).not.toMatch(/postgres/);
    const dflt = read({
      ...base,
      customizations: {
        orchestrator: { services: base.customizations.orchestrator.services },
      },
      features: { [MOSH]: {} },
    });
    expect(dflt.warnings.join("\n")).not.toMatch(/installs nothing/);
  });
});
