import type { HostSpec } from "./schema/host.js";

/**
 * THE PROFILES, as data: the one table every other place reads. A profile is ONE word, the mechanism or the
 * vendor you hand HQ (`test/naming-convention.test.ts` holds the closed list), and it is a shape of the host
 * spec: what the engine creates (`machine`), how pods run (`runtime`) and how the engine reaches the host
 * (`transport`). The table says which shape each profile is, what it gives in this release (`features`) and
 * what `doctor --host` checks before a verb would act (`checks`).
 *
 * Read by: `init host` (the profiles it writes, `init-host.ts`), the host spec's schema (a spec is one of
 * these shapes or is refused, `schema/host.ts`), `profiles [--json]` (this table, printed), and the doctor's
 * readiness section (`readiness.ts`). Nothing here imports a value from the schema or from a runtime, so the schema
 * (and through it the pod model, which reaches no runtime) can import it; the profiles a spec is (`profilesOf`) are
 * read in `schema/host.ts`, and the printed table (`profilesJson`, `renderProfiles`) in `profiles-verb.ts`.
 */

/** A feature of a profile in this release: given, given when the spec asks for it, or not given. */
type Support = "yes" | "optional" | "no";

/** A processor architecture the images are built for. */
export type Arch = "amd64" | "arm64";

/**
 * One line of the doctor's readiness section:
 *   engine     the container engine on this machine (Docker or Podman) answers, with its compose (for kind: on cgroup v2)
 *   kube       the host's cluster: kind's node runs in this machine's Docker (a skip line until `host up`
 *              makes it); a cluster from your kubeconfig has its file and context (read from disk, nothing
 *              asked of the API)
 *   arch       this machine's processor is one the images are built for
 *   ssh        the ssh client is here, and a server you run answers on port 22
 *   tailscale  this machine's Tailscale client is installed and connected
 *   secrets    the store holds the names the host reads
 *   provider   one read call to the vendor's API with the host's credential (never one that is billed)
 */
export const READINESS_CHECKS = [
  "engine",
  "kube",
  "arch",
  "ssh",
  "tailscale",
  "secrets",
  "provider",
] as const;
export type ReadinessCheckId = (typeof READINESS_CHECKS)[number];

export interface Profile {
  /** The one word: `init host --profile <id>`. */
  readonly id: string;
  /** What you hand HQ, in one line a person reads. */
  readonly summary: string;
  /** The `machine.provider` values of this shape; the first is the one `init host` writes. */
  readonly machine: readonly HostSpec["machine"]["provider"][];
  readonly runtime: HostSpec["runtime"];
  readonly transport: HostSpec["transport"]["provider"];
  readonly features: {
    /** The sign-in and the pods' coordination server on the host (`gateway:`). */
    readonly gateway: Support;
    /** The host joins a tailnet, the way other people reach its pods (`access.provider: tailscale`). */
    readonly tailnet: Support;
    /** `pod run`: the uncommitted tree, one command, its exit code. */
    readonly podRun: Support;
    /** A GPU in a pod. */
    readonly gpu: Support;
    /** The processors the images are built for. */
    readonly arch: readonly Arch[];
  };
  /** The readiness lines `doctor --host` prints for a host of this profile (in the order of `READINESS_CHECKS`). */
  readonly checks: readonly ReadinessCheckId[];
}

/** The images are one multi-arch index per tag (`images.yml` builds each platform on a runner of its own). */
const ALL_ARCH: readonly Arch[] = ["amd64", "arm64"];

