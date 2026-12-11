import {
  cloudflareOutputsStore,
  memoryOutputsStore,
  parseStoredOutputs,
  type StoredOutputs,
} from "../../src/infra/outputs-store.js";

const ACCOUNT = "1234567890abcdef1234567890abcdef";
const TOKEN = "state-token-value-123";
const doc: StoredOutputs = {
  version: 1,
  app: "api",
  stage: "staging",
  accountId: ACCOUNT,
  outputs: { publicUrl: "https://api.example.test" },
};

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
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    };
    calls.push(c);
    return answer(c);
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe("the Cloudflare outputs store", () => {
  const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/r2/buckets/sst-state/objects/orchestrator-outputs/api/staging`;

  it("writes one JSON object under orchestrator-outputs/<app>/<stage> with the state token", async () => {
    const { fetch, calls } = fakeFetch(
      () => new Response("{}", { status: 200 }),
    );
    await cloudflareOutputsStore({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch,
    }).put(doc);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: base, method: "PUT" });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(calls[0]!.body!)).toEqual(doc);
  });

  it("reads it back, and a missing object is undefined, not an error", async () => {
    const hit = fakeFetch(
      () => new Response(JSON.stringify(doc), { status: 200 }),
    );
    expect(
      await cloudflareOutputsStore({
        accountId: ACCOUNT,
        token: TOKEN,
        fetch: hit.fetch,
      }).get("api", "staging"),
    ).toEqual(doc);
    const miss = fakeFetch(() => new Response("{}", { status: 404 }));
    expect(
      await cloudflareOutputsStore({
        accountId: ACCOUNT,
        token: TOKEN,
        fetch: miss.fetch,
      }).get("api", "staging"),
    ).toBeUndefined();
  });

  it("deletes idempotently", async () => {
    const gone = fakeFetch(() => new Response("{}", { status: 404 }));
    await cloudflareOutputsStore({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: gone.fetch,
    }).delete("api", "staging");
    expect(gone.calls[0]).toMatchObject({ url: base, method: "DELETE" });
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
    const store = cloudflareOutputsStore({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch,
    });
    const err = await store.put(doc).catch((e: Error) => e);
    expect((err as Error).message).toMatch(
      /publishing the outputs of api\/staging failed: Cloudflare answered HTTP 403 — Authentication error \(10000\)/,
    );
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it("refuses an object that belongs to another key or is malformed", async () => {
    const wrong = fakeFetch(
      () =>
        new Response(JSON.stringify({ ...doc, app: "other" }), { status: 200 }),
    );
    await expect(
      cloudflareOutputsStore({
        accountId: ACCOUNT,
        token: TOKEN,
        fetch: wrong.fetch,
      }).get("api", "staging"),
    ).rejects.toThrow(/says it belongs to other\/staging/);
    expect(() => parseStoredOutputs("nope", "api", "staging")).toThrow(
      /not JSON/,
    );
    expect(() => parseStoredOutputs("{}", "api", "staging")).toThrow(
      /malformed/,
    );
  });
});

describe("the in-memory store", () => {
  it("round-trips and deletes", async () => {
    const s = memoryOutputsStore(ACCOUNT);
    await s.put(doc);
    expect(await s.get("api", "staging")).toEqual(doc);
    await s.delete("api", "staging");
    expect(await s.get("api", "staging")).toBeUndefined();
  });
});
