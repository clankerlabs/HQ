import type * as pulumi from "@pulumi/pulumi";
import * as yaml from "yaml";
import { renderGateway, type KubeGatewayFacts } from "./gateway.js";
import { MANAGED_BY, systemNamespace } from "./names.js";
import { clusterProvider, declareObject, type KubeCluster } from "./program.js";
import type { KubeObject } from "./render.js";

/**
 * THE HOST's OWN OBJECTS on a cluster, declared in the host's stack: its namespace (`<host>-system`),
 * the Gateway API's and Traefik's resource definitions (each a pinned release file, `pins.ts`), and the
 * front door of `packages/orchestrator/host/k8s/front-door.yaml` (Traefik as the Gateway API
 * controller, its GatewayClass and the one Gateway every pod's routes attach to), and the host's
 * gateway when the spec has one (`gateway.ts`: its values, credentials, claim, workload, Service and
 * routes). A pod's own namespace, policies and workloads are the pod's stage (`program.ts`).
 *
 * The resource definitions belong to the CLUSTER, not to the host: another host, or the cluster
 * itself (GKE ships the Gateway API), may hold them already. So they are a precondition the stage
 * meets, never objects it owns: declared through a provider that adopts a definition already there
 * (the same pinned bytes apply cleanly; one another manager holds at other values refuses the apply
 * with the API's conflict), and kept on the cluster when the stage is removed, so `host down` never
 * takes away the routes and middlewares of every namespace with them.
 *
 * The gateway's claim holds ALL of its state, so the claim and the namespace that holds it stay on the
 * cluster when the stage is removed (`host down`), as `gateway_gateway-data` stays on a machine: the
 * next `host up` declares them through the provider that adopts an object already there (`adopt`,
 * `upsertExistingObjects`), as it does the resource definitions; removing them is a person's
 * `kubectl delete` of the claim. A live `host down` then `host up` on a cluster is not yet proved.
 */
export interface KubeHostFacts {
  /** The host's id. */
  id: string;
  cluster: KubeCluster;
  /** The front door's file, as the engine ships it. */
  frontDoor: string;
  /** Traefik's image, pinned by digest. */
  traefikImage: string;
  /** The node's port the machine publishes, Traefik's web port bound to it (a kind cluster's); absent: none. */
  hostPort?: number | undefined;
  /** The pinned resource definitions' texts, checked against their digests on the runner. */
  crds: string[];
  /** How the front door is reached from outside the cluster (`ingress.cluster`); absent: a Service inside it, plain HTTP. */
  exposure?: KubeExposure | undefined;
  /** The host's gateway, when its spec has one that runs here; absent: none is declared. Its credentials are the program's secrets. */
  gateway?: KubeGatewayFacts | undefined;
}

/**
 * How the front door is reached from outside the cluster, as the objects need it (`exposureOf`,
 * `ingress.cluster` of the host spec): a `LoadBalancer` Service, and a Gateway listener that terminates
 * TLS with one Secret, kept by cert-manager when `certificate` is there.
 */
export interface KubeExposure {
  loadBalancer: boolean;
  tls?:
    | {
        /** The `kubernetes.io/tls` Secret of the host's namespace the HTTPS listener serves. */
        secretName: string;
        /** cert-manager keeps that Secret: one Certificate for these names, by this issuer. */
        certificate?:
          | {
              issuer: { name: string; kind: "Issuer" | "ClusterIssuer" };
              dnsNames: string[];
            }
          | undefined;
      }
    | undefined;
}

/** The port Traefik's HTTPS entry point listens on in its container (the Service's 443 goes to it). */
export const HTTPS_CONTAINER_PORT = 8443;

