// Overlapping rotation of GATEWAY_BROKER_SECRET: GATEWAY_BROKER_SECRET_PREVIOUS is a second key every
// VERIFY site also tries (the pod cookie, a hook URL's MAC, the broker capability and its expiry proof);
// every SIGN site uses the current key alone. Run in this process, no server: each signer is called with
// an environment in each phase of a rotation.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { standIn } from "@clankerlabs/common/testing";
import { mintPodCookie, readPodCookie } from "../src/auth/pod-gate.ts";
import { hookMacOk, mintHookSecret } from "../src/workspace/hook-secret.ts";
import { brokerCapability, brokerExpiry } from "../src/broker/capability.ts";
import { brokerRoutes } from "../src/broker/routes.ts";
import {
  brokerKeys,
  keyOverlapStats,
  resetKeyOverlap,
  verifyWithAny,
} from "../src/shared/keys.ts";

const OLD = "the-old-broker-secret-of-at-least-32-chars!";
const NEW = "the-new-broker-secret-of-at-least-32-chars!";
// During the overlap the new value is the secret and the old one is the previous; after `--finish` only the new one.
const OVERLAP = {
  GATEWAY_BROKER_SECRET: NEW,
  GATEWAY_BROKER_SECRET_PREVIOUS: OLD,
};
const FINISHED = { GATEWAY_BROKER_SECRET: NEW };
const BEFORE = { GATEWAY_BROKER_SECRET: OLD };

const HOST = "dev-octocat.clanker.test";
const claims = (extra = {}) => ({
  login: "octocat",
  github_id: 1001,
  exp: Date.now() + 60_000,
  ...extra,
});

beforeEach(() => resetKeyOverlap());

test("brokerKeys: the secret first, the previous only when it is usable", () => {
  assert.deepEqual(brokerKeys({}), []);
  assert.deepEqual(brokerKeys({ GATEWAY_BROKER_SECRET: "" }), []);
  assert.deepEqual(brokerKeys(BEFORE), [OLD]);
  assert.deepEqual(brokerKeys(OVERLAP), [NEW, OLD]);
  assert.deepEqual(
    brokerKeys({ ...FINISHED, GATEWAY_BROKER_SECRET_PREVIOUS: "" }),
    [NEW],
    "an empty previous is an absent one (what `--finish` leaves in a store that cannot delete)",
  );
  assert.deepEqual(
    brokerKeys({ GATEWAY_BROKER_SECRET_PREVIOUS: OLD }),
    [],
    "a previous alone is no key: nothing signs it in",
  );
  assert.deepEqual(
    brokerKeys({
      GATEWAY_BROKER_SECRET: NEW,
      GATEWAY_BROKER_SECRET_PREVIOUS: NEW,
    }),
    [NEW],
    "a previous equal to the secret is ignored",
  );
});

test("a previous key shorter than 32 characters is ignored, with one warning that never holds the value", () => {
  const short = "short-previous-key";
  const warned: string[] = [];
  const original = console.warn;
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    for (let i = 0; i < 3; i++)
      assert.deepEqual(
        brokerKeys({
          GATEWAY_BROKER_SECRET: NEW,
          GATEWAY_BROKER_SECRET_PREVIOUS: short,
        }),
        [NEW],
      );
  } finally {
    console.warn = original;
  }
  assert.equal(warned.length, 1, "once, not on every request");
  assert.match(warned[0]!, /GATEWAY_BROKER_SECRET_PREVIOUS/);
  assert.match(warned[0]!, /32/);
  assert.ok(!warned[0]!.includes(short), "the value is never printed");
});

test("verifyWithAny tries every key (no early return), answers the one that matched, and counts only the previous key", async () => {
  const seen: string[] = [];
  const check = (wanted: string) => async (key: string) => {
    seen.push(key);
    return key === wanted;
  };
  assert.equal(await verifyWithAny(OVERLAP, check(NEW), "pod-cookie"), NEW);
  assert.deepEqual(
    seen,
    [NEW, OLD],
    "the previous is tried even though the first matched: the time does not say which one did",
  );
  assert.deepEqual(keyOverlapStats().previousUses, {});
  seen.length = 0;
  assert.equal(await verifyWithAny(OVERLAP, check(OLD), "pod-cookie"), OLD);
  assert.deepEqual(keyOverlapStats().previousUses, { "pod-cookie": 1 });
  assert.equal(
    await verifyWithAny(OVERLAP, check("neither"), "pod-cookie"),
    null,
  );
  assert.equal(await verifyWithAny(FINISHED, check(OLD), "pod-cookie"), null);
  assert.deepEqual(
    keyOverlapStats().previousUses,
    { "pod-cookie": 1 },
    "a refusal is not a use",
  );
  const stats = JSON.stringify(keyOverlapStats());
  assert.ok(
    !stats.includes(OLD) && !stats.includes(NEW),
    "names and counts, never a value",
  );
});

