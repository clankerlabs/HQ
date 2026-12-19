import * as fs from "node:fs";
import * as path from "node:path";
import type { Automation, StackHandle } from "../../host/engine.js";
import type { Step } from "../../host/dns-gate.js";
import { engineRoot } from "../../host/files.js";
import { gatewaySecretFiles, type GatewayEnv } from "../../host/gateway.js";
import { TRAEFIK_IMAGE_PINNED } from "../../host/layout.js";
import { stateFor } from "../../infra/state.js";
import { kubeTargetOf } from "../../transport/kubeconfig.js";
import { engineModule } from "../../infra/workdir.js";
import { buildGatewayModel } from "../../pod/gateway.js";
import type { PodModel } from "../../pod/model.js";
import type { FetchLike } from "../../providers/ingress/cloudflare-tunnel.js";
import type { HostSpec } from "../../schema/host.js";
import { describeStep, removalSteps } from "../compose/stage.js";
import { gatewayAuth } from "./gateway.js";
import type { KubeExposure, KubeHostFacts } from "./host.js";
import { podNamespace, systemNamespace } from "./names.js";
import { CLUSTER_PINS, fetchPinned } from "./pins.js";
import type { KubeCluster, KubePodStageInput } from "./program.js";
import type { KubePodInput } from "./render.js";
import { applyStack, removeStack } from "../stage-run.js";

/**
 * THE KUBERNETES RUNTIME's STAGES, opened through the engine's one `Automation` seam, as the compose
 * runtime's are (`runtime/compose/stage.ts`): the same binary, state home and work folders, so a pod's
 * stage has the diff, the lock and the removal every other stage has.
 *
 *   - a pod is the stage `<host>-<pod>`: its namespace, policies, claims, Secrets, workloads,
 *     Services and routes. `applyKubePod` applies it; `removeKubePod` applies the namespace and the
 *     claims alone, then, when they go too, removes the stage. Kept, they stay the stage's: the next
 *     provision updates them, and `purge` deletes them;
 *   - the host's own stage is `<host>-front-door`: its namespace, the resource definitions, Traefik,
 *     the GatewayClass and the Gateway, and the host's gateway (a workload, its claim, Service and
 *     routes) when the spec has one that runs here.
 *
 * The cluster is the one a kubeconfig names (the standard `KUBECONFIG`, `kubeconfigOf`, transport/kubeconfig.ts): its path is
 * in the input, its contents never are. Exec, logs and waits for readiness are not declarations and
 * are not here: the provider waits for each workload's rollout as it applies it.
 */
export interface KubeStageDeps {
  automation: Automation;
  env: NodeJS.ProcessEnv;
  fetch: FetchLike;
  log: (line: string) => void;
}

const PROVIDERS = ["kubernetes"];

/** The pod's stage: `<host>-<pod>`, the namespace's name too. */
const kubePodStageName = podNamespace;

/** The host's front door's stage: `<host>-front-door`. */
const frontDoorStageName = (host: string): string => `${host}-front-door`;

/** The cluster a host on `runtime: kubernetes` names: its kubeconfig and context, checked. */
export function kubeClusterOf(
  spec: HostSpec,
  env: NodeJS.ProcessEnv,
): KubeCluster {
  const t = kubeTargetOf(spec, env);
  return {
    kubeconfig: t.kubeconfig,
    ...(t.context ? { context: t.context } : {}),
  };
}

async function openStage(
  spec: HostSpec,
  deps: KubeStageDeps,
  stage: string,
  exportName: "orchestratorKubePod" | "orchestratorKubeFrontDoor",
  input: unknown,
  secrets: Record<string, string> = {},
): Promise<StackHandle> {
  const base = stateFor(spec, deps.env);
  await base.prepare?.({ fetch: deps.fetch });
  return deps.automation.open({
    stackName: `${base.app}/${stage}`,
    envVars: base.env(),
    entry: {
      app: base.app,
      stage,
      home: base.home,
      module: engineModule("../runtime/kubernetes/entry.ts"),
      exportName,
      sharedWorkdir: true,
      providerKeys: PROVIDERS,
      input,
      secrets,
    },
  });
}

const isClaim = (r: { type: string }) =>
  r.type === "kubernetes:core/v1:PersistentVolumeClaim" ||
  r.type === "kubernetes:core/v1:Namespace";

const isDefinition = (r: { type: string }) =>
  r.type === "kubernetes:apiextensions.k8s.io/v1:CustomResourceDefinition";

async function applyStage(
  stack: StackHandle,
  stage: string,
  deps: KubeStageDeps,
): Promise<{ steps: Step[]; ms: number }> {
  const started = Date.now();
  const steps = await applyStack(stack, (found) =>
    deps.log(
      `stage ${stage}: ${found.length} change(s)${found.length ? `: ${found.map(describeStep).join(", ")}` : ""}`,
    ),
  );
  const ms = Date.now() - started;
  deps.log(
    `stage ${stage}: ${steps.length ? "applied" : "unchanged, checked"} in ${(ms / 1000).toFixed(1)} s`,
  );
  return { steps, ms };
}

