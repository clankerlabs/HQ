/**
 * The pod's fixed names, shared by the planner (`plan.ts`) and the model (`build.ts`): kept in a
 * module of their own so the model reaches neither the planner nor what the planner checks a
 * host against (`tests/pod-model-boundary.test.ts`).
 */

/** The five volume keys every generated compose file carries, verbatim (the legacy names). */
export const VOLUME_KEYS = [
  "repo-data",
  "postgres-data",
  "tailscale-state",
  "ssh-keys",
  "docker-data",
] as const;

/** The pod's network-owning service (a pause container: the tailnet device, the front door, the switch). */
export const POD_NET_SERVICE = "net";
