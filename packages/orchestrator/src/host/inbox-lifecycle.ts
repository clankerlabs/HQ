import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * The secret inbox's one-time key (`host/inbox.ts`), as one lifecycle. A run (`secrets inbox open`,
 * `secrets inbox accept`, `setup app accept`, `setup github-app --sealed`) walks it with `phase()`;
 * the store holds the key (`secretInboxSeed`), so the state is OBSERVED at the start of every run and
 * never kept beside it.
 *
 * - `unobserved`: nothing looked at the store yet (the initial state of a run).
 * - `closed`: the store holds no key: no link was ever made. Nothing can be opened.
 * - `open`: the store holds a key. A link made for its public half is out, and text sealed to it can
 *   be opened. A refusal here (text sealed to another key, damaged, or already used) keeps the key.
 * - `unsealed`: this run opened a sealed text with the key and holds the value. A refusal here (the
 *   value is empty, too large, not named values, a name the host does not read or the link did not
 *   ask for, a name that already holds a value, an inbox opened for something else or more than an hour
 *   ago) stores nothing and keeps the key, so the same text can be tried again once what was wrong is
 *   fixed.
 * - `burned`: the key was replaced by a fresh random one, after the value was used. The text it
 *   opened can never be opened again, in this run or any later one; only a new link opens the inbox.
 *
 * `burn` is only legal from `unsealed`: a key is spent by a text that was opened with it, once, and a
 * run that burned cannot unseal again. The value is used (stored, exchanged) BEFORE the burn, so a
 * failure in between leaves the same text usable.
 */
export const inboxKeyLifecycle = defineLifecycle({
  name: "inbox_key",
  initial: "unobserved",
  events: [
    "observe_none",
    "observe_key",
    "make_key",
    "unseal",
    "refuse",
    "burn",
  ],
  states: {
    unobserved: {
      on: {
        observe_none: { to: "closed" },
        observe_key: { to: "open" },
        make_key: { to: "open", effects: ["store-key"] },
      },
    },
    closed: {
      on: {
        make_key: { to: "open", effects: ["store-key"] },
      },
    },
    open: {
      on: {
        // A new link replaces the earlier key: text sealed to the old one is refused.
        make_key: { to: "open", effects: ["store-key"] },
        unseal: { to: "unsealed" },
        refuse: { to: "open", effects: ["keep-key"] },
      },
    },
    unsealed: {
      on: {
        refuse: { to: "unsealed", effects: ["keep-key"] },
        burn: { to: "burned", effects: ["replace-key"] },
      },
    },
    burned: {
      on: {
        make_key: { to: "open", effects: ["store-key"] },
      },
    },
  },
});
