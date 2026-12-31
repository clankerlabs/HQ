import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import {
  checkStackOutputs,
  describeVerdict,
  SECRET_PLACEHOLDER,
} from "../src/app/outputs-gate.ts";
import { OUTPUT_ALLOW_LIST } from "../src/host/program.ts";

/**
 * The no-secret-outputs GATE as the reusable workflow runs it:
 * the pure check, and the stdin script `scripts/no-secret-outputs.ts`
 * EXECUTED the way `orchestrator-deploy.yml` pipes `pulumi stack output --json`
 * into it. It shares the allow-list with the engine's own post-`up`
 * assertion (host/stack.ts), so this is the second reader's contract.
 */
const SCRIPT = path.join(
  import.meta.dirname,
  "..",
  "scripts",
  "no-secret-outputs.ts",
);

function runGate(stdin: string) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: stdin,
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("checkStackOutputs", () => {
  it("accepts the four allowed keys and an empty stack (after `host down`)", () => {
    assert.deepEqual(
      checkStackOutputs({
        serverIp: "1.2.3.4",
        tunnelId: "t",
        tailscaleHostname: "h",
        hostSpec: { id: "x" },
      }),
      { ok: true, extra: [], secret: [] },
    );
    assert.deepEqual(checkStackOutputs({}), {
      ok: true,
      extra: [],
      secret: [],
    });
  });

  it("refuses a key outside the allow-list", () => {
    const v = checkStackOutputs({ serverIp: "1.2.3.4", tunnelToken: "x" });
    assert.equal(v.ok, false);
    assert.deepEqual(v.extra, ["tunnelToken"]);
    assert.ok(
      describeVerdict(v)?.includes(
        `outside the allow-list: tunnelToken (allowed: ${OUTPUT_ALLOW_LIST.join(", ")})`,
      ),
    );
  });

  it("refuses an allowed key whose value the CLI rendered as [secret], nested included", () => {
    const v = checkStackOutputs({
      serverIp: SECRET_PLACEHOLDER,
      hostSpec: { compute: { token: SECRET_PLACEHOLDER } },
      tunnelId: ["ok", SECRET_PLACEHOLDER],
    });
    assert.equal(v.ok, false);
    assert.deepEqual(v.secret.sort(), ["hostSpec", "serverIp", "tunnelId"]);
    assert.ok(describeVerdict(v)?.includes("secret outputs"));
  });
});

describe("scripts/no-secret-outputs.ts (executed)", () => {
  it("exits 0 on a clean document and names the keys", () => {
    const r = runGate(JSON.stringify({ serverIp: "1.2.3.4", tunnelId: "t" }));
    assertParts(r, { code: 0 });
    assert.ok(
      r.out.includes("no-secret-outputs: OK (2 output(s): serverIp, tunnelId)"),
      r.out,
    );
  });

  it("treats empty stdin as no outputs", () => {
    assertParts(runGate(""), { code: 0 });
  });

  it("exits 1 with a ::error:: naming an extra key", () => {
    const r = runGate(
      JSON.stringify({ serverIp: "1.2.3.4", sshPrivateKey: "x" }),
    );
    assert.equal(r.code, 1);
    assert.match(r.err, /::error::no-secret-outputs: .*sshPrivateKey/);
  });

  it("exits 1 on a secret placeholder and on non-JSON", () => {
    assert.equal(
      runGate(JSON.stringify({ hostSpec: SECRET_PLACEHOLDER })).code,
      1,
    );
    const r = runGate("not json");
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("stdin is not JSON"), r.err);
  });
});
