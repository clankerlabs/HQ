import {
  assertNoSecretOutputs,
  checkPolicy,
  checkStageCount,
  policyEnv,
  renderViolations,
  type PolicyViolation,
} from "../../src/infra/policy.js";
import type { DiffEvent } from "../../src/infra/driver.js";

const ev = (op: string, type: string, name: string): DiffEvent => ({
  op,
  type,
  urn: `urn:pulumi:s::a::${type}::${name}`,
});

describe("checkPolicy", () => {
  it("lets creates and updates through", () => {
    expect(
      checkPolicy(
        [
          ev("create", "cloudflare:index/r2Bucket:R2Bucket", "b"),
          ev("update", "cloudflare:index/dnsRecord:DnsRecord", "r"),
        ],
        {},
        { protect: false },
      ),
    ).toEqual([]);
  });

  it.each([
    ["cloudflare:index/r2Bucket:R2Bucket"],
    ["upstash:index/redisDatabase:RedisDatabase"],
    ["cloudflare:index/pagesProject:PagesProject"],
    ["neon:index/project:Project"],
  ])("refuses to delete or replace %s", (type) => {
    for (const op of ["delete", "replace", "delete-replaced"])
      expect(checkPolicy([ev(op, type, "x")], {}, { protect: false })).toEqual([
        { rule: "data-loss", op, type, name: "x" },
      ]);
  });

  it("refuses a silent DNS delete or replace", () => {
    const v = checkPolicy(
      [ev("replace", "cloudflare:index/dnsRecord:DnsRecord", "front-door")],
      {},
      { protect: false },
    );
    expect(v[0]).toMatchObject({ rule: "dns", name: "front-door" });
  });

  it("on a protected stage refuses ANY delete or replace", () => {
    const v = checkPolicy(
      [ev("delete", "random:index/randomPassword:RandomPassword", "pw")],
      {},
      { protect: true },
    );
    expect(v[0]).toMatchObject({ rule: "protected-stage" });
  });

  it("refuses deleting or replacing a Worker with Durable Objects on ANY stage, unless named", () => {
    const script = "cloudflare:index/workersScript:WorkersScript";
    for (const op of ["delete", "replace", "delete-replaced"])
      for (const protect of [false, true])
        expect(
          checkPolicy(
            [ev(op, script, "rooms-script-durable")],
            {},
            { protect },
          ),
        ).toEqual([
          {
            rule: "durable-object",
            op,
            type: script,
            name: "rooms-script-durable",
          },
        ]);
    expect(
      checkPolicy(
        [ev("replace", script, "rooms-script-durable")],
        { allowDestroy: ["rooms-script-durable"] },
        { protect: false },
      ),
    ).toEqual([]);
    // A stateless Worker is an ordinary resource off a protected stage, and updates pass.
    expect(
      checkPolicy(
        [ev("replace", script, "plain-script")],
        {},
        { protect: false },
      ),
    ).toEqual([]);
    expect(
      checkPolicy(
        [ev("update", script, "rooms-script-durable")],
        {},
        { protect: true },
      ),
    ).toEqual([]);
    expect(
      renderViolations(
        checkPolicy(
          [ev("delete", script, "rooms-script-durable")],
          {},
          { protect: false },
        ),
      ),
    ).toBe(
      `  durable-object: delete ${script} \`rooms-script-durable\` (a Worker with Durable Objects: their storage goes with it)`,
    );
  });

  it("an allowed name is the caller's decision", () => {
    expect(
      checkPolicy(
        [ev("delete", "cloudflare:index/r2Bucket:R2Bucket", "old")],
        { allowDestroy: ["old"] },
        { protect: false },
      ),
    ).toEqual([]);
  });

  it("renders every violation on one line", () => {
    const text = renderViolations(
      checkPolicy(
        [ev("delete", "cloudflare:index/r2Bucket:R2Bucket", "b")],
        {},
        { protect: true },
      ),
    );
    expect(text).toBe(
      "  protected-stage: delete cloudflare:index/r2Bucket:R2Bucket `b` (this stage is protected)",
    );
  });
});

