import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  listOutputEdges,
  publishable,
  resolveCrossOutputs,
  SAME_STATE_ACCOUNT,
} from "../../src/infra/cross-outputs.ts";
import type { StoredOutputs } from "../../src/infra/outputs-store.ts";
import { memoryOutputsStore } from "../helpers/memory-stores.ts";

const ACCOUNT = "1234567890abcdef1234567890abcdef";
const OTHER = "11111111111111111111111111111111";
const consumer = { app: "web", stage: "staging", accountId: ACCOUNT };

const published = (over: Partial<StoredOutputs> = {}): StoredOutputs => ({
  version: 1,
  app: "api",
  stage: "staging",
  accountId: ACCOUNT,
  outputs: { publicUrl: "https://api.example.test", port: 8080, live: true },
  ...over,
});

describe("resolveCrossOutputs", () => {
  it("reads another app's plain outputs as strings, keyed app/stage#key", async () => {
    const store = memoryOutputsStore(ACCOUNT, [published()]);
    const got = await resolveCrossOutputs(
      consumer,
      [
        { app: "api", stage: "staging", key: "publicUrl" },
        { app: "api", stage: "staging", key: "port" },
        { app: "api", stage: "staging", key: "live" },
      ],
      store,
    );
    assert.deepEqual(got, {
      "api/staging#publicUrl": "https://api.example.test",
      "api/staging#port": "8080",
      "api/staging#live": "true",
    });
  });

  it("reads each producing stage once", async () => {
    const store = memoryOutputsStore(ACCOUNT, [published()]);
    let reads = 0;
    const get = store.get.bind(store);
    store.get = async (a, s) => (reads++, get(a, s));
    await resolveCrossOutputs(
      consumer,
      [
        { app: "api", stage: "staging", key: "publicUrl" },
        { app: "api", stage: "staging", key: "port" },
      ],
      store,
    );
    assert.equal(reads, 1);
  });

  it("fails a stage that published nothing, naming both apps, the stage and the key", async () => {
    await assert.rejects(
      resolveCrossOutputs(
        consumer,
        [{ app: "api", stage: "production", key: "publicUrl" }],
        memoryOutputsStore(ACCOUNT, [published()]),
      ),
      {
        message:
          /web\/staging reads output `publicUrl` of api\/production, but api\/production has published no outputs.*deploy api\/production first/,
      },
    );
  });

  it("fails a missing key, naming both apps, the key and what the producer does publish", async () => {
    await assert.rejects(
      resolveCrossOutputs(
        consumer,
        [{ app: "api", stage: "staging", key: "adminUrl" }],
        memoryOutputsStore(ACCOUNT, [published()]),
      ),
      {
        message:
          /web\/staging reads output `adminUrl` of api\/staging, but api\/staging has no output `adminUrl` \(it publishes: live, port, publicUrl\)/,
      },
    );
  });

  it("refuses an output that is not a plain value", async () => {
    await assert.rejects(
      resolveCrossOutputs(
        consumer,
        [{ app: "api", stage: "staging", key: "nested" }],
        memoryOutputsStore(ACCOUNT, [
          published({ outputs: { nested: { a: 1 } } }),
        ]),
      ),
      { message: /`nested` of api\/staging is not a plain value/ },
    );
  });

  it("refuses an edge that names another state account, by the rule's name", async () => {
    await assert.rejects(
      resolveCrossOutputs(
        consumer,
        [{ app: "api", stage: "staging", key: "publicUrl", accountId: OTHER }],
        memoryOutputsStore(ACCOUNT, [published()]),
      ),
      {
        message: new RegExp(`${SAME_STATE_ACCOUNT}.*${OTHER}.*${ACCOUNT}`, "s"),
      },
    );
  });

  it("accepts an edge that names the consumer's own account", async () => {
    assert.deepEqual(
      await resolveCrossOutputs(
        consumer,
        [
          {
            app: "api",
            stage: "staging",
            key: "publicUrl",
            accountId: ACCOUNT,
          },
        ],
        memoryOutputsStore(ACCOUNT, [published()]),
      ),
      { "api/staging#publicUrl": "https://api.example.test" },
    );
  });

  it("refuses an object written into another account, and a store of another account", async () => {
    await assert.rejects(
      resolveCrossOutputs(
        consumer,
        [{ app: "api", stage: "staging", key: "publicUrl" }],
        memoryOutputsStore(ACCOUNT, [published({ accountId: OTHER })]),
      ),
      { message: new RegExp(`${SAME_STATE_ACCOUNT}.*${OTHER}`, "s") },
    );
    await assert.rejects(
      resolveCrossOutputs(
        consumer,
        [{ app: "api", stage: "staging", key: "publicUrl" }],
        memoryOutputsStore(OTHER, [published({ accountId: OTHER })]),
      ),
      { message: new RegExp(SAME_STATE_ACCOUNT) },
    );
  });

  it("needs no store call when there is no edge", async () => {
    const store = memoryOutputsStore(ACCOUNT);
    store.get = async () => {
      throw new Error("must not read");
    };
    assert.deepEqual(await resolveCrossOutputs(consumer, [], store), {});
  });
});

