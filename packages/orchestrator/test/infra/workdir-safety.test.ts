import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { workdirFor } from "../../src/infra/workdir.ts";

/**
 * The work folder holds the entry the binary EXECUTES, so it must never
 * be a path another local user can pre-create. The base is the caller's own
 * (`ORCHESTRATOR_WORKDIR`, the runner's temp) or a fresh `mkdtemp` folder, and
 * every level below it is made 0700 or refused.
 */
const scratch = () => tempDir("wd-safety-");
// A folder owned by someone else can be made only by a process that may chown to another id: root,
// and not root inside a user namespace that maps one id (scripts/loopback.sh), where the id is unmapped.
function canChownToAnother(): boolean {
  if (typeof process.getuid !== "function" || process.getuid() !== 0)
    return false;
  const dir = tempDir("wd-chown-");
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
    assert.equal(dir, path.join(base, "orchestrator", "app", "staging"));
    for (const d of [
      path.join(base, "orchestrator"),
      path.join(base, "orchestrator", "app"),
    ])
      assert.equal(fs.statSync(d).mode & 0o777, 0o700);
    // the stage's own folder is the caller's to make, inside the private parent
    assert.equal(fs.existsSync(dir), false);
  });

  it("reuses a folder it made earlier", () => {
    const base = scratch();
    const a = workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base });
    const b = workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base });
    assert.equal(b, a);
  });

  it("with no base named, uses a fresh mkdtemp folder (never /tmp/orchestrator/<app>/<stage>), the same one for the whole process", () => {
    const a = workdirFor("app", "staging", {});
    const b = workdirFor("app", "production", {});
    assert.notEqual(
      a,
      path.join(os.tmpdir(), "orchestrator", "app", "staging"),
    );
    const base = path.dirname(path.dirname(path.dirname(a)));
    assert.equal(path.dirname(path.dirname(path.dirname(b))), base);
    assert.equal(fs.statSync(base).mode & 0o777, 0o700);
    assert.match(path.basename(base), /^orchestrator-/);
  });

  it("refuses a `orchestrator` folder that is a symlink (the path was pre-created for it)", () => {
    const base = scratch();
    const elsewhere = scratch();
    fs.symlinkSync(elsewhere, path.join(base, "orchestrator"), "dir");
    assert.throws(
      () => workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base }),
      { message: /symbolic link/ },
    );
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });

  it("refuses a stage folder that is a symlink", () => {
    const base = scratch();
    const elsewhere = scratch();
    fs.mkdirSync(path.join(base, "orchestrator", "app"), { recursive: true });
    fs.symlinkSync(
      elsewhere,
      path.join(base, "orchestrator", "app", "staging"),
    );
    assert.throws(
      () => workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base }),
      { message: /symbolic link/ },
    );
  });

  it("refuses a folder anyone else can write to", () => {
    const base = scratch();
    const open = path.join(base, "orchestrator");
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o777);
    assert.throws(
      () => workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base }),
      { message: /writable by others/ },
    );
  });

  (isRoot ? it : it.skip)("refuses a folder another user owns", () => {
    const base = scratch();
    const foreign = path.join(base, "orchestrator");
    fs.mkdirSync(foreign, { mode: 0o755 });
    fs.chownSync(foreign, 65534, 65534);
    assert.throws(
      () => workdirFor("app", "staging", { ORCHESTRATOR_WORKDIR: base }),
      { message: /owned by another user/ },
    );
  });
});