test("the audit line for a previous-key use names the surface and a count, never a value, and is not repeated for every request", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    for (let i = 0; i < 5; i++)
      await verifyWithAny(OVERLAP, async (key) => key === OLD, "hook");
  } finally {
    console.log = original;
  }
  assert.equal(
    lines.length,
    1,
    "the first use is logged; the rest within the minute are counted",
  );
  assert.deepEqual(JSON.parse(lines[0]!), {
    gateway: "broker-key",
    key: "previous",
    surface: "hook",
    uses: 1,
  });
  assert.deepEqual(keyOverlapStats().previousUses, { hook: 5 });
});

test("pod cookie: signed under the old key verifies while the previous is set and not after; the new key verifies in both phases", async () => {
  const oldCookie = await mintPodCookie(BEFORE, HOST, claims());
  assert.ok(
    await readPodCookie(BEFORE, oldCookie, HOST),
    "before the rotation",
  );
  assert.ok(
    await readPodCookie(OVERLAP, oldCookie, HOST),
    "during the overlap",
  );
  assert.deepEqual(keyOverlapStats().previousUses, { "pod-cookie": 1 });
  assert.equal(
    await readPodCookie(FINISHED, oldCookie, HOST),
    null,
    "after --finish",
  );

  const newCookie = await mintPodCookie(OVERLAP, HOST, claims());
  assert.ok(
    await readPodCookie(OVERLAP, newCookie, HOST),
    "signed during the overlap, read during it",
  );
  assert.ok(
    await readPodCookie(FINISHED, newCookie, HOST),
    "and read after it",
  );
  assert.equal(
    await readPodCookie(BEFORE, newCookie, HOST),
    null,
    "the new key signs: the old key alone does not verify it",
  );
  assert.deepEqual(
    keyOverlapStats().previousUses,
    { "pod-cookie": 1 },
    "only the old cookie counted",
  );
});

test("pod cookie: signing uses the current key alone, and garbage verifies under neither", async () => {
  const cookie = await mintPodCookie(OVERLAP, HOST, claims());
  assert.equal(
    await readPodCookie({ GATEWAY_BROKER_SECRET: OLD }, cookie, HOST),
    null,
    "not signed under the previous",
  );
  const [v, payload] = cookie.split(".");
  assert.equal(
    await readPodCookie(OVERLAP, `${v}.${payload}.${"0".repeat(64)}`, HOST),
    null,
  );
  assert.equal(await readPodCookie(OVERLAP, "garbage", HOST), null);
  assert.equal(
    await readPodCookie(OVERLAP, `${v}.${payload}.${"f".repeat(63)}`, HOST),
    null,
  );
  assert.deepEqual(keyOverlapStats().previousUses, {});
  // Still the same claims checks under the previous key: another host, expired.
  const old = await mintPodCookie(BEFORE, HOST, claims());
  assert.equal(
    await readPodCookie(OVERLAP, old, "web-dev-octocat.clanker.test"),
    null,
  );
  assert.equal(
    await readPodCookie(
      OVERLAP,
      await mintPodCookie(BEFORE, HOST, claims({ exp: Date.now() - 1 })),
      HOST,
    ),
    null,
  );
});

test("pod cookie: a previous equal to the secret, or too short, adds no key", async () => {
  const cookie = await mintPodCookie(BEFORE, HOST, claims());
  assert.equal(
    await readPodCookie(
      { GATEWAY_BROKER_SECRET: NEW, GATEWAY_BROKER_SECRET_PREVIOUS: NEW },
      cookie,
      HOST,
    ),
    null,
  );
  const original = console.warn;
  console.warn = () => {};
  try {
    assert.equal(
      await readPodCookie(
        {
          GATEWAY_BROKER_SECRET: NEW,
          GATEWAY_BROKER_SECRET_PREVIOUS: OLD.slice(0, 10),
        },
        cookie,
        HOST,
      ),
      null,
    );
  } finally {
    console.warn = original;
  }
});

