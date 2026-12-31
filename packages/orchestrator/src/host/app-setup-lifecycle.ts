import { createPublicKey } from "node:crypto";
import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";
import { sha256 } from "../shared/values.ts";

/**
 * Setting up one GitHub App (a release purpose's, or the host's own sign-in App) as one lifecycle.
 *
 * The exchange of GitHub's one-time code is irreversible: it creates the App, spends the code, and its
 * answer holds the App's ONLY copy of the private key. The store writes that follow are separate, so a
 * run killed between two of them used to leave a combination nobody named (a new key beside an old id,
 * or an App on GitHub with no trace in the store).
 *
 * The state is DERIVED on every run from what the store holds, never kept beside it: the App's intent
 * record (`<app>AppIntent`, no secret in it), the stored key and the stored id. The record is written
 * BEFORE each outside step, so whatever prefix of the writes a killed run leaves is one of these:
 *
 * - `idle`: nothing is in flight. The store holds a whole App (verify it) or none (make the link).
 * - `exchanging`: a run recorded that it is about to exchange a code, and stopped before it recorded
 *   an App. GitHub may have made one whose key is lost: the next run says so, once.
 * - `exchanged`: the App is recorded (id, slug, page and its key's public fingerprint), and the stored
 *   key is not that App's. Its key is lost: the next run names the App and its page, once, for the
 *   person to delete, instead of making another one.
 * - `key_stored`: the stored key is the recorded App's and the id is not yet stored (or is an older
 *   App's). The next run finishes: it stores the id (and, for the sign-in App, its client id).
 *
 * Writes, in order: the record `exchanging`, the exchange, the record of the App, the secrets (the
 * sign-in App's client secret, then the key), then the id (the sign-in App's client id, then its id).
 * The id is written last, so a stored id that equals the record's means the run finished.
 */
export const appSetupLifecycle = defineLifecycle({
  name: "app_setup",
  initial: "idle",
  events: [
    // A person asks for the next step (`setup app link`, `setup github-app`).
    "link",
    // A person hands in a sealed code (`setup app accept`, `setup github-app --sealed`).
    "accept",
    // GitHub answered the exchange with an App.
    "exchange_ok",
    // GitHub says it does not know the code: this call created nothing.
    "exchange_refused",
    // No clear answer (the network, a server error, an answer that is not JSON).
    "exchange_unknown",
    // The run stores the App's secrets.
    "store_key",
    // The run stores the App's id.
    "store_id",
  ],
  states: {
    idle: {
      on: {
        link: [
          {
            to: "idle",
            guard: (c: AppSetupContext) => c.stored === true,
            effects: ["check-stored"],
          },
          { to: "idle", effects: ["open-link"] },
        ],
        accept: {
          to: "exchanging",
          effects: ["record-exchanging", "exchange"],
        },
      },
    },
    exchanging: {
      on: {
        // Said once, then the record is closed: the next link makes the next App.
        link: { to: "idle", effects: ["report-lost-exchange", "close-record"] },
        // The same sealed text again: the code may still be good.
        accept: { to: "exchanging", effects: ["exchange"] },
        exchange_ok: { to: "exchanged", effects: ["record-app"] },
        exchange_refused: [
          {
            to: "idle",
            // An earlier run may have spent the code: say what it may have made.
            guard: (c: AppSetupContext) => c.retry === true,
            effects: ["report-lost-exchange", "close-record"],
          },
          { to: "idle", effects: ["close-record"] },
        ],
        // Kept: the next run says an App may exist.
        exchange_unknown: { to: "exchanging" },
      },
    },
    exchanged: {
      on: {
        link: { to: "idle", effects: ["report-orphan", "close-record"] },
        accept: { to: "idle", effects: ["report-orphan", "close-record"] },
        store_key: { to: "key_stored", effects: ["write-key"] },
      },
    },
    key_stored: {
      on: {
        link: { to: "idle", effects: ["write-id", "check-stored"] },
        // The sealed code of the run that stopped: finish it, never exchange again.
        accept: {
          to: "idle",
          effects: ["write-id", "burn-inbox", "check-stored"],
        },
        store_id: { to: "idle", effects: ["write-id"] },
      },
    },
  },
});

