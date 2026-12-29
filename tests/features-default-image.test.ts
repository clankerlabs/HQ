/**
 * The base image is split into Dev Container Features (https://containers.dev/implementors/features/),
 * one folder each under `images/features/src`, and the default image is the slim stage plus every one of
 * them. This holds the three things that must stay one thing:
 *
 *   - the folder, the Dockerfile's default stage and the engine's table (`features/catalog.ts`) name the
 *     SAME Features, so a Feature added in one place and not the others fails here;
 *   - each Feature is a well-formed one (a manifest, an install.sh that stops on any error, a test, an
 *     exact-version pin file) and names its downloads only in its own pin file;
 *   - the slim stage carries none of them: nothing a developer chooses is in the base.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ENGINE_FEATURES,
  FEATURE_NAMES,
  resolveFeatureId,
  type EngineFeature,
} from "../packages/orchestrator/src/features/catalog.js";
import {
  featureNames,
  readFeaturePins,
} from "../packages/orchestrator/src/egress/sources.js";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), "utf8");
const FEATURES = featureNames(ROOT);
const DOCKERFILE = read("images/base/Dockerfile");
const SLIM = DOCKERFILE.slice(0, DOCKERFILE.indexOf("FROM os AS factory-base"));
const DEFAULT_STAGE = DOCKERFILE.slice(
  DOCKERFILE.indexOf("FROM os AS factory-base"),
);
const manifest = (name: string) =>
  JSON.parse(read(`images/features/src/${name}/devcontainer-feature.json`)) as {
    id: string;
    version: string;
    name: string;
    description: string;
    options?: Record<
      string,
      { type: string; default: unknown; enum?: string[] }
    >;
    containerEnv?: Record<string, string>;
    installsAfter?: string[];
    customizations?: {
      orchestrator?: { engineFlag?: string; standardIds?: string[] };
    };
  };
/** The Dockerfile without its comment lines. */
const code = (text: string): string =>
  text
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