/** The six, in the order a person is offered them. */
export const PROFILES = [
  {
    id: "docker",
    summary: "Docker on the machine hq runs on",
    machine: ["existing"],
    runtime: "compose",
    transport: "local",
    features: {
      gateway: "yes",
      tailnet: "no",
      podRun: "yes",
      gpu: "no",
      arch: ALL_ARCH,
    },
    checks: ["engine", "arch", "tailscale", "secrets"],
  },
  {
    id: "kind",
    summary: "a kind cluster HQ makes on the machine hq runs on",
    machine: ["kind"],
    runtime: "kubernetes",
    transport: "kube",
    features: {
      gateway: "optional",
      tailnet: "no",
      podRun: "no",
      gpu: "no",
      arch: ALL_ARCH,
    },
    checks: ["engine", "kube", "arch", "tailscale", "secrets"],
  },
  {
    id: "ssh",
    summary:
      "a server you already have, reached over ssh (or one a program of yours hands over, `machine.provider: exec`)",
    machine: ["existing", "exec"],
    runtime: "compose",
    transport: "ssh",
    features: {
      gateway: "optional",
      tailnet: "optional",
      podRun: "yes",
      gpu: "no",
      arch: ALL_ARCH,
    },
    checks: ["ssh", "tailscale", "secrets"],
  },
  {
    id: "kubernetes",
    summary: "a cluster from your kubeconfig",
    machine: ["existing"],
    runtime: "kubernetes",
    transport: "kube",
    features: {
      gateway: "optional",
      tailnet: "no",
      podRun: "no",
      gpu: "no",
      arch: ALL_ARCH,
    },
    checks: ["kube", "tailscale", "secrets"],
  },
  {
    id: "hetzner",
    summary: "a Hetzner server HQ creates and pays for",
    machine: ["hetzner"],
    runtime: "compose",
    transport: "ssh",
    features: {
      gateway: "optional",
      tailnet: "yes",
      podRun: "yes",
      gpu: "no",
      arch: ALL_ARCH,
    },
    checks: ["ssh", "tailscale", "secrets", "provider"],
  },
  {
    id: "aws",
    summary: "an AWS instance HQ creates and pays for",
    machine: ["aws"],
    runtime: "compose",
    transport: "ssh",
    features: {
      gateway: "optional",
      tailnet: "optional",
      podRun: "yes",
      gpu: "no",
      arch: ALL_ARCH,
    },
    checks: ["ssh", "tailscale", "secrets", "provider"],
  },
] as const satisfies readonly Profile[];

export type ProfileId = (typeof PROFILES)[number]["id"];

/** The profile ids, in the table's order. */
export const PROFILE_IDS: readonly ProfileId[] = PROFILES.map((p) => p.id);

export function profileById(id: ProfileId): Profile {
  return PROFILES.find((p) => p.id === id)!;
}

/** The shape a host spec has, in the three keys a profile is made of. */
type Shape = {
  machine: { provider: string };
  runtime: HostSpec["runtime"];
  transport: { provider: string };
};

/**
 * The profiles a host spec is: the ones whose shape it has. Empty means no profile (the schema refuses such a
 * spec). Each spec is one profile's shape: `kind` is the one whose machine is `kind`.
 */
export function profilesOf(spec: Shape): Profile[] {
  const key = shapeKey(
    spec.machine.provider,
    spec.runtime,
    spec.transport.provider,
  );
  return PROFILES.filter((p) =>
    p.machine.some((m) => shapeKey(m, p.runtime, p.transport) === key),
  );
}

/** A shape as one word: what two shapes are compared by (a host spec is a profile when its key is the profile's). */
function shapeKey(machine: string, runtime: string, transport: string): string {
  return `${machine}/${runtime}/${transport}`;
}

/** One profile's shape, as a person reads it: `machine existing, runtime compose, transport local`. */
export function shapeOf(p: Profile): string {
  return `machine ${p.machine.join(" or ")}, runtime ${p.runtime}, transport ${p.transport}`;
}

/**
 * `profiles --json`: the table, with whether this release runs pods on each (`built` answers for a runtime:
 * the runtime seam's, `runtime/index.ts`, which this table does not import because the schema imports it).
 * Stable: a golden test holds it.
 */
export function profilesJson(built: (runtime: Profile["runtime"]) => boolean): {
  profiles: (Profile & { built: boolean })[];
} {
  return {
    profiles: PROFILES.map((p) => ({ ...p, built: built(p.runtime) })),
  };
}

/** `profiles`: one block per profile. */
export function renderProfiles(
  built: (runtime: Profile["runtime"]) => boolean,
): string {
  return profilesJson(built)
    .profiles.map((p) =>
      [
        `${p.id}: ${p.summary}${p.built ? "" : " (not built in this release)"}`,
        `  ${shapeOf(p)}`,
        `  gateway ${p.features.gateway}, tailnet ${p.features.tailnet}, pod run ${p.features.podRun}, gpu ${p.features.gpu}, arch ${p.features.arch.join(", ")}`,
        `  doctor --host checks: ${p.checks.join(", ")}`,
      ].join("\n"),
    )
    .join("\n\n");
}