describe("publishable", () => {
  const base = { app: "api", stage: "staging", accountId: ACCOUNT };

  it("keeps the plain outputs and drops the binary's and the reserved `_` keys", () => {
    const doc = publishable({
      ...base,
      outputs: {
        publicUrl: "https://api.example.test",
        _protect: true,
        __env: { A: "b" },
      },
      credentials: [],
    });
    assert.deepEqual(doc, {
      version: 1,
      ...base,
      outputs: { publicUrl: "https://api.example.test" },
    });
  });

  it("refuses an output carrying a value the app stored as a secret", () => {
    assert.throws(
      () =>
        publishable({
          ...base,
          outputs: { url: "https://x.test/?k=hunter2hunter2" },
          credentials: [{ name: "apiKey", value: "hunter2hunter2" }],
        }),
      { message: /output\(s\) url hold a value stored as a secret/ },
    );
  });

  it("refuses an output named for a stored secret, even with another value", () => {
    assert.throws(
      () =>
        publishable({
          ...base,
          outputs: { ApiKey: "masked" },
          credentials: [{ name: "apiKey", value: "hunter2hunter2" }],
        }),
      { message: /ApiKey of api\/staging are named for a stored secret/ },
    );
  });
});

describe("listOutputEdges", () => {
  it("lists the dependsOn entries and the literal ctx.output calls of a config's text", () => {
    const text = `
      import { orchestrator } from "@clankerlabs/orchestrator";
      export default orchestrator.app({
        name: "web",
        dependsOn: [
          { app: "api", stage: "staging", key: "publicUrl" },
          { key: 'siteId', stage: 'staging', app: 'docs', accountId: "${ACCOUNT}" },
        ],
        run(ctx) {
          const a = ctx.output("api", "staging", "publicUrl");
          const b = ctx.output("worker", "production", "queueName");
          return { a, b };
        },
      });
    `;
    assert.deepEqual(listOutputEdges(text), [
      { app: "api", stage: "staging", key: "publicUrl", declared: true },
      {
        app: "docs",
        stage: "staging",
        key: "siteId",
        accountId: ACCOUNT,
        declared: true,
      },
      { app: "worker", stage: "production", key: "queueName", declared: false },
    ]);
  });

  it("ignores commented-out edges, non-literal ones and a config with none", () => {
    const text = `
      // dependsOn: [{ app: "old", stage: "staging", key: "gone" }]
      /* ctx.output("old", "staging", "gone") */
      export default orchestrator.app({
        name: "web",
        dependsOn: [{ app: name, stage: "staging", key: "k" }, { app: \`a-\${x}\`, stage: "s", key: "k" }],
        run() { return {}; },
      });
    `;
    assert.deepEqual(listOutputEdges(text), []);
    assert.deepEqual(listOutputEdges("export default 1;"), []);
  });

  it("de-duplicates and sorts", () => {
    const text = `dependsOn: [{ app: "b", stage: "s", key: "k" }, { app: "a", stage: "s", key: "k" }, { app: "b", stage: "s", key: "k" }]`;
    assert.deepEqual(
      listOutputEdges(text).map((e) => e.app),
      ["a", "b"],
    );
  });
});
