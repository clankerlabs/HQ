import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import {
  assertNoSecretOutputs,
  checkPolicy,
  checkStageCount,
  policyEnv,
  renderViolations,
  type PolicyViolation,
} from "../../src/infra/policy.ts";
import type { DiffEvent } from "../../src/infra/driver.ts";

const ev = (op: string, type: string, name: string): DiffEvent => ({
  op,
  type,
  urn: `urn:pulumi:s::a::${type}::${name}`,
});

describe("checkPolicy", () => {
  it("lets creates and updates through", () => {
    assert.deepEqual(
      checkPolicy(
        [
          ev("create", "cloudflare:index/r2Bucket:R2Bucket", "b"),
          ev("update", "cloudflare:index/dnsRecord:DnsRecord", "r"),
        ],
        {},
        { protect: false },
      ),
      [],
    );
  });

  for (const [type] of [
    ["cloudflare:index/r2Bucket:R2Bucket"],
    ["upstash:index/redisDatabase:RedisDatabase"],
    ["cloudflare:index/pagesProject:PagesProject"],
    ["neon:index/project:Project"],
  ] as [string][])
    it(`refuses to delete or replace ${type}`, () => {
      for (const op of ["delete", "replace", "delete-replaced"])
        assert.deepEqual(
          checkPolicy([ev(op, type, "x")], {}, { protect: false }),
          [{ rule: "data-loss", op, type, name: "x" }],
        );
    });

  it("refuses a silent DNS delete or replace", () => {
    const v = checkPolicy(
      [ev("replace", "cloudflare:index/dnsRecord:DnsRecord", "front-door")],
      {},
      { protect: false },
    );
    assertParts(v[0], { rule: "dns", name: "front-door" });
  });

  it("on a protected stage refuses ANY delete or replace", () => {
    const v = checkPolicy(
      [ev("delete", "random:index/randomPassword:RandomPassword", "pw")],
      {},
      { protect: true },
    );
    assertParts(v[0], { rule: "protected-stage" });
  });

  it("refuses deleting or replacing a Worker with Durable Objects on ANY stage, unless named", () => {
    const script = "cloudflare:index/workersScript:WorkersScript";
    for (const op of ["delete", "replace", "delete-replaced"])
      for (const protect of [false, true])
        assert.deepEqual(
          checkPolicy(
            [ev(op, script, "rooms-script-durable")],
            {},
            { protect },
          ),
          [
            {
              rule: "durable-object",
              op,
              type: script,
              name: "rooms-script-durable",
            },
          ],
        );
    assert.deepEqual(
      checkPolicy(
        [ev("replace", script, "rooms-script-durable")],
        { allowDestroy: ["rooms-script-durable"] },
        { protect: false },
      ),
      [],
    );
    // A stateless Worker is an ordinary resource off a protected stage, and updates pass.
    assert.deepEqual(
      checkPolicy(
        [ev("replace", script, "plain-script")],
        {},
        { protect: false },
      ),
      [],
    );
    assert.deepEqual(
      checkPolicy(
        [ev("update", script, "rooms-script-durable")],
        {},
        { protect: true },
      ),
      [],
    );
    assert.equal(
      renderViolations(
        checkPolicy(
          [ev("delete", script, "rooms-script-durable")],
          {},
          { protect: false },
        ),
      ),
      `  durable-object: delete ${script} \`rooms-script-durable\` (a Worker with Durable Objects: their storage goes with it)`,
    );
  });

  it("an allowed name is the caller's decision", () => {
    assert.deepEqual(
      checkPolicy(
        [ev("delete", "cloudflare:index/r2Bucket:R2Bucket", "old")],
        { allowDestroy: ["old"] },
        { protect: false },
      ),
      [],
    );
  });

  it("renders every violation on one line", () => {
    const text = renderViolations(
      checkPolicy(
        [ev("delete", "cloudflare:index/r2Bucket:R2Bucket", "b")],
        {},
        { protect: true },
      ),
    );
    assert.equal(
      text,
      "  protected-stage: delete cloudflare:index/r2Bucket:R2Bucket `b` (this stage is protected)",
    );
  });
});

describe("assertNoSecretOutputs", () => {
  it("refuses an output holding a stored secret, at any depth, and ignores short values", () => {
    assert.doesNotThrow(() =>
      assertNoSecretOutputs({ url: "https://x.example" }, ["s3cr3t-value-123"]),
    );
    assert.throws(
      () =>
        assertNoSecretOutputs({ a: { b: "prefix s3cr3t-value-123 suffix" } }, [
          "s3cr3t-value-123",
        ]),
      { message: /output\(s\) a\.b hold a value stored as a secret/ },
    );
    assert.doesNotThrow(() => assertNoSecretOutputs({ a: "yes" }, ["yes"]));
  });
});

