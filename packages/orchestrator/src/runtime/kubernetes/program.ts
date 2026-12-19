import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { SECRETS_ANNOTATION } from "./names.js";
import {
  renderServices,
  renderWorkloads,
  secretsOfWorkload,
  type KubeObject,
  type KubePodInput,
  type Part,
  type RenderValues,
} from "./render.js";

/**
 * THE KUBERNETES RUNTIME's PROGRAM: the objects `render.ts` makes of a pod, declared one by one with
 * the Kubernetes provider, one stage per pod (`<host>-<pod>`, `stage.ts`), on the cluster the input's
 * kubeconfig names. The logical name of every object is its own name in the cluster, so a preview
 * reads `create statefulset net`, `delete persistentvolumeclaim hello-repo-data`.
 *
 *   - the Services come first: a resolver, or a file, that names a fixed address of the model names
 *     the Service's cluster IP, known once the Service exists;
 *   - every Secret's data is a secret of the state; no value is ever in the input file; a workload's Pod
 *     template names the version of each Secret it reads (`SECRETS_ANNOTATION`), so a changed Secret
 *     replaces the Pod;
 *   - the claims (and the namespace that holds them) are kept when the stage is removed unless the pod
 *     says otherwise (`keepVolumes`), the way `teardown.preserveVolumes` keeps Docker volumes; `only:
 *     "volumes"` declares the namespace and the claims alone, for a teardown's last apply;
 *   - a workload waits for the Secrets, claims and Services it names, so a removal takes it away first.
 */
export interface KubeCluster {
  /** A kubeconfig file (the standard `KUBECONFIG`): its path, never its contents. */
  kubeconfig: string;
  /** Its context; absent: the file's current context. */
  context?: string | undefined;
  /**
   * The cluster is known to be gone: a removal drops what the stage holds from the state instead of
   * failing to reach it. Never set on a provision or a routine removal, where a cluster that does not
   * answer (an expired token, a VPN down) must fail the run, not empty the state.
   */
  gone?: true | undefined;
}

export interface KubePodStageInput extends Omit<KubePodInput, "secrets"> {
  cluster: KubeCluster;
  keepVolumes: boolean;
  only?: "volumes" | undefined;
}

/**
 * The provider of the stage's cluster. A cluster that does not answer fails the run; only one the
 * caller says is gone (`gone`) lets a removal drop what the stage holds.
 */
export function clusterProvider(
  cluster: KubeCluster,
  name = "cluster",
  opts: { upsert?: true } = {},
): k8s.Provider {
  return new k8s.Provider(name, {
    kubeconfig: cluster.kubeconfig,
    ...(cluster.context ? { context: cluster.context } : {}),
    ...(cluster.gone ? { deleteUnreachable: true } : {}),
    ...(opts.upsert ? { upsertExistingObjects: true } : {}),
  });
}

/** One object as a resource of its kind, its logical name its own. */
export function declareObject(
  obj: KubeObject,
  opts: pulumi.CustomResourceOptions,
): pulumi.CustomResource {
  const { apiVersion, kind, metadata, ...rest } = obj;
  const name = metadata.name;
  const args = { metadata, ...rest } as Record<string, unknown>;
  switch (`${apiVersion}/${kind}`) {
    case "v1/Namespace":
      return new k8s.core.v1.Namespace(name, args, opts);
    case "v1/ConfigMap":
      return new k8s.core.v1.ConfigMap(name, args, opts);
    case "v1/Service":
      return new k8s.core.v1.Service(name, args, opts);
    case "v1/ServiceAccount":
      return new k8s.core.v1.ServiceAccount(name, args, opts);
    case "v1/PersistentVolumeClaim":
      return new k8s.core.v1.PersistentVolumeClaim(name, args, opts);
    case "v1/Secret": {
      // A pod's Secret holds the pod's secrets, so its data is secret in the state. The stage exports names only.
      const data = pulumi.secret(args.stringData as Record<string, string>);
      return new k8s.core.v1.Secret(
        name,
        { ...args, stringData: data } as k8s.core.v1.SecretArgs,
        opts,
      );
    }
    case "apiextensions.k8s.io/v1/CustomResourceDefinition":
      return new k8s.apiextensions.v1.CustomResourceDefinition(
        name,
        args as unknown as k8s.apiextensions.v1.CustomResourceDefinitionArgs,
        opts,
      );
    case "apps/v1/StatefulSet":
      return new k8s.apps.v1.StatefulSet(
        name,
        args as unknown as k8s.apps.v1.StatefulSetArgs,
        opts,
      );
    case "apps/v1/Deployment":
      return new k8s.apps.v1.Deployment(
        name,
        args as unknown as k8s.apps.v1.DeploymentArgs,
        opts,
      );
    case "networking.k8s.io/v1/NetworkPolicy":
      return new k8s.networking.v1.NetworkPolicy(name, args, opts);
    case "rbac.authorization.k8s.io/v1/ClusterRole":
      return new k8s.rbac.v1.ClusterRole(name, args, opts);
    case "rbac.authorization.k8s.io/v1/ClusterRoleBinding":
      return new k8s.rbac.v1.ClusterRoleBinding(
        name,
        args as unknown as k8s.rbac.v1.ClusterRoleBindingArgs,
        opts,
      );
    default:
      return new k8s.apiextensions.CustomResource(
        name,
        { apiVersion, kind, ...args } as k8s.apiextensions.CustomResourceArgs,
        opts,
      );
  }
}

