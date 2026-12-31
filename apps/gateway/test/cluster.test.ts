// Clusters: more than one gateway node on one bucket. The settings and the
// checks of src/server/serve.ts, then two real workerd nodes on a store that does conditional writes
// (test/fake-s3.ts): what one node made another reads, a node that is stopped (and one that is
// killed) leaves everything to the other, and a board's address is the same whichever node answers.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { Json } from "@clankerlabs/common/testing";
import { waitFor } from "@clankerlabs/common/testing";
import { clusterFromEnv, clusterProblem } from "../src/server/settings.ts";
import { renderConfig } from "../src/server/workerd-config.ts";
import { startFakeS3 } from "./fake-s3.ts";
import { freePort, testServer } from "./helpers.ts";

const KEY = "0123456789abcdef".repeat(4);
const ORIGIN = "https://gateway.test";
const cluster = (over = {}) => ({
  GATEWAY_CLUSTER_BUCKET: "s3://hq/gw/",
  GATEWAY_CLUSTER_ADDRESS: "10.0.0.1:7000",
  ...over,
});
const problem = (
  over = {},
  {
    github = { GATEWAY_PUBLIC_ORIGIN: ORIGIN },
    secrets = { GATEWAY_CLUSTER_KEY: KEY },
  }: {
    github?: Record<string, string>;
    secrets?: Record<string, string>;
  } = {},
) => clusterProblem({ cluster: cluster(over), github, secrets });

test("1 a gateway is one node unless a bucket is named, and then the config says so", () => {
  assert.equal(clusterFromEnv({}), null);
  assert.equal(
    clusterFromEnv({ GATEWAY_CLUSTER_ADDRESS: "10.0.0.1:7000" }),
    null,
    "an address alone does not make a cluster",
  );
  assert.equal(
    clusterFromEnv({ GATEWAY_CLUSTER_BUCKET: "s3://hq/gw/" })!
      .GATEWAY_CLUSTER_BUCKET,
    "s3://hq/gw/",
  );
  const single = renderConfig({ objectsDir: "/data/objects", auth: "open" });
  assert.doesNotMatch(
    single,
    /cluster/i,
    "the single-node config does not mention clusters",
  );
  const config = renderConfig({
    objectsDir: "/data/objects",
    auth: "open",
    cluster: cluster({
      GATEWAY_CLUSTER_ENDPOINT: "https://store.example",
      GATEWAY_CLUSTER_ADVERTISE: "10.0.0.1:7001",
    }),
  });
  assert.match(
    config,
    /cluster = \(bucket = "s3:\/\/hq\/gw\/", bucketOptions = \["aws_endpoint=https:\/\/store\.example", "aws_region=auto"\], address = "10\.0\.0\.1:7000", advertise = "10\.0\.0\.1:7001"\)/,
  );
  assert.doesNotMatch(config, new RegExp(KEY), "no secret is in the config");
  assert.doesNotMatch(config, /aws_access_key|aws_secret|unsafeTimeDivisor/);
});

test("2 a node does not start without what makes a cluster safe", () => {
  assert.equal(problem(), null);
  assert.match(
    problem({ GATEWAY_CLUSTER_BUCKET: "hq/gw" })!,
    /GATEWAY_CLUSTER_BUCKET/,
  );
  assert.match(
    problem({ GATEWAY_CLUSTER_ADDRESS: "" })!,
    /GATEWAY_CLUSTER_ADDRESS/,
  );
  assert.match(
    problem({}, { github: {}, secrets: { GATEWAY_CLUSTER_KEY: KEY } })!,
    /GATEWAY_PUBLIC_ORIGIN/,
  );
  assert.match(problem({}, { secrets: {} })!, /GATEWAY_CLUSTER_KEY/);
  assert.match(
    problem({}, { secrets: { GATEWAY_CLUSTER_KEY: "short" } })!,
    /at least 32 bytes/,
  );
  assert.match(
    problem({ GATEWAY_CLUSTER_ENDPOINT: "http://store.example" })!,
    /https/,
  );
  assert.equal(
    problem({ GATEWAY_CLUSTER_ENDPOINT: "http://127.0.0.1:9000" }),
    null,
  );
  assert.match(problem({ GATEWAY_CLUSTER_TIME_DIVISOR: "0" })!, /DIVISOR/);
  // A shortened lease is for a test store on this machine: against a real bucket two nodes would both hold the lease.
  assert.match(
    problem({
      GATEWAY_CLUSTER_ENDPOINT: "https://store.example",
      GATEWAY_CLUSTER_TIME_DIVISOR: "10",
    })!,
    /only against a test store/,
  );
  assert.match(
    problem({ GATEWAY_CLUSTER_TIME_DIVISOR: "10" })!,
    /only against a test store/,
    "no endpoint is AWS itself",
  );
  assert.equal(
    problem({
      GATEWAY_CLUSTER_ENDPOINT: "http://127.0.0.1:9000",
      GATEWAY_CLUSTER_TIME_DIVISOR: "10",
    }),
    null,
  );
  // A loopback address, not a hostname that starts like one.
  assert.match(
    problem({
      GATEWAY_CLUSTER_ENDPOINT: "http://127.0.0.1.attacker.example:9000",
    })!,
    /https address/,
  );
  assert.match(
    problem({
      GATEWAY_CLUSTER_ENDPOINT: "http://127.evil.example:9000",
      GATEWAY_CLUSTER_TIME_DIVISOR: "10",
    })!,
    /https address|only against a test store/,
  );
  assert.equal(clusterProblem({ cluster: null }), null);
});

// ---- two nodes ------------------------------------------------------------------------------------