describe("the organisation's policy block", () => {
  const SERVER = "hcloud:index/server:Server";
  const BUCKET = "cloudflare:index/r2Bucket:R2Bucket";

  it("protectedKinds: a deleted or replaced resource of that kind is refused on ANY stage, naming protected-kind", () => {
    const v = checkPolicy(
      [ev("delete", SERVER, "origin-server"), ev("replace", BUCKET, "b")],
      { data: { protectedKinds: ["server"] } },
      { protect: false },
    );
    assert.equal(v.length, 2);
    assertParts(v[0]!, {
      rule: "protected-kind",
      op: "delete",
      type: SERVER,
      name: "origin-server",
    });
    assertParts(v[1]!, { rule: "data-loss", name: "b" });
    assert.match(
      renderViolations([v[0]!]),
      /protected-kind: delete hcloud:index\/server:Server `origin-server` \(server resources are protected by policy\)/,
    );
  });

  it("protectedKinds is not lifted by the caller's allow-list", () => {
    const got = checkPolicy(
      [ev("delete", BUCKET, "b")],
      { allowDestroy: ["b"], data: { protectedKinds: ["bucket"] } },
      { protect: false },
    );
    assert.equal(got.length, 1);
    assertParts(got[0]!, {
      rule: "protected-kind",
      name: "b",
    });
  });

  it("protectedKinds: creates, updates and other kinds pass", () => {
    assert.deepEqual(
      checkPolicy(
        [ev("create", SERVER, "s"), ev("update", SERVER, "s")],
        { data: { protectedKinds: ["server"] } },
        { protect: false },
      ),
      [],
    );
    assert.deepEqual(
      checkPolicy(
        [ev("delete", "cloudflare:index/dnsRecord:DnsRecord", "r")],
        { allowDestroy: ["r"], data: { protectedKinds: ["server"] } },
        { protect: false },
      ),
      [],
    );
  });

  it("maxStages: an app declaring more stages is refused naming stage-count", () => {
    const stages = ["staging", "production", "pod-a"];
    assert.deepEqual(checkStageCount("app", stages, { maxStages: 3 }), []);
    assert.deepEqual(checkStageCount("app", stages, undefined), []);
    const v = checkStageCount("app", stages, { maxStages: 2 });
    assert.equal(v.length, 1);
    assertParts(v[0]!, { rule: "stage-count", name: "app" });
    assert.match(
      renderViolations(v),
      /stage-count: declare app `app` \(3 stages declared \(staging, production, pod-a\); policy allows 2\)/,
    );
  });

  it("policyEnv hands the run only the rules a component reads", () => {
    assert.deepEqual(policyEnv(undefined), {});
    assert.deepEqual(policyEnv({ maxStages: 2, protectedKinds: ["dns"] }), {});
    assert.deepEqual(
      JSON.parse(
        policyEnv({
          allowedRegions: ["hel1"],
          requiredLabels: { team: "" },
          maxStages: 2,
        }).ORCHESTRATOR_POLICY as string,
      ),
      { allowedRegions: ["hel1"], requiredLabels: { team: "" } },
    );
  });
});

describe("renderViolations: a note for every rule", () => {
  // One row per rule: a rule added to the policy fails the type here until it is decided.
  const notes: Record<PolicyViolation["rule"], string> = {
    "data-loss": "",
    "durable-object":
      " (a Worker with Durable Objects: their storage goes with it)",
    dns: "",
    "protected-stage": " (this stage is protected)",
    "protected-kind": "",
    "stage-count": "",
  };

  for (const [rule, note] of Object.entries(notes) as [
    PolicyViolation["rule"],
    string,
  ][])
    it(`${rule}`, () => {
      const line = renderViolations([
        { rule, op: "delete", type: "t", name: "n" },
      ]);
      assert.equal(line, `  ${rule}: delete t \`n\`${note}`);
    });

  it("a detail of its own replaces the note", () => {
    assert.equal(
      renderViolations([
        {
          rule: "protected-stage",
          op: "delete",
          type: "t",
          name: "n",
          detail: "why",
        },
      ]),
      "  protected-stage: delete t `n` (why)",
    );
  });
});
