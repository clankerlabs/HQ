import { spawnSync } from "node:child_process";
import * as path from "node:path";
import {
  checkStackOutputs,
  describeVerdict,
  SECRET_PLACEHOLDER,
} from "../src/outputs-gate.js";
import { OUTPUT_ALLOW_LIST } from "../src/program.js";

/**
 * The no-secret-outputs GATE as the reusable workflow runs it:
 * the pure check, and the stdin script `scripts/no-secret-outputs.ts`
 * EXECUTED the way `orchestrator-deploy.yml` pipes `pulumi stack output --json`
 * into it. It shares the allow-list with the engine's own post-`up`
 * assertion (host/engine.ts), so this is the second reader's contract.
 */
const SCRIPT = path.join(__dirname, "..", "scripts", "no-secret-outputs.ts");
const TSX = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "node_modules",
  ".bin",
  "tsx",
);

function runGate(stdin: string) {
  const r = spawnSync(TSX, [SCRIPT], { input: stdin, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("checkStackOutputs", () => {
  it("accepts the four allowed keys and an empty stack (after `host down`)", () => {
    expect(
      checkStackOutputs({
        serverIp: "1.2.3.4",
        tunnelId: "t",
        tailscaleHostname: "h",
        hostSpec: { id: "x" },
      }),
    ).toEqual({ ok: true, extra: [], secret: [] });
    expect(checkStackOutputs({})).toEqual({ ok: true, extra: [], secret: [] });
  });

  it("refuses a key outside the allow-list", () => {
    const v = checkStackOutputs({ serverIp: "1.2.3.4", tunnelToken: "x" });
    expect(v.ok).toBe(false);
    expect(v.extra).toEqual(["tunnelToken"]);
    expect(describeVerdict(v)).toContain(
      `outside the allow-list: tunnelToken (allowed: ${OUTPUT_ALLOW_LIST.join(", ")})`,
    );
  });

  it("refuses an allowed key whose value the CLI rendered as [secret], nested included", () => {
    const v = checkStackOutputs({
      serverIp: SECRET_PLACEHOLDER,
      hostSpec: { compute: { token: SECRET_PLACEHOLDER } },
      tunnelId: ["ok", SECRET_PLACEHOLDER],
    });
    expect(v.ok).toBe(false);
    expect(v.secret.sort()).toEqual(["hostSpec", "serverIp", "tunnelId"]);
    expect(describeVerdict(v)).toContain("secret outputs");
  });
});

describe("scripts/no-secret-outputs.ts (executed)", () => {
  it("exits 0 on a clean document and names the keys", () => {
    const r = runGate(JSON.stringify({ serverIp: "1.2.3.4", tunnelId: "t" }));
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain(
      "no-secret-outputs: OK (2 output(s): serverIp, tunnelId)",
    );
  });

  it("treats empty stdin as no outputs", () => {
    expect(runGate("")).toMatchObject({ code: 0 });
  });

  it("exits 1 with a ::error:: naming an extra key", () => {
    const r = runGate(
      JSON.stringify({ serverIp: "1.2.3.4", sshPrivateKey: "x" }),
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/::error::no-secret-outputs: .*sshPrivateKey/);
  });

  it("exits 1 on a secret placeholder and on non-JSON", () => {
    expect(runGate(JSON.stringify({ hostSpec: SECRET_PLACEHOLDER })).code).toBe(
      1,
    );
    const r = runGate("not json");
    expect(r.code).toBe(1);
    expect(r.err).toContain("stdin is not JSON");
  });
});
