import * as crypto from "node:crypto";
import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import {
  appIntentName,
  appSetup,
  appSetupEffects,
  appSetupStateOf,
  keyFingerprint,
  readIntent,
  type AppIntent,
} from "../src/host/app-setup-lifecycle.js";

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
    const decided = expectTable(appSetup, {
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
    expect(decided).toBe(28);
  });

  it("liveness: every state comes back to idle", () => {
    const reach = new Set<string>(["idle"]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of appSetup.stateNames) {
        const on = appSetup.spec.states[s].on ?? {};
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
    expect([...reach].sort()).toEqual([...appSetup.stateNames].sort());
  });

  it("a refused pair is an error that names it", () => {
    expect(() => appSetupEffects("exchanged", "store_id")).toThrow(
      /store_id is not a move from exchanged/,
    );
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
    expect(
      appSetupStateOf({ intent: closed, key: undefined, id: undefined }),
    ).toBe("idle");
    expect(appSetupStateOf({ intent: closed, key: other, id: "1" })).toBe(
      "idle",
    );
    // The exchange began.
    expect(
      appSetupStateOf({
        intent: { phase: "exchanging", at: "2026-12-14T00:00:00Z" },
        key: other,
        id: "1",
      }),
    ).toBe("exchanging");
    // The App recorded; no key, or an older App's key.
    expect(
      appSetupStateOf({ intent: app, key: undefined, id: undefined }),
    ).toBe("exchanged");
    expect(appSetupStateOf({ intent: app, key: other, id: "1" })).toBe(
      "exchanged",
    );
    // Its key stored; no id, or an older App's id.
    expect(appSetupStateOf({ intent: app, key, id: undefined })).toBe(
      "key_stored",
    );
    expect(appSetupStateOf({ intent: app, key, id: "1" })).toBe("key_stored");
    // Its id stored: the run finished. A key replaced later (a rotated key) does not reopen it.
    expect(appSetupStateOf({ intent: app, key, id: "4242" })).toBe("idle");
    expect(appSetupStateOf({ intent: app, key: other, id: "4242" })).toBe(
      "idle",
    );
  });

  it("reads anything that is not a record as nothing in flight, and fingerprints only a key", () => {
    expect(readIntent(undefined)).toEqual({ phase: "closed" });
    expect(readIntent("{ not json")).toEqual({ phase: "closed" });
    expect(readIntent(JSON.stringify({ phase: "exchanged", id: "x" }))).toEqual(
      { phase: "closed" },
    );
    expect(readIntent(JSON.stringify(app))).toEqual(app);
    expect(keyFingerprint("not a key")).toBeUndefined();
    expect(keyFingerprint(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(keyFingerprint(key)).not.toBe(keyFingerprint(other));
  });

  it("names the record after its App", () => {
    expect(appIntentName("replicator")).toBe("replicatorAppIntent");
    expect(appIntentName("signin")).toBe("signinAppIntent");
  });
});
