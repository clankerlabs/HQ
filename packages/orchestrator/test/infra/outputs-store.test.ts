import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { accountObjects } from "../../src/infra/state.ts";
import {
  outputsStore,
  parseStoredOutputs,
  type StoredOutputs,
} from "../../src/infra/outputs-store.ts";

const ACCOUNT = "1234567890abcdef1234567890abcdef";
const TOKEN = "state-token-value-123";
const doc: StoredOutputs = {
  version: 1,
  app: "api",
  stage: "staging",
  accountId: ACCOUNT,
  outputs: { publicUrl: "https://api.example.test" },
};

const store = (f: typeof fetch) =>
  outputsStore(ACCOUNT, accountObjects(ACCOUNT, TOKEN, f));

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function fakeFetch(answer: (c: Call) => Response): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const c: Call = {
      url,
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      ...(init.body
        ? { body: Buffer.from(init.body as Uint8Array).toString() }
        : {}),
    };
    calls.push(c);
    return answer(c);
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe("the outputs store over a state home", () => {
  const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/r2/buckets/hq-state/objects/orchestrator-outputs/api/staging`;

  it("writes one JSON object under orchestrator-outputs/<app>/<stage> with the state token", async () => {
    const { fetch, calls } = fakeFetch(
      () => new Response("{}", { status: 200 }),
    );
    await store(fetch).put(doc);
    assert.equal(calls.length, 1);
    assertParts(calls[0], { url: base, method: "PUT" });
    assert.equal(calls[0]!.headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(calls[0]!.body!), doc);
  });

  it("reads it back, and a missing object is undefined, not an error", async () => {
    const hit = fakeFetch(
      () => new Response(JSON.stringify(doc), { status: 200 }),
    );
    assert.deepEqual(await store(hit.fetch).get("api", "staging"), doc);
    const miss = fakeFetch(() => new Response("{}", { status: 404 }));
    assert.equal(await store(miss.fetch).get("api", "staging"), undefined);
  });

  it("deletes idempotently", async () => {
    const gone = fakeFetch(() => new Response("{}", { status: 404 }));
    await store(gone.fetch).delete("api", "staging");
    assertParts(gone.calls[0], {
      url: base,
      method: "DELETE",
    });
  });

  it("names the failure and never the token", async () => {
    const { fetch } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            errors: [{ code: 10000, message: "Authentication error" }],
          }),
          { status: 403 },
        ),
    );
    const err = await store(fetch)
      .put(doc)
      .catch((e: Error) => e);
    assert.match(
      (err as Error).message,
      /writing orchestrator-outputs\/api\/staging failed: Cloudflare answered HTTP 403 — Authentication error \(10000\)/,
    );
    assert.ok(!(err as Error).message.includes(TOKEN));
  });

  it("refuses an object that belongs to another key or is malformed", async () => {
    const wrong = fakeFetch(
      () =>
        new Response(JSON.stringify({ ...doc, app: "other" }), { status: 200 }),
    );
    await assert.rejects(store(wrong.fetch).get("api", "staging"), {
      message: /says it belongs to other\/staging/,
    });
    assert.throws(() => parseStoredOutputs("nope", "api", "staging"), {
      message: /not JSON/,
    });
    assert.throws(() => parseStoredOutputs("{}", "api", "staging"), {
      message: /malformed/,
    });
  });
});