/** The front door's objects for this host: the file with its three names filled in. */
export function frontDoorObjects(facts: KubeHostFacts): KubeObject[] {
  const namespace = systemNamespace(facts.id);
  const text = facts.frontDoor
    .replace(/HQ_NAMESPACE/g, namespace)
    .replace(/HQ_TRAEFIK_IMAGE/g, facts.traefikImage)
    .replace(/\bHQ_HOST\b/g, facts.id);
  const objects = yaml
    .parseAllDocuments(text)
    .map((d) => d.toJS() as KubeObject | null)
    .filter((o): o is KubeObject => o !== null);
  for (const o of objects) {
    o.metadata.labels = {
      ...o.metadata.labels,
      "app.kubernetes.io/managed-by": MANAGED_BY,
      "app.kubernetes.io/part-of": facts.id,
    };
    if (o.kind === "Deployment" && facts.hostPort !== undefined) {
      const spec = o.spec as {
        template: {
          spec: { containers: { ports: Record<string, unknown>[] }[] };
        };
      };
      const web = spec.template.spec.containers[0]!.ports.find(
        (p) => p.name === "web",
      )!;
      web.hostPort = facts.hostPort;
    }
  }
  const exposure = facts.exposure;
  if (!exposure) return objects;
  for (const o of objects) exposeFrontDoor(o, exposure);
  if (exposure.tls?.certificate)
    objects.push(
      certificateObject(facts.id, exposure.tls.secretName, exposure.tls),
    );
  return objects;
}

/** One of the front door's objects, changed to be reached from outside the cluster (`exposure`). */
function exposeFrontDoor(o: KubeObject, exposure: KubeExposure): void {
  const tls = exposure.tls;
  if (o.kind === "Service" && o.metadata.name === "traefik") {
    const spec = o.spec as { type: string; ports: Record<string, unknown>[] };
    if (exposure.loadBalancer) spec.type = "LoadBalancer";
    if (tls)
      spec.ports.push({
        name: "websecure",
        port: 443,
        targetPort: "websecure",
        protocol: "TCP",
      });
  }
  if (o.kind === "Deployment" && tls) {
    const container = (
      o.spec as {
        template: {
          spec: {
            containers: {
              args: string[];
              ports: Record<string, unknown>[];
            }[];
          };
        };
      }
    ).template.spec.containers[0]!;
    const web = container.args.indexOf("--entryPoints.web.address=:8000");
    // Every plain HTTP request is answered with a redirect to the Service's 443 (the port as it is outside, not
    // the container's), as the machine's own TLS ingress does: a load balancer's public address never serves a
    // pod's route or the gateway's sign-in in cleartext.
    container.args.splice(
      web + 1,
      0,
      `--entryPoints.websecure.address=:${HTTPS_CONTAINER_PORT}`,
      "--entryPoints.web.http.redirections.entryPoint.to=:443",
      "--entryPoints.web.http.redirections.entryPoint.scheme=https",
    );
    container.ports.push({
      name: "websecure",
      containerPort: HTTPS_CONTAINER_PORT,
      protocol: "TCP",
    });
  }
  if (o.kind === "Gateway" && tls) {
    const spec = o.spec as { listeners: Record<string, unknown>[] };
    spec.listeners.push({
      name: "websecure",
      protocol: "HTTPS",
      port: HTTPS_CONTAINER_PORT,
      tls: {
        mode: "Terminate",
        certificateRefs: [{ group: "", kind: "Secret", name: tls.secretName }],
      },
      allowedRoutes: structuredClone(
        (spec.listeners[0] as { allowedRoutes: unknown }).allowedRoutes,
      ),
    });
  }
}

/** The one Certificate cert-manager keeps the Gateway's Secret with: `*.<zone>` for each of the host's zones. */
function certificateObject(
  id: string,
  secretName: string,
  tls: NonNullable<KubeExposure["tls"]>,
): KubeObject {
  const certificate = tls.certificate!;
  return {
    apiVersion: "cert-manager.io/v1",
    kind: "Certificate",
    metadata: {
      name: secretName,
      namespace: systemNamespace(id),
      labels: {
        "app.kubernetes.io/name": "traefik",
        "app.kubernetes.io/component": "front-door",
        "app.kubernetes.io/managed-by": MANAGED_BY,
        "app.kubernetes.io/part-of": id,
      },
    },
    spec: {
      secretName,
      dnsNames: certificate.dnsNames,
      issuerRef: {
        group: "cert-manager.io",
        kind: certificate.issuer.kind,
        name: certificate.issuer.name,
      },
    },
  };
}

/** The host's namespace, as a pod's policies find it (`kubernetes.io/metadata.name`). */
export function hostNamespaceObject(id: string): KubeObject {
  return {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name: systemNamespace(id),
      labels: {
        "app.kubernetes.io/managed-by": MANAGED_BY,
        "app.kubernetes.io/part-of": id,
      },
    },
  };
}