test("hook URL MAC: the old key verifies during the overlap and not after; a new hook is signed with the new key", async () => {
  const id = "ws~h0123456789abcdef";
  const oldSecret = await mintHookSecret(BEFORE, id);
  assert.equal(await hookMacOk(BEFORE, id, oldSecret), true);
  assert.equal(await hookMacOk(OVERLAP, id, oldSecret), true);
  assert.deepEqual(keyOverlapStats().previousUses, { hook: 1 });
  assert.equal(await hookMacOk(FINISHED, id, oldSecret), false);

  const newSecret = await mintHookSecret(OVERLAP, id);
  assert.equal(await hookMacOk(OVERLAP, id, newSecret), true);
  assert.equal(await hookMacOk(FINISHED, id, newSecret), true);
  assert.equal(
    await hookMacOk(BEFORE, id, newSecret),
    false,
    "signed under the current key, not the previous",
  );
  assert.deepEqual(keyOverlapStats().previousUses, { hook: 1 });

  const [rand] = oldSecret.split(".");
  assert.equal(
    await hookMacOk(OVERLAP, id, `${rand}.${"0".repeat(64)}`),
    false,
  );
  assert.equal(
    await hookMacOk(OVERLAP, "ws~hffffffffffffffff", oldSecret),
    false,
    "a MAC is for its id under either key",
  );
  assert.equal(await hookMacOk(OVERLAP, id, "garbage"), false);
});

// A broker request: the capability (and its expiry proof) of a pod, asked as a probe so the answer carries
// the stage the broker stopped at: `authenticate` is a refused capability, anything else got past it.
const SUBJECT = "github:1001";
const REPOS = ["acme/hello"];
const auth = { getByName: () => ({ people: { byId: async () => null } }) };
async function ask(
  env: {
    GATEWAY_BROKER_SECRET: string;
    GATEWAY_BROKER_REQUIRE_EXPIRY?: string;
  },
  capability: string,
  expiry?: string,
) {
  const url = new URL(
    "https://gateway.test/broker/git-credential?repo=acme/hello&probe=1",
  );
  const headers: Record<string, string> = {
    authorization: `Bearer ${capability}`,
    "x-factory-subject": SUBJECT,
    "x-factory-repos": REPOS.join(","),
  };
  if (expiry) headers["x-factory-expiry"] = expiry;
  const r = await brokerRoutes(
    standIn({ ...env, AUTH: standIn(auth) }),
    new Request(url, { method: "POST", headers }),
    url,
  );
  return r!.headers.get("x-factory-broker-stage");
}
const inOneHour = () => Math.floor(Date.now() / 1000) + 3600;

test("broker capability and its expiry proof: the old key passes during the overlap and is refused after", async () => {
  const exp = inOneHour();
  const cap = await brokerCapability(OLD, SUBJECT, REPOS);
  const proof = await brokerExpiry(OLD, SUBJECT, REPOS, 0, exp);
  assert.notEqual(await ask(BEFORE, cap, proof), "authenticate");
  assert.notEqual(
    await ask(OVERLAP, cap, proof),
    "authenticate",
    "during the overlap",
  );
  assert.deepEqual(keyOverlapStats().previousUses, { capability: 1 });
  assert.equal(
    await ask(FINISHED, cap, proof),
    "authenticate",
    "after --finish",
  );

  const newCap = await brokerCapability(NEW, SUBJECT, REPOS);
  const newProof = await brokerExpiry(NEW, SUBJECT, REPOS, 0, exp);
  assert.notEqual(await ask(OVERLAP, newCap, newProof), "authenticate");
  assert.notEqual(await ask(FINISHED, newCap, newProof), "authenticate");
  assert.equal(
    await ask(BEFORE, newCap, newProof),
    "authenticate",
    "the old key alone does not verify what the new one signed",
  );
  assert.deepEqual(
    keyOverlapStats().previousUses,
    { capability: 1 },
    "only the old capability counted",
  );
});

test("broker: a garbage capability, or a proof from the other key, passes under neither", async () => {
  const exp = inOneHour();
  const oldCap = await brokerCapability(OLD, SUBJECT, REPOS);
  const newProof = await brokerExpiry(NEW, SUBJECT, REPOS, 0, exp);
  assert.equal(await ask(OVERLAP, "0".repeat(64)), "authenticate");
  assert.equal(await ask(OVERLAP, "garbage"), "authenticate");
  // The capability matched the previous key, so its proof must too: two keys never vouch for one request.
  assert.equal(
    await ask(OVERLAP, oldCap, newProof),
    "authenticate",
    "the proof is judged under the key that matched the capability",
  );
  assert.equal(
    await ask({ ...OVERLAP, GATEWAY_BROKER_REQUIRE_EXPIRY: "1" }, oldCap),
    "expired",
    "a required proof is still required",
  );
});
