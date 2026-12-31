import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * `resources destroy --host <id> --name <resource>`: the only path that deletes a shared backend, as
 * one machine. Three applies and an emptying, and the order is the safety: nothing is emptied before
 * the delete itself has been read and passed the gate, because a bucket that is already empty with
 * the resource still declared is the worst place to find a refused diff.
 *
 * - `declared`: the host spec declares the resource and the stack holds it, protected.
 * - `unprotected`: the first apply lifted the protection and changed nothing else.
 * - `gated`: the apply that leaves the resource out was previewed and the gate passed it. Nothing is
 *   emptied or deleted yet.
 * - `emptied`: the bucket holds no object (an Upstash database has none to remove).
 * - `deleted`: the last apply removed the resource. The spec must stop declaring it, or the next
 *   `host up` makes it again.
 *
 * The context says what the resource is: a `bucket` is emptied (`empty`), a `database` has nothing to
 * empty (`nothing_to_empty`), and the other event is refused for it.
 */
export const resourceDestroyLifecycle = defineLifecycle<
  "declared" | "unprotected" | "gated" | "emptied" | "deleted",
  "unprotect" | "gate" | "empty" | "nothing_to_empty" | "delete",
  { kind: "bucket" | "database" }
>({
  name: "resource_destroy",
  initial: "declared",
  events: ["unprotect", "gate", "empty", "nothing_to_empty", "delete"],
  states: {
    declared: {
      on: { unprotect: { to: "unprotected", effects: ["lift-protection"] } },
    },
    unprotected: {
      on: { gate: { to: "gated", effects: ["preview-delete"] } },
    },
    gated: {
      on: {
        empty: {
          to: "emptied",
          guard: (c) => c.kind === "bucket",
          effects: ["empty-bucket"],
        },
        nothing_to_empty: {
          to: "emptied",
          guard: (c) => c.kind === "database",
        },
      },
    },
    emptied: {
      on: { delete: { to: "deleted", effects: ["delete-resource"] } },
    },
    deleted: { terminal: true },
  },
});