describe("the Features of the base image", () => {
  it("are the folders of images/features/src, and the engine's table names the same ones", () => {
    expect(FEATURES.length).toBeGreaterThanOrEqual(12);
    expect([...FEATURE_NAMES].sort()).toEqual(FEATURES);
  });

  it.each(FEATURES)(
    "%s: a manifest, an install script, a test and a pin file",
    (name) => {
      const m = manifest(name);
      expect(m.id).toBe(name);
      expect(m.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(m.name.length).toBeGreaterThan(0);
      expect(m.description.length).toBeGreaterThan(20);
      for (const [option, o] of Object.entries(m.options ?? {})) {
        expect({
          option,
          type: ["string", "boolean"].includes(o.type),
        }).toEqual({
          option,
          type: true,
        });
        expect(typeof o.default).toBe(o.type);
      }
      const install = path.join(
        ROOT,
        "images/features/src",
        name,
        "install.sh",
      );
      expect(fs.statSync(install).mode & 0o111).not.toBe(0);
      const text = fs.readFileSync(install, "utf8");
      expect(text.startsWith("#!/usr/bin/env bash\n")).toBe(true);
      expect(text).toMatch(/^set -euo pipefail$/m);
      expect(spawnSync("bash", ["-n", install]).status).toBe(0);
      // The Feature's test, in the layout `devcontainer features test` reads (test/<id>/test.sh).
      const test = path.join(ROOT, "images/features/test", name, "test.sh");
      expect(fs.existsSync(test)).toBe(true);
      expect(fs.readFileSync(test, "utf8")).toContain(
        "source dev-container-features-test-lib",
      );
      expect(spawnSync("bash", ["-n", test]).status).toBe(0);
      // The pin file parses, and every version in it is exact.
      const pins = readFeaturePins(ROOT, name);
      for (const f of Object.values(pins.files))
        expect(f.version).toMatch(/^\d+\.\d+\.\d+$/);
      // A Feature is installed by a script and a pin file; a download is named only in the pin file.
      expect(text.match(/https?:\/\/[^\s"'`)<>{}\\]+/g) ?? []).toEqual([]);
    },
  );

  it.each(FEATURES)(
    "%s: the engine's table says what its manifest says",
    (name) => {
      const row = ENGINE_FEATURES[
        name as keyof typeof ENGINE_FEATURES
      ] as EngineFeature;
      const meta = manifest(name).customizations?.orchestrator ?? {};
      expect(meta.engineFlag).toBe(row.flag);
      expect(meta.standardIds ?? []).toEqual(row.standardIds ?? []);
    },
  );

  it("every `installsAfter` is a Feature id the engine knows (the Dev Containers CLI refuses a bare name as a legacy Feature)", () => {
    for (const name of FEATURES)
      for (const after of manifest(name).installsAfter ?? [])
        expect({
          name,
          after,
          known: resolveFeatureId(after) !== undefined,
        }).toEqual({
          name,
          after,
          known: true,
        });
  });
});

describe("the default image (the last stage of images/base/Dockerfile)", () => {
  it("installs every Feature of the folder exactly once, through the one runner, in an order that respects `installsAfter`", () => {
    const installed = [
      ...DEFAULT_STAGE.matchAll(
        /install-feature\.sh \/tmp\/factory-features\/src\/([a-z-]+)/g,
      ),
    ].map((m) => m[1]!);
    expect([...installed].sort()).toEqual(FEATURES);
    for (const name of installed)
      for (const id of manifest(name).installsAfter ?? []) {
        const after = resolveFeatureId(id) as string;
        if (installed.includes(after))
          expect({
            name,
            after,
            ok: installed.indexOf(after) < installed.indexOf(name),
          }).toEqual({
            name,
            after,
            ok: true,
          });
      }
    // From the build's own context, never kept in a layer.
    expect(DEFAULT_STAGE).toContain(
      "--mount=type=bind,source=images/features,target=/tmp/factory-features",
    );
    expect(DEFAULT_STAGE).not.toMatch(/^COPY images\/features/m);
  });

  it("sets each Feature's containerEnv as ENV, and only those", () => {
    const envs = DEFAULT_STAGE.split("\n")
      .filter((l) => l.startsWith("ENV "))
      .join(" ");
    for (const name of FEATURES)
      for (const [k, v] of Object.entries(manifest(name).containerEnv ?? {}))
        expect({ name, env: envs.includes(`${k}=${v}`) }).toEqual({
          name,
          env: true,
        });
    const wanted = new Set(
      FEATURES.flatMap((n) => Object.keys(manifest(n).containerEnv ?? {})),
    );
    const set = [...envs.matchAll(/\b([A-Z][A-Z0-9_]*)=/g)].map((m) => m[1]!);
    expect(set.filter((k) => !wanted.has(k))).toEqual([]);
  });

  it("is built from the distro stage the slim base is built from, and the engine's own files are laid over both last", () => {
    expect(DOCKERFILE).toMatch(
      /^FROM \$\{BASE_REGISTRY\}\/node:22-bookworm-slim@sha256:[0-9a-f]{64} AS os$/m,
    );
    expect(DOCKERFILE).toMatch(/^FROM os AS factory-base$/m);
    expect(DOCKERFILE.match(/^FROM /gm)?.length).toBe(5); // egress, os, engine, slim, factory-base
    expect(DOCKERFILE).toMatch(
      /^FROM os AS slim\nCOPY --from=engine \/out\/ \/$/m,
    );
    // A release changes the engine's files and no Feature: before the Features they would make every
    // build install all of them again, and every host pull them again.
    expect(
      DEFAULT_STAGE.match(/^COPY --from=engine \/out\/ \/$/gm),
    ).toHaveLength(1);
    expect(DEFAULT_STAGE.indexOf("COPY --from=engine")).toBeGreaterThan(
      DEFAULT_STAGE.lastIndexOf("install-feature.sh"),
    );
    // The one file a Feature's install reads is in the distro stage, and no other file of this tree is.
    const os = DOCKERFILE.slice(0, DOCKERFILE.indexOf("FROM os AS engine"));
    expect(
      [...os.matchAll(/^COPY (?!--from)(?:--\S+ )*(\S+)/gm)].map((m) => m[1]),
    ).toEqual(["images/lib/preview-filter.js"]);
  });

  it("lays no closed folder over the image's own: every folder of /out is made before a COPY --chmod could", () => {
    const engine = DOCKERFILE.slice(
      DOCKERFILE.indexOf("FROM os AS engine"),
      DOCKERFILE.indexOf("FROM os AS slim"),
    );
    const made = /^RUN mkdir -p (.+)$/m.exec(engine)![1]!.split(" ");
    expect(engine.indexOf("RUN mkdir -p")).toBeLessThan(
      engine.indexOf("\nCOPY "),
    );
    for (const m of engine.matchAll(/^COPY --chmod=\S+ \S+\s+(\/out\/\S+)$/gm))
      expect(made).toContain(path.posix.dirname(m[1]!));
  });
});

describe("the machine's CA reaches every stage that downloads", () => {
  it("names the build argument again in the default stage, because an ARG does not carry into a later stage", () => {
    expect(SLIM).toMatch(/^ARG NODE_EXTRA_CA_CERTS$/m);
    expect(DEFAULT_STAGE).toMatch(
      /^FROM os AS factory-base\n(?:.*\n)*?ARG NODE_EXTRA_CA_CERTS$/m,
    );
    // And before the first Feature runs, or its download would not trust the CA.
    expect(DEFAULT_STAGE.indexOf("ARG NODE_EXTRA_CA_CERTS")).toBeLessThan(
      DEFAULT_STAGE.indexOf("install-feature.sh"),
    );
  });
});

describe("the slim stage", () => {
  it("carries no tool a developer chooses: no agent, browser, Docker, Tailscale, database or mosh", () => {
    const text = code(SLIM);
    for (const bad of [
      "docker-ce",
      "tailscale",
      "mosh",
      "overmind",
      "postgresql",
      "playwright",
      "chromium",
      "claude-code",
      "@openai/codex",
      "antigravity",
      "@vercel/board",
      "run-local-ci",
      "tsx@",
      "python3",
    ])
      expect({ bad, found: text.includes(bad) }).toEqual({ bad, found: false });
  });

  it("carries what every container needs: Node, pnpm, sshd, git, tmux, jq and the engine's scripts", () => {
    for (const need of [
      "node:22-bookworm-slim",
      "corepack install --global",
      "openssh-server",
      "git",
      "tmux",
      "jq",
      "/opt/factory/entrypoint.sh",
      "/usr/local/bin/hq",
    ])
      expect(SLIM).toContain(need);
  });
});
