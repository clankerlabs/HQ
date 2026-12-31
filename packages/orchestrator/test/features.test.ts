import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import {
  egressHosts,
  readDockerfiles,
  readProviderPlugins,
} from "../src/egress/hosts.ts";
import { readImageSources } from "../src/egress/sources.ts";
import {
  FEATURE_NAMES,
  featureFlags,
  parseFeatures,
  resolveFeatureId,
} from "../src/features/catalog.ts";
import {
  featuresBuildImages,
  installOrder,
  optionWords,
  readFeatureManifest,
  renderFeatureDockerfile,
  type FeatureManifest,
} from "../src/features/build.ts";
import { renderMachineImageBuild } from "../src/host/images.ts";
import { readDevcontainer } from "../src/devcontainer/read.ts";
import { initHost } from "../src/init/init-host.ts";
import type { HostSpec } from "../src/schema/host.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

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
    assert.equal(resolveFeatureId(MOSH), "mosh");
    assert.equal(
      resolveFeatureId("ghcr.io/acme/features/claude-code"),
      "claude-code",
    );
    assert.equal(
      resolveFeatureId(
        "ghcr.io/acme/features/claude-code@sha256:" + "a".repeat(64),
      ),
      "claude-code",
    );
    assert.equal(resolveFeatureId(DIND), "inner-docker");
    assert.equal(
      resolveFeatureId("ghcr.io/devcontainers/features/sshd:1"),
      "sshd",
    );
    for (const bad of [
      "ghcr.io/devcontainers/features/node:1",
      "ghcr.io/acme/features/nope:1",
      "mosh",
      "./local-feature",
    ])
      assert.deepEqual(
        { bad, id: resolveFeatureId(bad) },
        {
          bad,
          id: undefined,
        },
      );
  });

  it("parses the file's object into requests with their options, once each", () => {
    const r = parseFeatures({
      [MOSH]: {},
      [CLAUDE]: { version: "2.1.278" },
      [DIND]: {},
      "ghcr.io/devcontainers/features/sshd:1": {},
    });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(
      r.features.map((f) => f.name),
      ["mosh", "claude-code", "inner-docker"],
    );
    assert.deepEqual(r.features[1]!.options, { version: "2.1.278" });
    assert.deepEqual(featureFlags(r.features), {
      innerDocker: true,
      mosh: true,
    });
    assert.deepEqual(featureFlags([]), { innerDocker: false, mosh: false });
  });

  it("names the Features that are not the engine's, and refuses options that are not an object, and one Feature named twice", () => {
    const r = parseFeatures({
      "ghcr.io/devcontainers/features/node:1": {},
      [MOSH]: "yes",
      "ghcr.io/a/features/codex:1": {},
      "ghcr.io/b/features/codex:2": {},
    });
    assert.deepEqual(r.others, ["ghcr.io/devcontainers/features/node:1"]);
    assert.equal(r.errors.length, 2);
    assert.ok(r.errors[0]?.includes("takes an object of options"));
    assert.ok(r.errors[1]?.includes("are the same Feature (codex)"));
    assert.ok(parseFeatures([]).errors[0]?.includes("must be an object"));
    assert.deepEqual(parseFeatures(undefined), {
      features: [],
      others: [],
      errors: [],
    });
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
    assert.deepEqual(
      installOrder(requests, m).map((r) => r.name),
      names,
    );
    // ...until one says it must come after another (the specification's `installsAfter`, by id).
    m["local-ci"] = { ...m["local-ci"]!, installsAfter: [DIND] };
    assert.deepEqual(
      installOrder(requests, m).map((r) => r.name),
      ["inner-docker", "local-ci", "claude-code"],
    );
    const text = renderFeatureDockerfile({
      from: "localhost/hq/factory-slim:1",
      requests,
      manifests: m,
    });
    assert.deepEqual(
      text.split("\n").filter((l) => l.startsWith("FROM ")),
      ["FROM localhost/hq/factory-slim:1"],
    );
    const runs = text.split("\n").filter((l) => l.startsWith("RUN "));
    assert.deepEqual(
      runs,
      ["inner-docker", "local-ci", "claude-code"].map(
        (n) =>
          `RUN --mount=type=bind,from=features,target=/tmp/factory-features /tmp/factory-features/install-feature.sh /tmp/factory-features/src/${n}`,
      ),
    );
    // Nothing of a Feature that was not asked for.
    assert.doesNotMatch(
      text,
      /playwright|preview-browser|tailscale|postgres|overmind/,
    );
  });

  it("passes the options the file gives, quoted, after checking them against the manifest", () => {
    const m = manifests(["claude-code"]);
    const [request] = parseFeatures({
      [CLAUDE]: { version: "2.1.278", acpVersion: "0.100.0" },
    }).features;
    assert.deepEqual(optionWords(m["claude-code"]!, request!), [
      "version=2.1.278",
      "acpVersion=0.100.0",
    ]);
    assert.ok(
      renderFeatureDockerfile({
        from: "x:1",
        requests: [request!],
        manifests: m,
      }).includes("src/claude-code 'version=2.1.278' 'acpVersion=0.100.0'"),
    );
    const bad = (options: Record<string, string | boolean>, why: RegExp) =>
      assert.throws(
        () =>
          optionWords(m["claude-code"]!, {
            name: "claude-code",
            id: CLAUDE,
            options,
          }),
        { message: why },
      );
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
    assert.equal(lines[from + 1], "ARG NODE_EXTRA_CA_CERTS");
    assert.ok(from < lines.findIndex((l) => l.startsWith("RUN ")));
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
    assert.ok(text.includes('ENV LANG="C.UTF-8"'), text);
    assert.ok(
      text.includes('ENV PLAYWRIGHT_BROWSERS_PATH="/opt/factory/browsers"'),
      text,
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
    assert.deepEqual(
      images.map((i) => i.ref),
      ["localhost/hq/factory-slim:1", "ghcr.io/acme/app:factory"],
    );
    assertParts(images[0], {
      dockerfile: "images/base/Dockerfile",
      target: "slim",
    });
    const script = renderMachineImageBuild(images, "/opt/hq");
    assert.ok(script.includes("--target 'slim'"), script);
    assert.ok(
      script.includes("--build-context features='images/features'"),
      script,
    );
    assert.ok(
      script.includes("--file - --tag 'ghcr.io/acme/app:factory'"),
      script,
    );
    assert.match(
      script,
      /<<'HQ_DOCKERFILE'\n# syntax=docker\/dockerfile:1\n[\s\S]*FROM localhost\/hq\/factory-slim:1[\s\S]*\nHQ_DOCKERFILE\n/,
    );
    assert.equal(spawnSync("bash", ["-n"], { input: script }).status, 0);
    const from = featuresBuildImages({
      tag: "t:1",
      slimTag: "s:1",
      from: "ghcr.io/acme/base:1",
      requests,
      manifests: manifests(["claude-code"]),
    });
    assert.deepEqual(
      from.map((i) => i.ref),
      ["t:1"],
    );
    assert.ok(from[0]!.inline?.includes("FROM ghcr.io/acme/base:1"));
  });
});

