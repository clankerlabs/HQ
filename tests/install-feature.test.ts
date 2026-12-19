/**
 * `images/features/install-feature.sh` is the engine's one definition of "install a Dev Container Feature"
 * (https://containers.dev/implementors/features/): the base image's default stage, `hq features build`
 * and the Feature tests all run it. This holds the protocol on a throwaway Feature: options arrive as
 * upper-case variables with the declared default, an unknown option, a value of the wrong type or one
 * outside an `enum` is refused before install.sh runs, `containerEnv` is in the install's environment,
 * and `_REMOTE_USER` names the developer.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const RUNNER = path.resolve(__dirname, "../images/features/install-feature.sh");

function feature(manifest: Record<string, unknown>, install: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feature-"));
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
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      `VERSION=1.2.3 ACPVERSION=0.1.0 MODE=fast FLAG=false ENV=from-the-manifest USER=nobody PWD=${path.basename(dir)}`,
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
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      "VERSION=9.9.9 ACPVERSION=8.8.8 MODE=slow FLAG=true",
    );
  });

  it("refuses an option the Feature does not declare, naming the ones it has", () => {
    const r = run(dir, "nope=1");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("probe has no option 'nope'");
    expect(r.stderr).toContain("acpVersion, flag, mode, version");
    expect(r.stdout).not.toContain("VERSION=");
  });

  it("refuses a value outside an enum, and a boolean that is not true or false", () => {
    const e = run(dir, "mode=medium");
    expect(e.status).toBe(1);
    expect(e.stderr).toContain("is one of fast, slow, got 'medium'");
    const b = run(dir, "flag=yes");
    expect(b.status).toBe(1);
    expect(b.stderr).toContain("is true or false");
  });

  it("refuses an option that is not name=value", () => {
    const r = run(dir, "version");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("an option is name=value");
  });

  it("stops when install.sh fails, with its status", () => {
    const failing = feature({}, "exit 7");
    expect(run(failing).status).toBe(7);
  });

  it("refuses a folder with no manifest or no install script", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "feature-"));
    expect(run(empty).status).toBe(1);
    fs.writeFileSync(path.join(empty, "devcontainer-feature.json"), "{}");
    const r = run(empty);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("install.sh is not there");
  });
});
