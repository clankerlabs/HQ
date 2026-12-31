// The limit on the open web sign-in endpoints counts the VISITOR, not the app's one address: the app's backend
// states the visitor's address in two headers with a MAC under a secret it shares with this server
// (GATEWAY_EDGE_SECRET), and the server believes the address only when the MAC verifies (src/auth/web-sign-in.ts,
// `clientAddress`). The server's own Auth object runs here over an in-memory SQLite, as in auth-alarm.test.ts;
// the app's worker is the one the repository ships (apps/client/pages/_worker.ts), so the two sides of the
// wire are checked against each other and not each against a copy of its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { standIn } from "@clankerlabs/common/testing";
import { Auth } from "../src/auth/object.ts";
import { authRoutes } from "../src/auth/routes.ts";
import { APP_WORKER } from "./helpers.ts";
import { objectState } from "./objects.ts";

const SECRET = "an-edge-secret-of-at-least-sixteen";
const PROXY = "203.0.113.9";

// A gateway's bindings with the real Auth object behind AUTH. What Better Auth would answer to the start itself
// (a Request handed through) is a fixed URL: the limit is what is under test, not GitHub's redirect.
async function gateway(extra = {}) {
  const auth = new Auth(standIn(objectState()), standIn({}));
  const env = {
    GATEWAY_AUTH: "github",
    GATEWAY_GITHUB_CLIENT_ID: "Iv1.edge-test",
    GATEWAY_GITHUB_USERS: "octocat",
    AUTH: {
      getByName: () => ({
        limits: auth.limits,
        tokens: auth.tokens,
        fetch: async () =>
          Response.json({ url: "https://github.example/authorize" }),
      }),
    },
    ...extra,
  };
  const start = (headers = {}) =>
    authRoutes(
      standIn(env),
      new Request("https://api.clanker.test/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: "{}",
      }),
      new URL("https://api.clanker.test/auth/sign-in/social"),
    );
  return { env, start };
}

const minuteNow = () => Math.floor(Date.now() / 60_000);
const mac = (address: string, minute = minuteNow(), secret = SECRET) =>
  `${minute}.${createHmac("sha256", secret).update(`edge-v1\n${address}\n${minute}`).digest("hex")}`;
const vouched = (address: string, over = {}) => ({
  "cf-connecting-ip": PROXY,
  "x-gateway-client-ip": address,
  "x-gateway-client-mac": mac(address),
  ...over,
});

async function statuses(
  start: (headers?: Record<string, string>) => Promise<Response | null>,
  count: number,
  headers?: Record<string, string> | ((i: number) => Record<string, string>),
) {
  const out = [];
  for (let i = 0; i < count; i++)
    out.push(
      (await start(typeof headers === "function" ? headers(i) : headers))!
        .status,
    );
  return out;
}

test("one visitor sending 500 starts does not lock another out: each address with a valid MAC is its own bucket", async () => {
  const g = await gateway({ GATEWAY_EDGE_SECRET: SECRET });
  const loud = await statuses(g.start, 500, vouched("198.51.100.1"));
  assert.equal(
    loud.filter((s) => s === 200).length,
    120,
    "the address's own limit: 120 a minute",
  );
  assert.equal(loud.filter((s) => s === 429).length, 380);
  // Everybody else, behind the same proxy address, still gets in.
  for (const other of ["198.51.100.2", "198.51.100.3", "2001:db8::7"])
    assert.equal((await g.start(vouched(other)))!.status, 200, other);
  const refused = await g.start(vouched("198.51.100.1"));
  assert.equal(refused!.status, 429);
  assert.equal((await refused!.text().then(JSON.parse)).code, "rate_limited");
});

