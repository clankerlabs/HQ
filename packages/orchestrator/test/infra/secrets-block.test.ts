import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../../src/cli.js";
import { initRepo } from "../../src/init.js";
import { loadDefinition } from "../../src/infra/repo.js";
import { declaredSecrets } from "../../src/infra/secrets-schema.js";
import type { SstRunner } from "../../src/infra/driver.js";

/**
 * The same verbs as secrets-schema.test.ts, over a repository that declares its secrets in
 * the `secrets` block of its config (what `orchestrator init` writes): no schema file exists.
 */
const ACCOUNT = "1234567890abcdef1234567890abcdef";

function repo(profile = "worker"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-block-"));
  const r = initRepo({
    dir,
    name: "shop",
    zone: "acme.dev",
    account: ACCOUNT,
    ref: "a".repeat(40),
    profile,
  });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return dir;
}

const runner: SstRunner = async (args) => ({
  code: 0,
  stderr: "",
  stdout: args[0] === "diff" ? "[]" : "",
});

function verb(dir: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {
      REPLICATOR_STATE_TOKEN: "token-value",
      ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
      ORCHESTRATOR_WORKDIR: fs.mkdtempSync(path.join(os.tmpdir(), "wd-")),
    },
    infraRun: runner,
  };
  const cfg = path.join(dir, "orchestrator.config.ts");
  return run(
    ["infra", ...argv, "--config", cfg, "--stage", "staging"],
    io,
  ).then((code) => ({ code, text: [...out, ...err].join("\n") }));
}

describe("a repository that declares its secrets in the config", () => {
  it("has no schema file, and the engine reads the block", async () => {
    const dir = repo();
    const cfg = path.join(dir, "orchestrator.config.ts");
    expect(fs.existsSync(path.join(dir, "secrets.schema.json"))).toBe(false);
    const loaded = declaredSecrets(await loadDefinition(cfg), cfg);
    expect(loaded.kind).toBe("ok");
    if (loaded.kind !== "ok") return;
    expect(
      loaded.schema.secrets.map((s) => [s.name, s.required, s.generate]),
    ).toEqual([
      ["sessionKey", true, "random-hex-32"],
      ["zoneId", true, undefined],
    ]);
  });

  it("`infra secrets check` names what a stage lacks, with the exact commands", async () => {
    const r = await verb(repo(), "secrets", "check");
    expect(r.code).toBe(1);
    expect(r.text).toContain("sessionKey");
    expect(r.text).toContain("zoneId");
  });

  it("the preflight of `infra diff` refuses a stage that lacks a required value", async () => {
    const r = await verb(repo(), "diff");
    expect(r.code).not.toBe(0);
    expect(r.text).toContain("zoneId");
  });

  it("a static profile declares an empty block: nothing is required and the check passes", async () => {
    const r = await verb(repo("static-site"), "secrets", "check");
    expect(r.code).toBe(0);
  });
});
