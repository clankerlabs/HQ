import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as crypto from "node:crypto";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  appIntentName,
  appSetupLifecycle,
  appSetupEffects,
  appSetupStateOf,
  keyFingerprint,
  readIntent,
  type AppIntent,
} from "../src/host/app-setup-lifecycle.ts";

const pem = () =>
  crypto
    .generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs1", format: "pem" })
    .toString();

/** Every (state, event) pair of the app-setup lifecycle is decided here. */
describe("the app-setup lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const exchange = { to: "exchanging", effects: ["exchange"] } as const;
  const lost = {
    to: "idle",
    effects: ["report-lost-exchange", "close-record"],
  } as const;
  const orphan = {
    to: "idle",
    effects: ["report-orphan", "close-record"],
  } as const;

  it("decides every pair", () => {
    const decided = expectTable(appSetupLifecycle, {
      idle: {
        link: [
          { ctx: { stored: true }, to: "idle", effects: ["check-stored"] },
          { ctx: { stored: false }, to: "idle", effects: ["open-link"] },
        ],
        accept: {
          to: "exchanging",
          effects: ["record-exchanging", "exchange"],
        },
        // Nothing is exchanged or written from here but through `accept`.
        exchange_ok: no,
        exchange_refused: no,
        exchange_unknown: no,
        store_key: no,
        store_id: no,
      },
      exchanging: {
        link: lost,
        accept: exchange,
        exchange_ok: { to: "exchanged", effects: ["record-app"] },
        exchange_refused: [
          { ctx: { retry: true }, ...lost },
          { ctx: { retry: false }, to: "idle", effects: ["close-record"] },
        ],
        exchange_unknown: { to: "exchanging" },
        // No App is recorded yet: there is no key and no id to store.
        store_key: no,
        store_id: no,
      },
      exchanged: {
        // The key is lost: the App is named, never made again behind the person's back.
        link: orphan,
        accept: orphan,
        exchange_ok: no,
        exchange_refused: no,
        exchange_unknown: no,
        store_key: { to: "key_stored", effects: ["write-key"] },
        // An id is never stored before its key.
        store_id: no,
      },
      key_stored: {
        link: { to: "idle", effects: ["write-id", "check-stored"] },
        accept: {
          to: "idle",
          effects: ["write-id", "burn-inbox", "check-stored"],
        },
        exchange_ok: no,
        exchange_refused: no,
        exchange_unknown: no,
        store_key: no,
        store_id: { to: "idle", effects: ["write-id"] },
      },
    });
    assert.equal(decided, 28);
  });

  it("liveness: every state comes back to idle", () => {
    const reach = new Set<string>(["idle"]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of appSetupLifecycle.stateNames) {
        const on = appSetupLifecycle.spec.states[s].on ?? {};
        for (const t of Object.values(on)) {
          const tos = (Array.isArray(t) ? t : [t]).map(
            (x: { to: string }) => x.to,
          );
          if (tos.some((to) => reach.has(to)) && !reach.has(s)) {
            reach.add(s);
            grew = true;
          }
        }
      }
    }
    assert.deepEqual(
      [...reach].sort(),
      [...appSetupLifecycle.stateNames].sort(),
    );
  });

  it("a refused pair is an error that names it", () => {
    assert.throws(() => appSetupEffects("exchanged", "store_id"), {
      message: /store_id is not a move from exchanged/,
    });
  });
});

describe("the state, derived from the store", () => {
  const key = pem();
  const other = pem();
  const app: AppIntent = {
    phase: "exchanged",
    id: 4242,
    slug: "hq-replicator",
    html_url: "https://github.com/apps/hq-replicator",
    key: keyFingerprint(key)!,
  };
  const closed: AppIntent = { phase: "closed" };

  it("names every prefix of the writes", () => {
    // Nothing recorded, a whole App or none.
    assert.equal(
      appSetupStateOf({ intent: closed, key: undefined, id: undefined }),
      "idle",
    );
    assert.equal(
      appSetupStateOf({ intent: closed, key: other, id: "1" }),
      "idle",
    );
    // The exchange began.
    assert.equal(
      appSetupStateOf({
        intent: { phase: "exchanging", at: "2026-12-14T00:00:00Z" },
        key: other,
        id: "1",
      }),
      "exchanging",
    );
    // The App recorded; no key, or an older App's key.
    assert.equal(
      appSetupStateOf({ intent: app, key: undefined, id: undefined }),
      "exchanged",
    );
    assert.equal(
      appSetupStateOf({ intent: app, key: other, id: "1" }),
      "exchanged",
    );
    // Its key stored; no id, or an older App's id.
    assert.equal(
      appSetupStateOf({ intent: app, key, id: undefined }),
      "key_stored",
    );
    assert.equal(appSetupStateOf({ intent: app, key, id: "1" }), "key_stored");
    // Its id stored: the run finished. A key replaced later (a rotated key) does not reopen it.
    assert.equal(appSetupStateOf({ intent: app, key, id: "4242" }), "idle");
    assert.equal(
      appSetupStateOf({ intent: app, key: other, id: "4242" }),
      "idle",
    );
  });

  it("reads anything that is not a record as nothing in flight, and fingerprints only a key", () => {
    assert.deepEqual(readIntent(undefined), { phase: "closed" });
    assert.deepEqual(readIntent("{ not json"), { phase: "closed" });
    assert.deepEqual(
      readIntent(JSON.stringify({ phase: "exchanged", id: "x" })),
      { phase: "closed" },
    );
    assert.deepEqual(readIntent(JSON.stringify(app)), app);
    assert.equal(keyFingerprint("not a key"), undefined);
    assert.match(keyFingerprint(key)!, /^[0-9a-f]{64}$/);
    assert.notEqual(keyFingerprint(key), keyFingerprint(other));
  });

  it("names the record after its App", () => {
    assert.equal(appIntentName("replicator"), "replicatorAppIntent");
    assert.equal(appIntentName("signin"), "signinAppIntent");
  });
});