/**
 * The admission policy the Gateway API's release file has carried beside its definitions since v1.5, and its
 * binding: they refuse an older or experimental set of definitions over this one. They are not declared: they
 * bind every tenant of the cluster, and whether to have them is its owner's choice.
 */
const isUpgradeGuard = (o: KubeObject): boolean =>
  o.apiVersion === "admissionregistration.k8s.io/v1" &&
  o.kind.startsWith("ValidatingAdmissionPolicy") &&
  o.metadata.name === "safe-upgrades.gateway.networking.k8s.io";

/** The resource definitions of the pinned files, each refused when it is anything else. */
export function definitionObjects(texts: readonly string[]): KubeObject[] {
  return texts.flatMap((text) =>
    yaml
      .parseAllDocuments(text)
      .map((d) => d.toJS() as KubeObject | null)
      .filter((o): o is KubeObject => o !== null)
      .filter((o) => !isUpgradeGuard(o))
      .map((o) => {
        if (
          o.apiVersion !== "apiextensions.k8s.io/v1" ||
          o.kind !== "CustomResourceDefinition"
        )
          throw new Error(
            `a pinned definitions file holds ${o.kind} ${o.metadata?.name ?? ""}, and the front door declares resource definitions alone`,
          );
        // The status is the API server's to write.
        const { status: _status, ...definition } = o;
        return definition as KubeObject;
      }),
  );
}

/**
 * The host's objects as resources of its stack. Returns their names. `credentials` are the gateway's
 * secret files by name (`gateway.ts`); every one is a secret of the state.
 */
export function declareKubeHost(
  facts: KubeHostFacts,
  credentials: Readonly<Record<string, string>> = {},
): string[] {
  const provider = clusterProvider(facts.cluster);
  // The cluster's definitions: adopted when present, never deleted (see above).
  const definitions = clusterProvider(facts.cluster, "definitions", {
    upsert: true,
  });
  // Kept on the cluster when the stack goes (the gateway's claim lives in it), so the next `host up`
  // meets them again: the provider that adopts what is already there declares them.
  const adopt = facts.gateway
    ? clusterProvider(facts.cluster, "adopt", { upsert: true })
    : provider;
  const ns = declareObject(hostNamespaceObject(facts.id), {
    provider: adopt,
    retainOnDelete: facts.gateway !== undefined,
  });
  const defs = definitionObjects(facts.crds);
  const crds = defs.map((o) =>
    declareObject(o, { provider: definitions, retainOnDelete: true }),
  );
  const objects = frontDoorObjects(facts);
  const made = new Map<string, unknown>();
  for (const o of objects) {
    const r = declareObject(o, { provider, dependsOn: [ns, ...crds] });
    made.set(`${o.kind}/${o.metadata.name}`, r);
  }
  const names = [
    ...defs.map((o) => `${o.kind}/${o.metadata.name}`),
    `Namespace/${systemNamespace(facts.id)}`,
    ...made.keys(),
  ];
  if (!facts.gateway) return names;
  const front = [ns, ...crds, ...made.values()] as pulumi.Resource[];
  const gateway = renderGateway({ ...facts.gateway, credentials });
  const byKind = (kind: string) => gateway.filter((o) => o.kind === kind);
  const after = (
    deps: pulumi.Resource[],
    extra: pulumi.CustomResourceOptions = {},
  ): pulumi.CustomResourceOptions => ({ provider, dependsOn: deps, ...extra });
  const config = byKind("ConfigMap").map((o) => declareObject(o, after([ns])));
  const secrets = byKind("Secret").map((o) => declareObject(o, after([ns])));
  const claim = byKind("PersistentVolumeClaim").map((o) =>
    declareObject(o, {
      ...after([ns], { retainOnDelete: true }),
      provider: adopt,
    }),
  );
  const services = byKind("Service").map((o) => declareObject(o, after([ns])));
  const policies = byKind("NetworkPolicy").map((o) =>
    declareObject(o, after([ns])),
  );
  const workloads = byKind("StatefulSet").map((o) =>
    declareObject(
      o,
      after([...config, ...secrets, ...claim, ...services, ...policies]),
    ),
  );
  for (const o of byKind("HTTPRoute"))
    declareObject(o, after([...front, ...services, ...workloads]));
  return [...names, ...gateway.map((o) => `${o.kind}/${o.metadata.name}`)];
}
