/**
 * `images/features/install-feature.sh` is the engine's one definition of "install a Dev Container Feature"
 * (https://containers.dev/implementors/features/): the base image's default stage, `hq features build`
 * and the Feature tests all run it. This holds the protocol on a throwaway Feature: options arrive as
 * upper-case variables with the declared default, an unknown option, a value of the wrong type or one
 * outside an `enum` is refused before install.sh runs, `containerEnv` is in the install's environment,
 * and `_REMOTE_USER` names the developer.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

const RUNNER = path.resolve(
  import.meta.dirname,
  "../images/features/install-feature.sh",
);

function feature(manifest: Record<string, unknown>, install: string): string {
  const dir = tempDir("feature-");
  fs.writeFileSync(
    path.join(dir, "devcontainer-feature.json"),
    JSON.stringify({ id: "probe", version: "1.0.0", ...manifest }),
  );
  fs.writeFileSync(
    path.join(dir, "install.sh"),
    `#!/usr/bin/env bash\nset -euo pipefail\n${install}\n`,
  );
  return dir;
}

const run = (dir: string, ...options: string[]) =>
  spawnSync("bash", [RUNNER, dir, ...options], {
    encoding: "utf8",
    env: { ...process.env, FEATURE_USER: "nobody" },
  });

const MANIFEST = {
  options: {
    version: { type: "string", default: "1.2.3" },
    acpVersion: { type: "string", default: "0.1.0" },
    mode: { type: "string", default: "fast", enum: ["fast", "slow"] },
    flag: { type: "boolean", default: false },
  },
  containerEnv: { PROBE_ENV: "from-the-manifest" },
};
const SCRIPT = `echo "VERSION=$VERSION ACPVERSION=$ACPVERSION MODE=$MODE FLAG=$FLAG ENV=$PROBE_ENV USER=$_REMOTE_USER PWD=$(basename "$PWD")"`;

describe("install-feature.sh", () => {
  const dir = feature(MANIFEST, SCRIPT);

  it("gives install.sh the declared defaults, the containerEnv and the user, from the Feature's own folder", () => {
    const r = run(dir);
    assert.equal(r.status, 0);
    assert.ok(
      r.stdout.includes(
        `VERSION=1.2.3 ACPVERSION=0.1.0 MODE=fast FLAG=false ENV=from-the-manifest USER=nobody PWD=${path.basename(dir)}`,
      ),
      r.stdout,
    );
  });

  it("passes an option as the upper-case variable of its name, camel case included", () => {
    const r = run(
      dir,
      "version=9.9.9",
      "acpVersion=8.8.8",
      "mode=slow",
      "flag=true",
    );
    assert.equal(r.status, 0);
    assert.ok(
      r.stdout.includes("VERSION=9.9.9 ACPVERSION=8.8.8 MODE=slow FLAG=true"),
      r.stdout,
    );
  });

  it("refuses an option the Feature does not declare, naming the ones it has", () => {
    const r = run(dir, "nope=1");
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes("probe has no option 'nope'"), r.stderr);
    assert.ok(r.stderr.includes("acpVersion, flag, mode, version"), r.stderr);
    assert.ok(!r.stdout.includes("VERSION="), r.stdout);
  });

  it("refuses a value outside an enum, and a boolean that is not true or false", () => {
    const e = run(dir, "mode=medium");
    assert.equal(e.status, 1);
    assert.ok(
      e.stderr.includes("is one of fast, slow, got 'medium'"),
      e.stderr,
    );
    const b = run(dir, "flag=yes");
    assert.equal(b.status, 1);
    assert.ok(b.stderr.includes("is true or false"), b.stderr);
  });

  it("refuses an option that is not name=value", () => {
    const r = run(dir, "version");
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes("an option is name=value"), r.stderr);
  });

  it("stops when install.sh fails, with its status", () => {
    const failing = feature({}, "exit 7");
    assert.equal(run(failing).status, 7);
  });

  it("refuses a folder with no manifest or no install script", () => {
    const empty = tempDir("feature-");
    assert.equal(run(empty).status, 1);
    fs.writeFileSync(path.join(empty, "devcontainer-feature.json"), "{}");
    const r = run(empty);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes("install.sh is not there"), r.stderr);
  });
});