/** The pod's resources. Returns the names of what it declared, by kind. */
export function declareKubePod(
  input: KubePodStageInput,
  secrets: Readonly<Record<string, string>>,
): { namespace: string; objects: string[] } {
  const provider = clusterProvider(input.cluster);
  const render: KubePodInput = { ...input, secrets };
  const services = renderServices(render);
  const placeholder = { join: (parts: Part[]) => parts.join("") };
  const all = renderWorkloads(render, placeholder);
  const ns = all.find((o) => o.kind === "Namespace")!;
  const namespace = declareObject(ns, {
    provider,
    retainOnDelete: input.keepVolumes,
  });
  const after = (
    deps: pulumi.Resource[] = [],
  ): pulumi.CustomResourceOptions => ({
    provider,
    dependsOn: [namespace, ...deps],
  });
  const claims = all
    .filter((o) => o.kind === "PersistentVolumeClaim")
    .map((o) =>
      declareObject(o, { ...after(), retainOnDelete: input.keepVolumes }),
    );
  const declared = [
    ns,
    ...all.filter((o) => o.kind === "PersistentVolumeClaim"),
  ];
  if (input.only === "volumes")
    return {
      namespace: ns.metadata.name,
      objects: declared.map((o) => `${o.kind}/${o.metadata.name}`),
    };

  const byOwner = new Map<string, k8s.core.v1.Service>();
  for (const s of services)
    byOwner.set(
      s.metadata.name,
      declareObject(s, after()) as k8s.core.v1.Service,
    );
  const values: RenderValues<pulumi.Output<string>> = {
    join: (parts) => {
      if (parts.every((p) => typeof p === "string")) return parts.join("");
      return pulumi
        .all(
          parts.map((p) => {
            if (typeof p === "string") return pulumi.output(p);
            const svc = byOwner.get(p.serviceIp);
            if (!svc)
              throw new Error(`no Service holds ${p.serviceIp}'s address`);
            return svc.spec.clusterIP;
          }),
        )
        .apply((xs) => xs.join(""));
    },
  };
  // Rendered again with the Services' addresses: the same objects, the values filled in.
  const objects = renderWorkloads(render, values).filter(
    (o) => o.kind !== "Namespace" && o.kind !== "PersistentVolumeClaim",
  );
  const made: pulumi.Resource[] = [...claims, ...byOwner.values()];
  for (const o of objects.filter((x) => x.kind === "NetworkPolicy"))
    declareObject(o, after());
  const secretsMade = new Map<string, k8s.core.v1.Secret>();
  for (const o of objects.filter((x) => x.kind === "Secret"))
    secretsMade.set(
      o.metadata.name,
      declareObject(o, after()) as k8s.core.v1.Secret,
    );
  made.push(...secretsMade.values());
  const workloads = objects
    .filter((o) => o.kind === "StatefulSet")
    .map((o) => declareObject(followSecrets(o, secretsMade), after(made)));
  const middleware = objects
    .filter((o) => o.kind === "Middleware" || o.kind === "ReferenceGrant")
    .map((o) => declareObject(o, after()));
  for (const o of objects.filter((x) => x.kind === "HTTPRoute"))
    declareObject(o, after([...byOwner.values(), ...middleware, ...workloads]));
  return {
    namespace: ns.metadata.name,
    objects: [...declared, ...services, ...objects].map(
      (o) => `${o.kind}/${o.metadata.name}`,
    ),
  };
}

/**
 * A workload whose Pod template names the version of each Secret it reads: a Secret the apply changes
 * gets a new version, the template changes with it, and the StatefulSet replaces its Pod. A file
 * mounted from a Secret by `subPath`, and an env read at start, would otherwise keep the old value.
 */
function followSecrets(
  o: KubeObject,
  made: ReadonlyMap<string, k8s.core.v1.Secret>,
): KubeObject {
  const names = secretsOfWorkload(o);
  if (names.length === 0) return o;
  const versions = pulumi
    .all(
      names.map((n) => {
        const secret = made.get(n);
        if (!secret) throw new Error(`no Secret ${n} for ${o.metadata.name}`);
        return secret.metadata.resourceVersion;
      }),
    )
    .apply((vs) => names.map((n, i) => `${n}=${vs[i]}`).join(","));
  const spec = o.spec as { template: { metadata?: KubeObject["metadata"] } };
  return {
    ...o,
    spec: {
      ...spec,
      template: {
        ...spec.template,
        metadata: {
          ...spec.template.metadata,
          annotations: {
            ...spec.template.metadata?.annotations,
            [SECRETS_ANNOTATION]: versions as unknown as string,
          },
        },
      },
    },
  };
}