export interface ApplyKubePodRequest {
  model: PodModel;
  cluster: KubeCluster;
  keepVolumes: boolean;
  /** Secret values by name, and each file's contents as `file:<path>`. */
  secrets: Record<string, string>;
  runtimeClass?: string | undefined;
  volumeSize?: string | undefined;
  clusterRanges?: readonly string[] | undefined;
}

/**
 * What gates a pod's routes: the host's gateway, by the Service it is in the host's namespace. A host
 * with no gateway (or one on another host, which the schema refuses here) gates none, as on a machine.
 */
function gatedBy(
  spec: HostSpec,
): { auth: NonNullable<KubePodInput["auth"]> } | object {
  return spec.gateway && !spec.gateway.remote
    ? { auth: gatewayAuth(spec) }
    : {};
}

/** `container provision` on a cluster: the pod's stage applied; returns its steps and how long it took. */
export async function applyKubePod(
  spec: HostSpec,
  deps: KubeStageDeps,
  r: ApplyKubePodRequest,
): Promise<{ steps: Step[]; ms: number }> {
  const stage = kubePodStageName(spec.id, r.model.name);
  const input: KubePodStageInput = {
    host: spec.id,
    model: r.model,
    cluster: r.cluster,
    keepVolumes: r.keepVolumes,
    gateway: { namespace: systemNamespace(spec.id) },
    ...gatedBy(spec),
    ...(r.runtimeClass ? { runtimeClass: r.runtimeClass } : {}),
    ...(r.volumeSize ? { volumeSize: r.volumeSize } : {}),
    ...(r.clusterRanges?.length ? { clusterRanges: r.clusterRanges } : {}),
  };
  const stack = await openStage(
    spec,
    deps,
    stage,
    "orchestratorKubePod",
    input,
    r.secrets,
  );
  return applyStage(stack, stage, deps);
}

/**
 * `container teardown` / `purge` on a cluster. One apply declares the namespace and the claims alone,
 * so the workloads, Secrets, Services, policies and routes go in that apply. Kept (a teardown with
 * `preserveVolumes`), the stage stops there and still holds the namespace and the claims: the next
 * provision updates them instead of creating what the cluster already has, and a `purge` finds them.
 * Let go (`removeVolumes`), the stage is then removed, the claims and their namespace with it. A dry
 * run lists what would go.
 */
export async function removeKubePod(
  spec: HostSpec,
  deps: KubeStageDeps,
  project: string,
  cluster: KubeCluster,
  opts: { removeVolumes: boolean; dryRun?: boolean },
): Promise<Step[]> {
  const stage = kubePodStageName(spec.id, project);
  const { steps, ended, ms } = await removeStack({
    stack: await openStage(spec, deps, stage, "orchestratorKubePod", {}),
    steps: (held) =>
      removalSteps(held, (r) => isClaim(r) && !opts.removeVolumes),
    dryRun: opts.dryRun === true,
    // Nothing to remove: an empty stage, or one that holds only the kept namespace and claims.
    nothing: (found) => found.every((s) => s[0] === "keep"),
    narrow: async (held) => {
      const claims = held
        .filter((r) => r.type === "kubernetes:core/v1:PersistentVolumeClaim")
        .map((r) => r.urn.slice(r.urn.lastIndexOf("::") + 2));
      const only: KubePodStageInput = {
        host: spec.id,
        cluster,
        model: {
          kind: "container",
          name: project,
          user: "",
          containers: [],
          networks: [],
          volumes: claims,
          routes: [],
        },
        gateway: { namespace: systemNamespace(spec.id) },
        keepVolumes: !opts.removeVolumes,
        only: "volumes",
      };
      const stack = await openStage(
        spec,
        deps,
        stage,
        "orchestratorKubePod",
        only,
      );
      await stack.up();
      return stack;
    },
    destroy: opts.removeVolumes,
  });
  if (ended === "removed" || ended === "kept")
    deps.log(
      `stage ${stage}: ${ended === "removed" ? "removed, claims deleted" : "workloads removed, namespace and claims kept in the stage"} in ${(ms / 1000).toFixed(1)} s`,
    );
  return steps;
}

/**
 * How the host's front door is reached from outside the cluster, from the spec's `ingress.cluster`: a
 * `LoadBalancer`, and an HTTPS listener whose Secret cert-manager keeps when the spec names an issuer
 * (a Certificate for `*.<zone>` of each of the host's zones). Absent: a Service inside the cluster, plain HTTP.
 */