describe("what a pod that asks for Claude Code only has to download", () => {
  const dir = tempDir("features-egress-");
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
    assert.ok(all.includes("cdn.playwright.dev"));
    assert.ok(all.includes("playwright.download.prss.microsoft.com"));
    const only = hosts(["claude-code"]);
    assert.ok(!only.includes("cdn.playwright.dev"));
    assert.ok(!only.includes("playwright.download.prss.microsoft.com"));
    assert.ok(!only.includes("download.docker.com"));
    assert.ok(!only.includes("pkgs.tailscale.com"));
    // What Claude Code does need is still there: the registry its package comes from.
    assert.ok(only.includes("registry.npmjs.org"));
    assert.ok(only.length < all.length);
    // A Feature that downloads Chromium brings the hosts back.
    assert.ok(
      hosts(["claude-code", "preview-browser"]).includes("cdn.playwright.dev"),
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
        assert.equal(
          await run(
            ["egress", "hosts", "--host", hostFile, "--devcontainer", file],
            { out: (s) => out.push(s), err: () => {}, env: {} },
          ),
          0,
        );
      } finally {
        process.chdir(cwd);
      }
      return out;
    };
    const claude = await list({ [CLAUDE]: {} });
    assert.ok(!claude.includes("cdn.playwright.dev"));
    assert.ok(claude.includes("registry.npmjs.org"));
    assert.ok(
      (
        await list({ [CLAUDE]: {}, "ghcr.io/x/features/preview-browser:1": {} })
      ).includes("cdn.playwright.dev"),
    );
  });
});

