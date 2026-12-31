import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";
import { parseHostKeyLine } from "./hostkey.ts";

/**
 * The host's recorded ssh host key (host/hostkey.ts) as ONE lifecycle. Its state is the one value
 * the host's store holds under `hostSshHostKey`, so every move is ONE write of that value:
 *
 *   unrecorded     nothing stored: the first connection records what it sees (trust on first use)
 *   pinned         `<alias> ssh-ed25519 <key>`: every connection is checked against it, and a
 *                  key no recorded intent explains is refused
 *   rekey-pending  the same line with the word `rekey-pending` after it: a `host up` is about to
 *                  apply a plan that creates or replaces the server, so the recorded key is about
 *                  to be void. Written BEFORE the apply. The next connection records the key it
 *                  sees, and that write (the plain line) clears the intent.
 *
 * The marker is a trailing comment of the line, which a reader of the line already ignores.
 *
 * Events: `connect` (a connection with no deliberate replacement), `replace_planned` (the apply
 * about to run creates or replaces the server), `rekey` (a deliberate replacement: `host trust`,
 * or the run whose own apply replaced the server).
 */
export const hostKeyLifecycle = defineLifecycle({
  name: "host_key",
  initial: "unrecorded",
  events: ["connect", "replace_planned", "rekey"],
  states: {
    unrecorded: {
      on: {
        connect: { to: "pinned", effects: ["record-key"] },
        // Nothing recorded, nothing to void: the first connection records the key.
        replace_planned: { to: "unrecorded" },
        rekey: { to: "pinned", effects: ["record-key"] },
      },
    },
    pinned: {
      on: {
        connect: { to: "pinned", effects: ["pin"] },
        replace_planned: { to: "rekey-pending", effects: ["write-intent"] },
        rekey: { to: "pinned", effects: ["record-key"] },
      },
    },
    "rekey-pending": {
      on: {
        // The run that wrote the intent did not record the new key: this connection does.
        connect: { to: "pinned", effects: ["record-key"] },
        replace_planned: { to: "rekey-pending" },
        rekey: { to: "pinned", effects: ["record-key"] },
      },
    },
  },
});

export type HostKeyState = "unrecorded" | "pinned" | "rekey-pending";

/** The word after the line that records the intent. */
const REKEY_PENDING = "rekey-pending";

/** The state the stored value says (a value that is not a key line reads `pinned`: the reader refuses it). */
export function hostKeyStateOf(stored: string | undefined): HostKeyState {
  if (stored === undefined) return "unrecorded";
  const words = stored.trim().split(/\s+/);
  return parseHostKeyLine(stored) && words[3] === REKEY_PENDING
    ? "rekey-pending"
    : "pinned";
}

/** The stored value with the intent: the normalised line, then the marker. */
export function withRekeyIntent(line: string): string {
  const p = parseHostKeyLine(line);
  if (!p) throw new Error("not a host key line");
  return `${p.alias} ${p.type} ${p.key} ${REKEY_PENDING}`;
}

/** The effects the lifecycle asks for (none when the pair is refused). */
export function hostKeyEffects(
  state: HostKeyState,
  event: "connect" | "replace_planned" | "rekey",
): readonly string[] {
  const r = transition(hostKeyLifecycle, state, event);
  return r.ok ? r.effects : [];
}
