/**
 * The names the kubernetes runtime gives what it declares, apart from the resources themselves so a
 * test, a status read or a preview can find them without loading a provider. Every object carries the
 * recommended labels (`app.kubernetes.io/*`); a pod is one namespace, named as its stage is.
 */

/** Who manages every object of a pod and of the host's own namespace. */
export const MANAGED_BY = "hq";

/** The DNS label rule every namespace and object name of the runtime is held to. */
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** A name as a cluster takes it: a DNS label, refused with the reason when it is not one. */
export function dnsLabel(name: string, what: string): string {
  if (!DNS_LABEL.test(name))
    throw new Error(
      `${what} \`${name}\` is not a name a cluster takes: lowercase letters, digits and \`-\`, at most 63, starting and ending with a letter or digit`,
    );
  return name;
}

/** The namespace of one pod: `<host>-<pod>`, the name of the pod's stage. */
export function podNamespace(host: string, project: string): string {
  return dnsLabel(`${host}-${project}`, "the pod's namespace");
}

/** The host's own namespace: its front door (Traefik and the Gateway). */
export function systemNamespace(host: string): string {
  return dnsLabel(`${host}-system`, "the host's namespace");
}

/**
 * The annotation of a workload's Pod template that names the version of each Secret its Pod reads
 * (`<name>=<resourceVersion>`): a Secret that changes changes the template, so the Pod is replaced and
 * reads the new values, as a Compose container is recreated when its env changes. A version says
 * nothing of what the Secret holds.
 */
export const SECRETS_ANNOTATION = `${MANAGED_BY}/secret-versions`;

/** The Gateway every pod's routes attach to, in the host's namespace. */
export const GATEWAY_NAME = "hq";

/** The forward-auth middleware a gated route names, in the pod's namespace. */
export const AUTH_MIDDLEWARE = "pod-auth";

/** The labels every object of a pod carries. */
export function podLabels(
  host: string,
  project: string,
): Record<string, string> {
  return {
    "app.kubernetes.io/managed-by": MANAGED_BY,
    "app.kubernetes.io/part-of": host,
    "app.kubernetes.io/instance": project,
  };
}

/** What selects one workload's Pod: the pod and the container that owns its network namespace. */
export function workloadSelector(
  project: string,
  owner: string,
): Record<string, string> {
  return {
    "app.kubernetes.io/instance": project,
    "app.kubernetes.io/name": owner,
  };
}

/** The Secret of a container's env files, read whole (`envFrom`). */
export const envSecretName = (container: string): string => `${container}-env`;
/** The Secret of a container's secrets by reference, one key per name (`valueFrom`). */
export const refSecretName = (container: string): string => `${container}-refs`;
/** The Secret of the read-only files the engine gives a container. */
export const filesSecretName = (container: string): string =>
  `${container}-files`;

/**
 * The host's gateway (the coordination server, `pod/gateway.ts`) in the host's namespace: one workload,
 * its Service and the objects around them all carry this name, and a pod reaches it by the Service's.
 */
export const GATEWAY_WORKLOAD = "gateway";
/** The claim that holds ALL of the gateway's state (`/data`). */
export const GATEWAY_CLAIM = "gateway-data";
/** The ConfigMap of the gateway's plain values, read whole (`envFrom`). */
export const GATEWAY_VALUES = "gateway-env";
/** The Secret of the gateway's credentials, one key per file. */
export const GATEWAY_CREDENTIALS = "gateway-secrets";
