import { podNamespace } from "./names.js";

/**
 * A pod's state on a cluster, read from the API (not declared): the two list reads a status takes and
 * what they say, one workload per Pod of the model, each container with its readiness, its restarts
 * and why it waits. The reads are plain API paths so any client of the cluster's API answers them
 * (the `kube` transport, `kubectl get --raw`); nothing here talks to a cluster.
 */
interface KubeContainerStatus {
  name: string;
  /** A native sidecar or a one-shot init container, or a container of the Pod. */
  init: boolean;
  ready: boolean;
  restarts: number;
  /** Why it is not running (`ImagePullBackOff`, `CrashLoopBackOff`, …), when it waits. */
  waiting?: string | undefined;
}

interface KubeWorkloadStatus {
  /** The StatefulSet: the container that owns the Pod's namespace. */
  name: string;
  ready: boolean;
  containers: KubeContainerStatus[];
}

export interface KubePodStatus {
  namespace: string;
  /** Every workload has its one replica ready. */
  ready: boolean;
  workloads: KubeWorkloadStatus[];
}

/** The API paths a status reads, in the pod's namespace. */
export function statusPaths(
  host: string,
  project: string,
): { statefulSets: string; pods: string } {
  const ns = podNamespace(host, project);
  return {
    statefulSets: `/apis/apps/v1/namespaces/${ns}/statefulsets`,
    pods: `/api/v1/namespaces/${ns}/pods`,
  };
}

interface ListOf<T> {
  items?: T[];
}
interface StatefulSetJson {
  metadata?: { name?: string };
  spec?: { replicas?: number };
  status?: { readyReplicas?: number };
}
interface ContainerStatusJson {
  name?: string;
  ready?: boolean;
  restartCount?: number;
  state?: { waiting?: { reason?: string } };
}
interface PodJson {
  metadata?: { labels?: Record<string, string> };
  status?: {
    initContainerStatuses?: ContainerStatusJson[];
    containerStatuses?: ContainerStatusJson[];
  };
}

function containers(
  list: ContainerStatusJson[] | undefined,
  init: boolean,
): KubeContainerStatus[] {
  return (list ?? []).map((c) => ({
    name: c.name ?? "",
    init,
    ready: c.ready === true,
    restarts: c.restartCount ?? 0,
    ...(c.state?.waiting?.reason ? { waiting: c.state.waiting.reason } : {}),
  }));
}

/** What the two lists say about the pod. */
export function podStatus(
  host: string,
  project: string,
  statefulSets: ListOf<StatefulSetJson>,
  pods: ListOf<PodJson>,
): KubePodStatus {
  const workloads = (statefulSets.items ?? [])
    .map((s): KubeWorkloadStatus => {
      const name = s.metadata?.name ?? "";
      const pod = (pods.items ?? []).find(
        (p) => p.metadata?.labels?.["app.kubernetes.io/name"] === name,
      );
      return {
        name,
        ready: (s.status?.readyReplicas ?? 0) >= (s.spec?.replicas ?? 1),
        containers: [
          ...containers(pod?.status?.initContainerStatuses, true),
          ...containers(pod?.status?.containerStatuses, false),
        ],
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    namespace: podNamespace(host, project),
    ready: workloads.length > 0 && workloads.every((w) => w.ready),
    workloads,
  };
}

/** One line a person reads per workload: `net ready`, `lab waiting (hello: ImagePullBackOff)`. */
export function describeStatus(s: KubePodStatus): string[] {
  return s.workloads.map((w) => {
    if (w.ready) return `${w.name} ready`;
    const why = w.containers
      .filter((c) => !c.ready)
      .map((c) => `${c.name}: ${c.waiting ?? "not ready"}`);
    return `${w.name} waiting${why.length ? ` (${why.join(", ")})` : ""}`;
  });
}