test("an address header with no MAC, a wrong one, a stale one or one made for another address is the proxy's bucket", async () => {
  const g = await gateway({ GATEWAY_EDGE_SECRET: SECRET });
  // 130 distinct forged addresses and no MAC: all of them are the proxy address, so it is the limit of one address.
  const forged = await statuses(g.start, 130, (i: number) => ({
    "cf-connecting-ip": PROXY,
    "x-gateway-client-ip": `198.51.100.${(i % 250) + 1}`,
  }));
  assert.equal(forged.filter((s) => s === 200).length, 120);
  assert.equal(forged.at(-1), 429, "a forged address does not pick the bucket");
  // None of the other kinds of header gets a bucket of its own either: the proxy's is already full.
  const wrongSecret = {
    "cf-connecting-ip": PROXY,
    "x-gateway-client-ip": "198.51.100.200",
    "x-gateway-client-mac": mac(
      "198.51.100.200",
      minuteNow(),
      "another-secret-of-sixteen+",
    ),
  };
  const stale = {
    "cf-connecting-ip": PROXY,
    "x-gateway-client-ip": "198.51.100.201",
    "x-gateway-client-mac": mac("198.51.100.201", minuteNow() - 2),
  };
  const future = {
    "cf-connecting-ip": PROXY,
    "x-gateway-client-ip": "198.51.100.202",
    "x-gateway-client-mac": mac("198.51.100.202", minuteNow() + 2),
  };
  const otherAddress = {
    "cf-connecting-ip": PROXY,
    "x-gateway-client-ip": "198.51.100.203",
    "x-gateway-client-mac": mac("198.51.100.204"),
  };
  const noMinute = {
    "cf-connecting-ip": PROXY,
    "x-gateway-client-ip": "198.51.100.205",
    "x-gateway-client-mac": mac("198.51.100.205").split(".")[1],
  };
  for (const [name, headers] of Object.entries({
    wrongSecret,
    stale,
    future,
    otherAddress,
    noMinute,
  })) {
    assert.equal(
      (await g.start(headers))!.status,
      429,
      `${name} is counted as the proxy's address`,
    );
  }
  // A MAC that does verify is a bucket of its own, a minute either side of now included.
  assert.equal((await g.start(vouched("198.51.100.210")))!.status, 200);
  assert.equal(
    (await g.start({
      "cf-connecting-ip": PROXY,
      "x-gateway-client-ip": "198.51.100.211",
      "x-gateway-client-mac": mac("198.51.100.211", minuteNow() - 1),
    }))!.status,
    200,
    "a minute old",
  );
  assert.equal(
    (await g.start({
      "cf-connecting-ip": PROXY,
      "x-gateway-client-ip": "198.51.100.212",
      "x-gateway-client-mac": mac("198.51.100.212", minuteNow() + 1),
    }))!.status,
    200,
    "a minute ahead",
  );
});

test("with no secret here (or a short one) nothing is read from the headers, and a notice says so once", async () => {
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    for (const env of [{}, { GATEWAY_EDGE_SECRET: "short" }]) {
      const g = await gateway(env);
      const out = await statuses(g.start, 125, (i: number) => ({
        "cf-connecting-ip": PROXY,
        "x-gateway-client-ip": `198.51.100.${(i % 250) + 1}`,
        "x-gateway-client-mac": mac(
          `198.51.100.${(i % 250) + 1}`,
          minuteNow(),
          SECRET,
        ),
      }));
      assert.equal(
        out.filter((s) => s === 200).length,
        120,
        "what it was before: the proxy's address is the bucket",
      );
      assert.equal(out.at(-1), 429);
    }
  } finally {
    console.warn = warn;
  }
  assert.equal(
    warned.filter((l) => l.includes('"auth":"edge_secret_unset"')).length,
    1,
    "once, not per request",
  );
  assert.ok(!warned.join("\n").includes(SECRET));
});

test("the other open endpoints keep their address from the proxy, and the header does not move them", async () => {
  const g = await gateway({ GATEWAY_EDGE_SECRET: SECRET });
  const token = (headers: Record<string, string>) =>
    authRoutes(
      standIn(g.env),
      new Request("https://api.clanker.test/auth/token", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: "{}",
      }),
      new URL("https://api.clanker.test/auth/token"),
    );
  let last;
  for (let i = 0; i < 25; i++)
    last = await token({
      "cf-connecting-ip": PROXY,
      "x-forwarded-for": `198.51.100.${i}, 192.0.2.1`,
    });
  assert.equal(last!.status, 429);
  // A vouched address is the visitor's on any open endpoint, so it has its own bucket there too.
  assert.notEqual((await token(vouched("198.51.100.77")))!.status, 429);
});

