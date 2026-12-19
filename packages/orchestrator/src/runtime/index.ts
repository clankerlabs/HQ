import type { HostSpec } from "../schema/host.js";
import {
  KUBERNETES_PROVIDER_PACKAGES,
  RUNTIME_PROVIDER_PACKAGES,
} from "../infra/workdir.js";
import { podGatewayOrigin } from "../container/front-network.js";
import { GATEWAY_DATA_VOLUME } from "../schema/gateway-config.js";
import { declaresComposeRuntime } from "./compose/names.js";
import { gatewayOrigin } from "./kubernetes/gateway.js";
import { CLUSTER_PINS } from "./kubernetes/pins.js";
import { gatewayClaim, type GatewayClaim } from "./kubernetes/snapshot.js";

/**
 * Where the gateway's data lives, in the runtime's own words: a Docker volume (copied by running a
 * container against it), or a claim of the cluster (copied by a volume snapshot of it, or by a tarball
 * through exec in its Pod: `kubernetes/snapshot.ts`).
 */
export type GatewayData =
  | { kind: "volume"; volume: string }
  | ({ kind: "claim" } & GatewayClaim);

/**
 * THE RUNTIME SEAM: how a host runs its pods (`runtime` in the host spec). No
 * file outside `src/runtime/` compares `runtime` with a value
 * (`tests/no-vendor-branches.test.ts`); the engine asks this module.
 *
 * `compose`: each pod is a Compose project on the host's Docker Engine, its
 * containers, networks and volumes the resources of the pod's stage
 * (`runtime/compose/`). `kubernetes`: each pod is a namespace of a cluster, its
 * objects the resources of the pod's stage (`runtime/kubernetes/`), the host's
 * front door a stage of its own; the verbs reach a cluster's API over
 * `transport.provider: kube`, which this release does not build, so they refuse
 * the runtime here before they touch anything. The machine seam asks first
 * (`providers/machine/index.ts`). `in-place` (the place the engine runs in is
 * the developer environment) is a value too, and no profile's host
 * (`profiles.ts`): the schema refuses a spec that says it, before any verb
 * could reach its line here. It is not a stack either: the sandbox is the
 * machine, so its runtime is ONE script (`hq sandbox setup`,
 * `runtime/in-place/`) that the platform runs as its setup script.
 */
export type Runtime = RuntimeFacts & RuntimeAvailability;

/**
 * Whether this release runs pods with the runtime from the verbs, and when it does not, why: the
 * reason a person reads when a verb refuses it. The two are one fact, so a runtime that is not built
 * cannot be missing its reason, and one that is built cannot carry one.
 */
type RuntimeAvailability =
  | { readonly built: true; readonly notBuilt?: undefined }
  | { readonly built: false; readonly notBuilt: string };

interface RuntimeFacts {
  readonly id: HostSpec["runtime"];
  /** The provider packages its stages initialise (their plugins are what the binary fetches). */
  providerPackages(spec: HostSpec): readonly string[];
  /** The files its stages download, each with why: what `egress hosts` lists for it. */
  readonly downloads: readonly { url: string; why: string }[];
  /** The origin a pod reaches the host's gateway at (a host with a gateway that runs on it). */
  gatewayOrigin(spec: HostSpec): string;
  /** Where the host's gateway keeps its data, and how to reach it to copy it. */
  gatewayData(spec: HostSpec): GatewayData;
}

const RUNTIMES: Record<HostSpec["runtime"], Runtime> = {
  compose: {
    id: "compose",
    built: true,
    providerPackages: (spec) =>
      declaresComposeRuntime(spec) ? RUNTIME_PROVIDER_PACKAGES : [],
    downloads: [],
    gatewayOrigin: (spec) => podGatewayOrigin(spec),
    gatewayData: () => ({ kind: "volume", volume: GATEWAY_DATA_VOLUME }),
  },
  kubernetes: {
    id: "kubernetes",
    built: false,
    notBuilt:
      "pods on a cluster (`runtime: kubernetes`) are not built in this release: a pod's objects are declared as its stage and the `kube` transport (exec, logs, attach and waits over the cluster's API) is built, but no verb provisions a pod on a cluster yet; use `runtime: compose` on a machine with Docker",
    providerPackages: () => KUBERNETES_PROVIDER_PACKAGES,
    downloads: CLUSTER_PINS.map((p) => ({ url: p.url, why: p.why })),
    gatewayOrigin,
    gatewayData: (spec) => ({ kind: "claim", ...gatewayClaim(spec) }),
  },
  "in-place": {
    id: "in-place",
    built: false,
    notBuilt:
      "a developer environment in the sandbox itself (`runtime: in-place`) is not built as a host the engine provisions: where there is no container runtime, `hq sandbox setup` renders the setup script of the sandbox (the platform runs it); to provision pods with a verb, use `runtime: compose` on a machine with Docker",
    providerPackages: () => [],
    downloads: [],
    gatewayOrigin: unbuilt,
    gatewayData: unbuilt,
  },
};

/** What a runtime that is not built answers to everything it is asked: the reason. */
function unbuilt(spec: HostSpec): never {
  assertRuntimeBuilt(spec);
  throw new Error(`host ${spec.id}: this runtime has no such seam`);
}

export function runtimeOf(spec: Pick<HostSpec, "runtime">): Runtime {
  return RUNTIMES[spec.runtime];
}

/** Refuses, with the reason, a host whose runtime this release does not build. */
export function assertRuntimeBuilt(
  spec: Pick<HostSpec, "id" | "runtime">,
): void {
  const r = runtimeOf(spec);
  if (!r.built) throw new Error(`host ${spec.id}: ${r.notBuilt}`);
}
