import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * `hq state move --host <id> --to <backend>`: a host's state carried from the home its spec names to
 * another, as one lifecycle. The spec's `state` block IS where the host's state is, so the one write
 * that matters is the last: until the spec is rewritten the source stays the home and every earlier
 * step can be run again (an object the target already holds with the same bytes is left as it is).
 *
 * The state is the step the run has reached; each step is begun by the event that names it, and a
 * step that throws ends the verb at the state before it, with the spec as it was.
 *
 * - `requested`: nothing was read.
 * - `planned`: the rewritten spec was parsed and checked, and names another home than the source.
 * - `prepared`: the target is ready to hold objects (a bucket or a folder exists).
 * - `read`: the host's objects were read from the source: not locked, not empty, with the key that
 *   decrypts the secrets they hold.
 * - `written`: every object is in the target, all or nothing: one that was there with other bytes
 *   refused the whole write before any was written.
 * - `verified`: the stored secret names read back from the target are the ones the source held.
 * - `switched`: the spec names the target. The source is left as it was; removing it is the owner's.
 */
export const stateMoveLifecycle = defineLifecycle<
  | "requested"
  | "planned"
  | "prepared"
  | "read"
  | "written"
  | "verified"
  | "switched",
  "plan" | "prepare" | "read" | "write" | "verify" | "switch"
>({
  name: "state_move",
  initial: "requested",
  events: ["plan", "prepare", "read", "write", "verify", "switch"],
  states: {
    requested: { on: { plan: { to: "planned" } } },
    planned: { on: { prepare: { to: "prepared" } } },
    prepared: { on: { read: { to: "read" } } },
    read: { on: { write: { to: "written", effects: ["write-objects"] } } },
    written: { on: { verify: { to: "verified" } } },
    verified: {
      on: { switch: { to: "switched", effects: ["rewrite-spec"] } },
    },
    switched: { terminal: true },
  },
});
