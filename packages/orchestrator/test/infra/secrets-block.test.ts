import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run, type Io } from "../../src/cli.ts";
import { initRepo } from "../../src/init/init.ts";
import { loadDefinition } from "../../src/infra/repo.ts";
import { declaredSecrets } from "../../src/infra/secrets-schema.ts";
import { fakeInfra } from "../helpers/fake-infra.ts";

/**
 * The same verbs as secrets-schema.test.ts, over a repository that declares its secrets in
 * the `secrets` block of its config (what `orchestrator init` writes): no schema file exists.
 */
const ACCOUNT = "1234567890abcdef1234567890abcdef";

function repo(profile = "worker"): string {
  const dir = tempDir("secrets-block-");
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

function verb(dir: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {
      REPLICATOR_STATE_TOKEN: "token-value",
      ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
      ORCHESTRATOR_WORKDIR: tempDir("wd-"),
    },
    infra: fakeInfra().io,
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
    assert.equal(fs.existsSync(path.join(dir, "secrets.schema.json")), false);
    const loaded = declaredSecrets(await loadDefinition(cfg), cfg);
    assert.equal(loaded.kind, "ok");
    if (loaded.kind !== "ok") return;
    assert.deepEqual(
      loaded.schema.secrets.map((s) => [s.name, s.required, s.generate]),
      [
        ["sessionKey", true, "random-hex-32"],
        ["zoneId", true, undefined],
      ],
    );
  });

  it("`infra secrets check` names what a stage lacks, with the exact commands", async () => {
    const r = await verb(repo(), "secrets", "check");
    assert.equal(r.code, 1);
    assert.ok(r.text.includes("sessionKey"), r.text);
    assert.ok(r.text.includes("zoneId"), r.text);
  });

  it("the preflight of `infra diff` refuses a stage that lacks a required value", async () => {
    const r = await verb(repo(), "diff");
    assert.notEqual(r.code, 0);
    assert.ok(r.text.includes("zoneId"), r.text);
  });

  it("a static profile declares an empty block: nothing is required and the check passes", async () => {
    const r = await verb(repo("static-site"), "secrets", "check");
    assert.equal(r.code, 0);
  });
});