// The app's worker as the repository ships it, calling the gateway above through its own `fetch`.
async function app(
  gatewayEnv: Record<string, unknown>,
  workerEnv: Record<string, unknown>,
) {
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(APP_WORKER.replace("__API_ORIGIN__", "https://api.clanker.test")).toString("base64")}#${Math.random()}`
  );
  const g = await gateway(gatewayEnv);
  const real = globalThis.fetch;
  const seen: Request[] = [];
  globalThis.fetch = (async (input: RequestInfo, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== "https://api.clanker.test")
      throw new Error(`unexpected fetch to ${url.origin}`);
    seen.push(req);
    return authRoutes(standIn(g.env), req, url);
  }) as typeof fetch;
  // A start that went through is the 302 to GitHub; one the limit refused is the 302 back to the login page.
  const visit = async (address: string) => {
    const r = await mod.default.fetch(
      new Request("https://app.clanker.test/auth/github/start", {
        headers: address ? { "cf-connecting-ip": address } : {},
        redirect: "manual",
      }),
      { ASSETS: { fetch: async () => new Response("shell") }, ...workerEnv },
    );
    return {
      status: r.status,
      location: r.headers.get("location") ?? "",
      headers: r.headers,
      allowed: (r.headers.get("location") ?? "").startsWith(
        "https://github.example/",
      ),
    };
  };
  return { visit, seen, restore: () => (globalThis.fetch = real) };
}

test("the app's worker states each visitor, and the gateway counts each one: one visitor at 500 starts leaves the next one in", async () => {
  const a = await app(
    { GATEWAY_EDGE_SECRET: SECRET },
    { GATEWAY_EDGE_SECRET: SECRET },
  );
  try {
    let over = 0;
    for (let i = 0; i < 500; i++)
      if (!(await a.visit("198.51.100.1")).allowed) over++;
    assert.equal(over, 380, "the loud visitor is limited at 120 a minute");
    const other = await a.visit("198.51.100.2");
    assert.ok(other.allowed, "another visitor is not");
    // What crossed: the address and the MAC, nothing of the secret; the browser's own cookie never.
    const sent = a.seen.at(-1);
    assert.equal(sent!.headers.get("x-gateway-client-ip"), "198.51.100.2");
    assert.match(
      sent!.headers.get("x-gateway-client-mac") ?? "",
      /^\d+\.[0-9a-f]{64}$/,
    );
    assert.ok(![...sent!.headers.values()].some((v) => v.includes(SECRET)));
    // A visitor the platform names no address for is stated as none.
    await a.visit("");
    assert.equal(a.seen.at(-1)!.headers.get("x-gateway-client-ip"), null);
  } finally {
    a.restore();
  }
});

test("a worker holding another secret than the gateway's is counted as the app's own address, as before", async () => {
  const a = await app(
    { GATEWAY_EDGE_SECRET: SECRET },
    { GATEWAY_EDGE_SECRET: "a-different-secret-of-sixteen+" },
  );
  try {
    const out = [];
    for (let i = 0; i < 125; i++)
      out.push((await a.visit(`198.51.100.${(i % 250) + 1}`)).allowed);
    assert.equal(out.filter(Boolean).length, 120);
    assert.equal(out.at(-1), false, "every visitor was the one address");
  } finally {
    a.restore();
  }
});

test("a worker with no secret states nobody, and says so once", async () => {
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...x) => warned.push(x.join(" "));
  const a = await app({}, {});
  try {
    await a.visit("198.51.100.1");
    await a.visit("198.51.100.2");
    assert.equal(a.seen.at(-1)!.headers.get("x-gateway-client-ip"), null);
    assert.equal(a.seen.at(-1)!.headers.get("x-gateway-client-mac"), null);
  } finally {
    a.restore();
    console.warn = warn;
  }
  assert.equal(
    warned.filter((l) => l.includes('"app":"edge_secret_unset"')).length,
    1,
    "once, not per request",
  );
});