describe("features list", () => {
  it("prints every Feature with its version, and --json its options and flag", async () => {
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: () => {}, env: {} };
    assert.equal(await run(["features", "list"], io), 0);
    assert.equal(out.length, FEATURE_NAMES.length);
    assert.match(
      out.find((l) => l.startsWith("claude-code"))!,
      /^claude-code\s+1\.0\.0\s+/,
    );
    out.length = 0;
    assert.equal(await run(["features", "list", "--json"], io), 0);
    const rows = JSON.parse(out.join("")) as {
      name: string;
      options: Record<string, unknown>;
      flag?: string;
    }[];
    assert.deepEqual(
      rows.map((x) => x.name),
      [...FEATURE_NAMES].sort(),
    );
    assert.equal(
      rows.find((x) => x.name === "inner-docker")!.flag,
      "innerDocker",
    );
    assert.deepEqual(rows.find((x) => x.name === "claude-code")!.options, {
      version: "2.1.351",
      acpVersion: "0.100.0",
    });
  });
});

describe("`features build --print`", () => {
  const dir = tempDir("features-print-");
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
    assert.equal(code, 0);
    const text = out.join("\n");
    assert.ok(text.includes("ARG NODE_EXTRA_CA_CERTS"), text);
    assert.ok(
      text.includes("install-feature.sh /tmp/factory-features/src/claude-code"),
      text,
    );
    assert.ok(!text.includes("preview-browser"), text);
    assert.match(text, /^FROM \S+factory-slim:\S+$/m);
    assert.ok(text.includes("--target slim"), text);
    assert.ok(text.includes("--build-context features=images/features"), text);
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
    assert.equal(code, 0);
    const text = out.join("\n");
    assert.match(text, /^FROM ghcr.io\/acme\/base:1$/m);
    assert.ok(!text.includes("--target slim"), text);
  });

  it("is refused without --print when there is no host", async () => {
    fs.writeFileSync(file, JSON.stringify({ features: { [CLAUDE]: {} } }));
    const { code, err } = await print(["--tag", "t:1"]);
    assert.notEqual(code, 0);
    assert.match(err.join("\n"), /--host/);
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
    assert.match(
      r.warnings.join("\n"),
      /services\.postgres.*`postgres` Feature.*installs nothing by itself.*hq features build/,
    );
  });

  it("is warned the same when it names no Features at all", () => {
    assert.match(
      read(base).warnings.join("\n"),
      /needs the `postgres` Feature/,
    );
  });

  it("is not warned when the Feature is named, or when the image is built on the default base (it carries every Feature)", () => {
    const named = read({
      ...base,
      features: { "ghcr.io/x/features/postgres:1": {} },
    });
    assert.doesNotMatch(named.warnings.join("\n"), /postgres/);
    const dflt = read({
      ...base,
      customizations: {
        orchestrator: { services: base.customizations.orchestrator.services },
      },
      features: { [MOSH]: {} },
    });
    assert.doesNotMatch(dflt.warnings.join("\n"), /installs nothing/);
  });
});