export type AppSetupState = (typeof appSetupLifecycle.stateNames)[number];
export type AppSetupEvent = (typeof appSetupLifecycle.events)[number];

/** What a guard reads: does the store hold a whole App, and did this accept begin in `exchanging`. */
export interface AppSetupContext {
  stored?: boolean;
  retry?: boolean;
}

/** The effects of one move. A refused pair is the engine's own fault: it throws, naming the pair. */
export function appSetupEffects(
  state: AppSetupState,
  event: AppSetupEvent,
  ctx: AppSetupContext = {},
): readonly string[] {
  const r = transition(appSetupLifecycle, state, event, ctx);
  if (!r.ok)
    throw new Error(
      `app setup: ${event} is not a move from ${state} (${r.reason})`,
    );
  return r.effects;
}

// ── the record ───────────────────────────────────────────────────────────────

/** Which App a record is for: a release purpose, or the host's own sign-in App. */
export type AppKind = string;

/** The stored name of an App's intent record: `replicatorAppIntent`, `releaseAppIntent`, `signinAppIntent`. */
export function appIntentName(app: AppKind): string {
  return `${app}AppIntent`;
}

/**
 * The intent record. Not a secret: an App's id, slug, page, client id and owner are public, and the
 * key's fingerprint is a hash of its PUBLIC half.
 */
export type AppIntent =
  | { phase: "exchanging"; at: string; name?: string | undefined }
  | {
      phase: "exchanged";
      id: number;
      slug: string;
      html_url: string;
      /** sha256 of the public key, DER (SPKI), hex. */
      key: string;
      client_id?: string | undefined;
      owner?: string | undefined;
    }
  | { phase: "closed" };

/** The record as stored; anything unreadable reads as closed (nothing in flight). */
export function readIntent(text: string | undefined): AppIntent {
  if (!text) return { phase: "closed" };
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    if (v.phase === "exchanging" && typeof v.at === "string")
      return {
        phase: "exchanging",
        at: v.at,
        ...(typeof v.name === "string" ? { name: v.name } : {}),
      };
    if (
      v.phase === "exchanged" &&
      Number.isInteger(v.id) &&
      typeof v.slug === "string" &&
      typeof v.html_url === "string" &&
      typeof v.key === "string"
    )
      return {
        phase: "exchanged",
        id: v.id as number,
        slug: v.slug,
        html_url: v.html_url,
        key: v.key,
        ...(typeof v.client_id === "string" ? { client_id: v.client_id } : {}),
        ...(typeof v.owner === "string" ? { owner: v.owner } : {}),
      };
  } catch {
    /* not a record: nothing in flight */
  }
  return { phase: "closed" };
}

/** The fingerprint of a private key's public half; undefined for text that is not a key. */
export function keyFingerprint(pem: string | undefined): string | undefined {
  if (!pem) return undefined;
  try {
    const der = createPublicKey(pem.replace(/\\n/g, "\n")).export({
      type: "spki",
      format: "der",
    });
    return sha256(der);
  } catch {
    return undefined;
  }
}

/** What a run reads from the store before it moves. */
export interface AppObservation {
  intent: AppIntent;
  /** The stored private key, when there is one. */
  key: string | undefined;
  /** The stored App id, when there is one. */
  id: string | undefined;
}

/** The state the store is in. */
export function appSetupStateOf(o: AppObservation): AppSetupState {
  const i = o.intent;
  if (i.phase === "exchanging") return "exchanging";
  // The id is written last: the record's id stored means the run finished.
  if (i.phase === "exchanged" && o.id !== String(i.id))
    return keyFingerprint(o.key) === i.key ? "key_stored" : "exchanged";
  return "idle";
}