let store: Awaited<ReturnType<typeof startFakeS3>>;
before(async () => {
  store = await startFakeS3();
});
after(async () => {
  await store?.stop();
});

async function node(prefix: string) {
  const settings = {
    GATEWAY_CLUSTER_BUCKET: `s3://hq/${prefix}/`,
    GATEWAY_CLUSTER_ENDPOINT: store.url,
    GATEWAY_CLUSTER_ADDRESS: `127.0.0.1:${await freePort()}`,
    // The lease and the takeover wait a tenth of their time: a killed node's objects move in seconds.
    GATEWAY_CLUSTER_TIME_DIVISOR: "10",
  };
  return testServer({
    github: { GATEWAY_PUBLIC_ORIGIN: ORIGIN },
    secrets: {
      GATEWAY_CLUSTER_KEY: KEY,
      GATEWAY_CLUSTER_ACCESS_KEY_ID: "test",
      GATEWAY_CLUSTER_SECRET_ACCESS_KEY: "test",
    },
    cluster: settings,
  });
}

const call = async (
  n: { url: string },
  p: string,
  {
    method = "GET",
    as = "alice",
    body,
  }: {
    method?: string;
    as?: string;
    body?: { name: string } | { channel: string; text: string };
  } = {},
) => {
  const r = await fetch(n.url + p, {
    method,
    headers: {
      authorization: `Bearer ${as}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  let data: Json = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, data };
};
const texts = async (n: { url: string }, board: string) =>
  (
    (await call(n, `/b/${board}/messages?channel=general`)).data?.messages ?? []
  ).map((m: { text: unknown }) => m.text);

test("3 what one node made another reads, a board has one address, and the bucket holds the cluster", async () => {
  const [a, b] = [await node("two-nodes"), await node("two-nodes")];
  try {
    const made = await call(a, "/b", {
      method: "POST",
      body: { name: "alpha" },
    });
    assert.equal(made.status, 201);
    assert.equal(
      (
        await call(a, "/b/alpha/messages", {
          method: "POST",
          body: { channel: "general", text: "from a" },
        })
      ).status,
      201,
    );
    // The other node lists the board and reads the message.
    const listed = await call(b, "/b", { as: "bob" });
    assert.deepEqual(
      listed.data.boards.map((x: { name: unknown }) => x.name),
      ["alpha"],
    );
    assert.deepEqual(await texts(b, "alpha"), ["from a"]);
    // A post through the other node is the same board.
    assert.equal(
      (
        await call(b, "/b/alpha/messages", {
          method: "POST",
          body: { channel: "general", text: "from b" },
        })
      ).status,
      201,
    );
    assert.deepEqual(await texts(a, "alpha"), ["from a", "from b"]);
    // Whichever node answers, the board's address is the public one, never the address the request came in on.
    assert.equal(made.data.board.url, `${ORIGIN}/b/alpha`);
    assert.equal((await call(a, "/b/alpha")).data.url, `${ORIGIN}/b/alpha`);
    assert.equal((await call(b, "/b/alpha")).data.url, `${ORIGIN}/b/alpha`);
    assert.ok(
      store.keys("two-nodes/").some((k) => k.includes("/v1/nodes/")),
      "each node holds a lease in the bucket",
    );
    assert.ok(
      store
        .keys("two-nodes/")
        .some((k) => k.includes("/v1/do/") && k.endsWith("/leader.json")),
      "each object has a leader in the bucket",
    );
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    a.cleanup();
    b.cleanup();
  }
});

test("4 a node that is stopped hands its boards to the other, and the other goes on with them", async () => {
  const [a, b] = [await node("stopped"), await node("stopped")];
  try {
    await call(a, "/b", { method: "POST", body: { name: "alpha" } });
    await call(a, "/b/alpha/messages", {
      method: "POST",
      body: { channel: "general", text: "before" },
    });
    await a.stop();
    assert.deepEqual(
      (await call(b, "/b", { as: "bob" })).data.boards.map(
        (x: { name: unknown }) => x.name,
      ),
      ["alpha"],
    );
    assert.deepEqual(await texts(b, "alpha"), ["before"]);
    assert.equal(
      (
        await call(b, "/b/alpha/messages", {
          method: "POST",
          body: { channel: "general", text: "after" },
        })
      ).status,
      201,
    );
    assert.deepEqual(await texts(b, "alpha"), ["before", "after"]);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    a.cleanup();
    b.cleanup();
  }
});

test("5 a node that is killed loses nothing: the other takes its boards when its lease runs out", async () => {
  const [a, b] = [await node("killed"), await node("killed")];
  try {
    await call(a, "/b", { method: "POST", body: { name: "alpha" } });
    await call(a, "/b/alpha/messages", {
      method: "POST",
      body: { channel: "general", text: "before" },
    });
    a.child.kill("SIGKILL");
    await new Promise((r) => a.child.once("exit", r));
    const served = await waitFor(
      async () => (await texts(b, "alpha").catch(() => []))[0] === "before",
      {
        timeoutMs: 40000,
        every: 500,
        what: "the other node to take the board",
      },
    );
    assert.ok(served);
    assert.deepEqual(
      (await call(b, "/b", { as: "bob" })).data.boards.map(
        (x: { name: unknown }) => x.name,
      ),
      ["alpha"],
    );
    assert.equal(
      (
        await call(b, "/b/alpha/messages", {
          method: "POST",
          body: { channel: "general", text: "after" },
        })
      ).status,
      201,
    );
    assert.deepEqual(await texts(b, "alpha"), ["before", "after"]);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    a.cleanup();
    b.cleanup();
  }
});
