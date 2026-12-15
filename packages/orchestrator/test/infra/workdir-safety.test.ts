import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { workdirFor } from "../../src/infra/workdir.js";

/**
 * The work folder holds the entry the binary EXECUTES, so it must never
 * be a path another local user can pre-create. The base is the caller's own
 * (`ORCHESTRATOR_WORKDIR`, the runner's temp) or a fresh `mkdtemp` folder, and
 * every level below it is made 0700 or refused.
 */
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "wd-safety-"));
// A folder owned by someone else can be made only by a process that may chown to another id: root,
// and not root inside a user namespace that maps one id (scripts/loopback.sh), where the id is unmapped.
function canChownToAnother(): boolean {
  if (typeof process.getuid !== "function" || process.getuid() !== 0)
    return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-chown-"));
  try {
    fs.chownSync(dir, 65534, 65534);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const isRoot = canChownToAnother();

describe("the work folder is private to the caller", () => {
  it("creates every level 0700 under a base the caller names", () => {
    const base = scratch();
    const dir = workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base });
    expect(dir).toBe(path.join(base, "orchestrator", "app", "staging"));
    for (const d of [
      path.join(base, "orchestrator"),
      path.join(base, "orchestrator", "app"),
    ])
      expect(fs.statSync(d).mode & 0o777).toBe(0o700);
    // the stage's own folder is the caller's to make, inside the private parent
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("reuses a folder it made earlier", () => {
    const base = scratch();
    const a = workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base });
    const b = workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base });
    expect(b).toBe(a);
  });

  it("with no base named, uses a fresh mkdtemp folder (never /tmp/orchestrator/<app>/<stage>), the same one for the whole process", () => {
    const a = workdirFor("app", "staging", {});
    const b = workdirFor("app", "production", {});
    expect(a).not.toBe(
      path.join(os.tmpdir(), "orchestrator", "app", "staging"),
    );
    const base = path.dirname(path.dirname(path.dirname(a)));
    expect(path.dirname(path.dirname(path.dirname(b)))).toBe(base);
    expect(fs.statSync(base).mode & 0o777).toBe(0o700);
    expect(path.basename(base)).toMatch(/^orchestrator-/);
  });

  it("refuses a `orchestrator` folder that is a symlink (the path was pre-created for it)", () => {
    const base = scratch();
    const elsewhere = scratch();
    fs.symlinkSync(elsewhere, path.join(base, "orchestrator"), "dir");
    expect(() =>
      workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base }),
    ).toThrow(/symbolic link/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses a stage folder that is a symlink", () => {
    const base = scratch();
    const elsewhere = scratch();
    fs.mkdirSync(path.join(base, "orchestrator", "app"), { recursive: true });
    fs.symlinkSync(
      elsewhere,
      path.join(base, "orchestrator", "app", "staging"),
    );
    expect(() =>
      workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base }),
    ).toThrow(/symbolic link/);
  });

  it("refuses a folder anyone else can write to", () => {
    const base = scratch();
    const open = path.join(base, "orchestrator");
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o777);
    expect(() =>
      workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base }),
    ).toThrow(/writable by others/);
  });

  (isRoot ? it : it.skip)("refuses a folder another user owns", () => {
    const base = scratch();
    const foreign = path.join(base, "orchestrator");
    fs.mkdirSync(foreign, { mode: 0o755 });
    fs.chownSync(foreign, 65534, 65534);
    expect(() =>
      workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base }),
    ).toThrow(/owned by another user/);
  });
});