describe("assertNoSecretOutputs", () => {
  it("refuses an output holding a stored secret, at any depth, and ignores short values", () => {
    expect(() =>
      assertNoSecretOutputs({ url: "https://x.example" }, ["s3cr3t-value-123"]),
    ).not.toThrow();
    expect(() =>
      assertNoSecretOutputs({ a: { b: "prefix s3cr3t-value-123 suffix" } }, [
        "s3cr3t-value-123",
      ]),
    ).toThrow(/output\(s\) a\.b hold a value stored as a secret/);
    expect(() => assertNoSecretOutputs({ a: "yes" }, ["yes"])).not.toThrow();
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
    expect(v).toEqual([
      expect.objectContaining({
        rule: "protected-kind",
        op: "delete",
        type: SERVER,
        name: "origin-server",
      }),
      // The bucket is still caught by the built-in rule, not by the kind.
      expect.objectContaining({ rule: "data-loss", name: "b" }),
    ]);
    expect(renderViolations([v[0]!])).toMatch(
      /protected-kind: delete hcloud:index\/server:Server `origin-server` \(server resources are protected by policy\)/,
    );
  });

  it("protectedKinds is not lifted by the caller's allow-list", () => {
    expect(
      checkPolicy(
        [ev("delete", BUCKET, "b")],
        { allowDestroy: ["b"], data: { protectedKinds: ["bucket"] } },
        { protect: false },
      ),
    ).toEqual([expect.objectContaining({ rule: "protected-kind", name: "b" })]);
  });

  it("protectedKinds: creates, updates and other kinds pass", () => {
    expect(
      checkPolicy(
        [ev("create", SERVER, "s"), ev("update", SERVER, "s")],
        { data: { protectedKinds: ["server"] } },
        { protect: false },
      ),
    ).toEqual([]);
    expect(
      checkPolicy(
        [ev("delete", "cloudflare:index/dnsRecord:DnsRecord", "r")],
        { allowDestroy: ["r"], data: { protectedKinds: ["server"] } },
        { protect: false },
      ),
    ).toEqual([]);
  });

  it("maxStages: an app declaring more stages is refused naming stage-count", () => {
    const stages = ["staging", "production", "pod-a"];
    expect(checkStageCount("app", stages, { maxStages: 3 })).toEqual([]);
    expect(checkStageCount("app", stages, undefined)).toEqual([]);
    const v = checkStageCount("app", stages, { maxStages: 2 });
    expect(v).toEqual([
      expect.objectContaining({ rule: "stage-count", name: "app" }),
    ]);
    expect(renderViolations(v)).toMatch(
      /stage-count: declare app `app` \(3 stages declared \(staging, production, pod-a\); policy allows 2\)/,
    );
  });

  it("policyEnv hands the run only the rules a component reads", () => {
    expect(policyEnv(undefined)).toEqual({});
    expect(policyEnv({ maxStages: 2, protectedKinds: ["dns"] })).toEqual({});
    expect(
      JSON.parse(
        policyEnv({
          allowedRegions: ["hel1"],
          requiredLabels: { team: "" },
          maxStages: 2,
        }).ORCHESTRATOR_POLICY as string,
      ),
    ).toEqual({ allowedRegions: ["hel1"], requiredLabels: { team: "" } });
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

  it.each(Object.entries(notes) as [PolicyViolation["rule"], string][])(
    "%s",
    (rule, note) => {
      const line = renderViolations([
        { rule, op: "delete", type: "t", name: "n" },
      ]);
      expect(line).toBe(`  ${rule}: delete t \`n\`${note}`);
    },
  );

  it("a detail of its own replaces the note", () => {
    expect(
      renderViolations([
        {
          rule: "protected-stage",
          op: "delete",
          type: "t",
          name: "n",
          detail: "why",
        },
      ]),
    ).toBe("  protected-stage: delete t `n` (why)");
  });
});
