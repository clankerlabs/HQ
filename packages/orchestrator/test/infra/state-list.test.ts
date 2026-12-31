import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { accountObjects } from "../../src/infra/state.ts";
import { listStages, stageOfKey } from "../../src/infra/state-list.ts";
import { listedObjects } from "../helpers/memory-stores.ts";
import { cloudflareFake } from "./cloudflare-fake.ts";

const A = "1234567890abcdef1234567890abcdef";
const TOKEN = "state-token-value-123";

describe("stageOfKey", () => {
  it("reads the stage out of the state and outputs keys, and nothing else", () => {
    assert.equal(
      stageOfKey(".pulumi/stacks", "api", ".pulumi/stacks/api/pr-12.json"),
      "pr-12",
    );
    assert.equal(
      stageOfKey(".pulumi/stacks", "api", ".pulumi/stacks/api/staging"),
      "staging",
    );
    assert.equal(
      stageOfKey(
        "orchestrator-outputs",
        "api",
        "orchestrator-outputs/api/pr-7",
      ),
      "pr-7",
    );
    // another app, a deeper path of a stage's own, and a name no stage has
    assert.equal(
      stageOfKey(".pulumi/stacks", "api", ".pulumi/stacks/api2/pr-1.json"),
      undefined,
    );
    assert.equal(
      stageOfKey(".pulumi/stacks", "api", ".pulumi/stacks/api/Bad_Name.json"),
      undefined,
    );
    assert.equal(
      stageOfKey(".pulumi/stacks", "api", "secret/api/pr-1"),
      undefined,
    );
  });
});

describe("listing the state bucket", () => {
  it("lists a prefix page by page with the token as the bearer", async () => {
    const f = cloudflareFake({
      accounts: [A],
      pageSize: 2,
      buckets: {
        [A]: [1, 2, 3, 4, 5].map((n) => ({
          key: `.pulumi/stacks/api/pr-${n}.json`,
          last_modified: `2026-11-0${n}T00:00:00Z`,
        })),
      },
    });
    const lister = accountObjects(A, TOKEN, f.fetch);
    const got = await lister.list(".pulumi/stacks/api/");
    assert.equal(got.map((o) => o.key).length, 5);
    assert.equal(
      got[0]!.lastModified.toISOString(),
      "2026-11-01T00:00:00.000Z",
    );
    assert.equal(f.calls.length, 3);
    assert.equal(
      f.calls.every((c) => c.authorization === `Bearer ${TOKEN}`),
      true,
    );
    // the token is a header, never part of a URL
    assert.equal(
      f.calls.every((c) => !c.url.includes(TOKEN)),
      true,
    );
  });

  it("names the HTTP status and never the token when Cloudflare refuses", async () => {
    const f = cloudflareFake({ accounts: [A], buckets: {}, forbidden: [A] });
    const lister = accountObjects(A, TOKEN, f.fetch);
    const err = await lister.list(".pulumi/stacks/api/").catch((e: Error) => e);
    assert.match((err as Error).message, /HTTP 403.*Authentication error/);
    assert.ok(!(err as Error).message.includes(TOKEN));
  });

  it("refuses a listing whose timestamp it cannot read, rather than guess an age", async () => {
    const f = cloudflareFake({
      accounts: [A],
      buckets: {
        [A]: [{ key: ".pulumi/stacks/api/pr-1.json", last_modified: "soon" }],
      },
    });
    await assert.rejects(
      accountObjects(A, TOKEN, f.fetch).list(".pulumi/stacks/api/"),
      { message: /last-modified/ },
    );
  });
});

describe("listStages", () => {
  it("takes the newer of a stage's state and outputs objects, sorted, ignoring other apps", async () => {
    const at = (iso: string) => new Date(iso);
    const lister = listedObjects([
      {
        key: ".pulumi/stacks/api/pr-2.json",
        lastModified: at("2026-11-01T00:00:00Z"),
      },
      {
        key: "orchestrator-outputs/api/pr-2",
        lastModified: at("2026-11-03T00:00:00Z"),
      },
      {
        key: ".pulumi/stacks/api/pr-1.json",
        lastModified: at("2026-11-02T00:00:00Z"),
      },
      {
        key: ".pulumi/stacks/other/pr-9.json",
        lastModified: at("2026-11-02T00:00:00Z"),
      },
    ]);
    const got = await listStages(lister, "api");
    assert.deepEqual(
      got.map((s) => [s.stage, s.lastModified.toISOString()]),
      [
        ["pr-1", "2026-11-02T00:00:00.000Z"],
        ["pr-2", "2026-11-03T00:00:00.000Z"],
      ],
    );
  });
});
