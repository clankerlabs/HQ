import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

/**
 * A pod's DNS names are WRITE-AHEAD. The record keeps
 * `pod.dns.published` (what the last successful run wrote) and `pod.dns.pendingPrune` (names a run
 * decided to remove, written into the record BEFORE it called DNS and cleared after the call
 * succeeded), so a crash between the host script and the publish, or a removal DNS refused, is
 * finished by the next run instead of orphaning names.
 *
 *   published  nothing is owed to DNS
 *   pruning    `pendingPrune` is not empty: the next run removes those names first
 *   removed    the pod is gone and every name with it
 */
export const podDnsLifecycle = defineLifecycle({
  name: "pod_dns",
  initial: "published",
  events: ["plan", "publish_ok", "publish_failed", "teardown", "removal_ok"],
  states: {
    published: {
      on: {
        // A plan that drops names (a departed member) owes DNS their removal.
        plan: [
          {
            to: "pruning",
            guard: (c: { departed?: number }) => (c.departed ?? 0) > 0,
            effects: ["write-pending-prune"],
          },
          { to: "published" },
        ],
        publish_ok: { to: "published" },
        // The names are written again by the next run; nothing is owed.
        publish_failed: { to: "published" },
        teardown: { to: "pruning", effects: ["write-pending-prune"] },
      },
    },
    pruning: {
      on: {
        plan: { to: "pruning", effects: ["write-pending-prune"] },
        publish_ok: { to: "published", effects: ["clear-pending-prune"] },
        publish_failed: { to: "pruning" },
        teardown: { to: "pruning", effects: ["write-pending-prune"] },
        removal_ok: { to: "removed", effects: ["delete-record"] },
      },
    },
    removed: { terminal: true },
  },
});

export type PodDnsState = "published" | "pruning" | "removed";

/** `pruning` while the record owes DNS names. */
export function podDnsStateOf(c: { pendingPrune: number }): PodDnsState {
  return c.pendingPrune > 0 ? "pruning" : "published";
}

/** The effects the lifecycle asks for on `event` (none when the pair is refused). */
export function podDnsEffects(
  state: PodDnsState,
  event: "plan" | "teardown" | "publish_ok",
  ctx: { departed?: number } = {},
): readonly string[] {
  const r = transition(podDnsLifecycle, state, event, ctx);
  return r.ok ? r.effects : [];
}