export function exposureOf(spec: HostSpec): KubeExposure | undefined {
  const c = spec.ingress.cluster;
  if (!c) return undefined;
  const cm = c.tls?.certManager;
  return {
    loadBalancer: c.loadBalancer,
    ...(c.tls
      ? {
          tls: {
            secretName: c.tls.secretName,
            ...(cm
              ? {
                  certificate: {
                    issuer: {
                      name: cm.issuer,
                      kind: cm.kind === "issuer" ? "Issuer" : "ClusterIssuer",
                    },
                    dnsNames: spec.dns.zones.map((z) => `*.${z}`),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

/** The front door's facts: the file the engine ships and the pinned definitions, each checked on the runner. */
export async function kubeHostFacts(
  spec: HostSpec,
  cluster: KubeCluster,
  fetchText: Parameters<typeof fetchPinned>[1],
  opts: {
    hostPort?: number | undefined;
    root?: string;
    /** The gateway's resolved values (`gatewayEnv`), when the spec has a gateway that runs here. */
    gateway?: { values: GatewayEnv; volumeSize?: string | undefined };
  } = {},
): Promise<KubeHostFacts> {
  const frontDoor = fs.readFileSync(
    path.join(
      opts.root ?? engineRoot(),
      "packages",
      "orchestrator",
      "host",
      "k8s",
      "front-door.yaml",
    ),
    "utf8",
  );
  const crds: string[] = [];
  for (const pin of CLUSTER_PINS) crds.push(await fetchPinned(pin, fetchText));
  const exposure = exposureOf(spec);
  return {
    id: spec.id,
    cluster,
    frontDoor,
    traefikImage: TRAEFIK_IMAGE_PINNED,
    ...(opts.hostPort !== undefined ? { hostPort: opts.hostPort } : {}),
    ...(exposure ? { exposure } : {}),
    crds,
    ...(opts.gateway
      ? {
          gateway: {
            model: buildGatewayModel(spec, opts.gateway.values),
            ...(opts.gateway.volumeSize
              ? { volumeSize: opts.gateway.volumeSize }
              : {}),
          },
        }
      : {}),
  };
}

/** The gateway's credentials as the stage is given them: each file's contents by its name. */
export function kubeGatewayCredentials(
  spec: HostSpec,
  values: GatewayEnv,
): Record<string, string> {
  return Object.fromEntries(
    gatewaySecretFiles(values, false, spec.gateway?.identity !== undefined).map(
      (f) => [f.name, f.content],
    ),
  );
}

/**
 * What `host up` would do to the cluster, by name and nothing applied: every object the host's stage
 * holds that is not on the cluster yet (`create kubernetes:apps/v1:Deployment traefik`), changes and removals
 * the same way. The provider reads the cluster for the difference, so a cluster that does not answer fails the call.
 */
export async function planFrontDoor(
  spec: HostSpec,
  deps: KubeStageDeps,
  facts: KubeHostFacts,
  credentials: Record<string, string> = {},
): Promise<Step[]> {
  const stack = await openStage(
    spec,
    deps,
    frontDoorStageName(spec.id),
    "orchestratorKubeFrontDoor",
    facts,
    credentials,
  );
  return (await stack.preview()).steps;
}

/** `host up` on a cluster: the host's stage applied (the front door, and the gateway when the facts hold one). */
export async function applyFrontDoor(
  spec: HostSpec,
  deps: KubeStageDeps,
  facts: KubeHostFacts,
  credentials: Record<string, string> = {},
): Promise<{ steps: Step[]; ms: number }> {
  const stage = frontDoorStageName(spec.id);
  const stack = await openStage(
    spec,
    deps,
    stage,
    "orchestratorKubeFrontDoor",
    facts,
    credentials,
  );
  return applyStage(stack, stage, deps);
}

/**
 * `host down` on a cluster: the host's stage removed, its namespace with it. The resource
 * definitions stay on the cluster (they are the cluster's: `host.ts`), and so do the gateway's claim (all
 * of its data) and the namespace that holds it, as the volume stays on a machine.
 */
export async function removeFrontDoor(
  spec: HostSpec,
  deps: KubeStageDeps,
  cluster: KubeCluster,
  opts: { dryRun?: boolean } = {},
): Promise<Step[]> {
  const { steps } = await removeStack({
    stack: await openStage(
      spec,
      deps,
      frontDoorStageName(spec.id),
      "orchestratorKubeFrontDoor",
      {
        id: spec.id,
        cluster,
        frontDoor: "",
        traefikImage: "",
        crds: [],
      } satisfies KubeHostFacts,
    ),
    // A stage that holds the gateway's claim keeps it, and the namespace around it, as it was declared.
    steps: (held) => {
      const keeps = held.some(
        (r) => r.type === "kubernetes:core/v1:PersistentVolumeClaim",
      );
      return removalSteps(
        held,
        (r) => isDefinition(r) || (keeps && isClaim(r)),
      );
    },
    dryRun: opts.dryRun === true,
    nothing: (found) => found.length === 0,
    destroy: true,
  });
  return steps;
}
