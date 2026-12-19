import { createHash } from "node:crypto";
import type { GatewayModel } from "../../pod/gateway.js";
import {
  GATEWAY_PORT,
  GATEWAY_SECRETS_PATH,
} from "../../schema/gateway-config.js";
import type { HostSpec } from "../../schema/host.js";
import { isLoopbackName, webOrigin } from "../../schema/origin.js";
import {
  GATEWAY_CLAIM,
  GATEWAY_CREDENTIALS,
  GATEWAY_VALUES,
  GATEWAY_NAME,
  GATEWAY_WORKLOAD,
  MANAGED_BY,
  systemNamespace,
} from "./names.js";
import type { KubeObject } from "./render.js";

/**
 * THE GATEWAY ON A CLUSTER: the portable gateway model (`pod/gateway.ts`) as Kubernetes objects, in the
 * host's namespace (`<host>-system`) beside Traefik, declared as resources of the host's stack
 * (`host.ts`) and checked against the API's schemas like a pod's (`runtime-kubernetes.net.test.ts`).
 *
 *   - ONE container of a StatefulSet of one replica, `gateway-0`: the volume is a claim, so the
 *     workload can be replaced and the data stays. It runs as the image's own user with every
 *     capability dropped and nothing gained, and a memory ceiling;
 *   - `/data` is the claim `gateway-data` (`ReadWriteOnce`, 10 GiB unless the host says otherwise): ALL
 *     of the gateway's state. The stage keeps it when it is removed, as a Docker volume stays when
 *     `host down` removes the container;
 *   - the plain values are the ConfigMap `gateway-env`, read whole, so no `$(NAME)` in a value is ever
 *     expanded; each credential is a key of the Secret `gateway-secrets`, mounted read-only at
 *     `/run/secrets` and named by the container's `NAME_FILE`, so no value is in a Pod spec. The files
 *     are `0440` and the Pod's `fsGroup` is the image's user, which is how a Secret volume is owned by
 *     anyone but root;
 *   - service links are off: a Service named `gateway` would otherwise put `GATEWAY_PORT=tcp://…` in the
 *     container's environment, over the image's own `GATEWAY_PORT`, and the server would not start;
 *   - one Service, and one `HTTPRoute` on the host's Gateway per name it answers on (its own, and the
 *     web app's on a host that serves it). The routes carry no forward-auth: the gateway gates every
 *     route of its own and fails closed;
 *   - a policy that lets in the front door (any port it serves) and the host's own pods (the API
 *     port: the pod broker and the pod gate's forward-auth call), and nothing else;
 *   - the pods of the host reach it by the Service's cluster name (`gatewayOrigin`), which is what
 *     Traefik by its container name is on Docker, and its `/auth/verify` is where their forward-auth
 *     asks (`gatewayAuth`).
 *
 * A gateway that runs on another host (`gateway.remote`) and a node of a gateway cluster
 * (`gateway.cluster`) are not built here: the schema refuses both for `runtime: kubernetes`.
 */
export interface KubeGatewayInput {
  model: GatewayModel;
  /** The credentials' contents by file name (`gateway_github_app_key`). An optional one left out is an empty file. */
  credentials: Readonly<Record<string, string>>;
  /** The claim's requested size. Default `10Gi`. */
  volumeSize?: string | undefined;
}

/** The facts of the host's stage that hold a gateway (plain data: the credentials arrive as the program's secrets). */
export interface KubeGatewayFacts {
  model: GatewayModel;
  volumeSize?: string | undefined;
}

/** The host's gateway Service as a pod's forward-auth and sign-in callback reach it. */
export function gatewayAuth(spec: Pick<HostSpec, "id">): {
  url: string;
  service: { namespace: string; name: string; port: number };
} {
  const namespace = systemNamespace(spec.id);
  return {
    url: `http://${GATEWAY_WORKLOAD}.${namespace}.svc:${GATEWAY_PORT}/auth/verify`,
    service: { namespace, name: GATEWAY_WORKLOAD, port: GATEWAY_PORT },
  };
}

/**
 * The origin a pod reaches the gateway at. A gateway under the `localhost` zone is the machine's own
 * loopback, which a pod's is not: there it is the Service, inside the cluster, as Traefik by its container
 * name is on Docker. Every other gateway: its own public origin, as a browser opens it.
 */
export function gatewayOrigin(spec: HostSpec): string {
  const host = spec.gateway?.host;
  if (!host) throw new Error("the host spec has no `gateway:` block");
  return isLoopbackName(host)
    ? `http://${GATEWAY_WORKLOAD}.${systemNamespace(spec.id)}.svc:${GATEWAY_PORT}`
    : webOrigin(spec, host);
}

/** What the facts of a stage need to say about the config that rolls the Pod when it changes. */
const CONFIG_HASH = "net.clanker.factory/env-sha256";

/** The Secret key and the file are the same name; a credential the host holds none of is an empty file. */
function credentialData(input: KubeGatewayInput): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of input.model.credentials) {
    const v = input.credentials[c.file];
    if (v === undefined && c.required)
      throw new Error(
        `the gateway's credential ${c.env} (\`${c.file}\`) was not resolved before the stage was declared`,
      );
    out[c.file] = v ?? "";
  }
  return out;
}

/** The gateway's objects, in the order they are declared. */
export function renderGateway(input: KubeGatewayInput): KubeObject[] {
  const { model } = input;
  if (model.ports.cluster !== undefined)
    throw new Error(
      `host ${model.host}: a node of a gateway cluster (\`gateway.cluster\`) publishes its port on the host's tailnet address and relies on the host's firewall, which a cluster has neither of: run it on a machine (\`runtime: compose\`)`,
    );
  const namespace = systemNamespace(model.host);
  const labels = {
    "app.kubernetes.io/name": GATEWAY_WORKLOAD,
    "app.kubernetes.io/component": GATEWAY_WORKLOAD,
    "app.kubernetes.io/managed-by": MANAGED_BY,
    "app.kubernetes.io/part-of": model.host,
  };
  const selector = { "app.kubernetes.io/name": GATEWAY_WORKLOAD };
  const meta = (name: string): KubeObject["metadata"] => ({
    name,
    namespace,
    labels,
  });
  const credentials = credentialData(input);
  // What rolls the Pod: the values and the credentials, as compose's `env-sha256` label does.
  const sha = createHash("sha256")
    .update(JSON.stringify([model.image, model.env, credentials]))
    .digest("hex");

  const config: KubeObject = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: meta(GATEWAY_VALUES),
    data: model.env,
  };
  const secret: KubeObject = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: meta(GATEWAY_CREDENTIALS),
    type: "Opaque",
    stringData: credentials,
  };
  const claim: KubeObject = {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: meta(GATEWAY_CLAIM),
    spec: {
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: input.volumeSize ?? "10Gi" } },
    },
  };
  const ports: { name: string; containerPort: number }[] = [
    { name: "api", containerPort: model.ports.api },
    ...(model.ports.app !== undefined
      ? [{ name: "app", containerPort: model.ports.app }]
      : []),
  ];
  const service: KubeObject = {
    apiVersion: "v1",
    kind: "Service",
    metadata: meta(GATEWAY_WORKLOAD),
    spec: {
      type: "ClusterIP",
      selector,
      ports: ports.map((p) => ({
        name: p.name,
        port: p.containerPort,
        targetPort: p.name,
        protocol: "TCP",
      })),
    },
  };
  const probe = {
    httpGet: { path: model.health.path, port: "api" },
    periodSeconds: 10,
    timeoutSeconds: 5,
  };
  const workload: KubeObject = {
    apiVersion: "apps/v1",
    kind: "StatefulSet",
    metadata: meta(GATEWAY_WORKLOAD),
    spec: {
      replicas: 1,
      serviceName: GATEWAY_WORKLOAD,
      selector: { matchLabels: selector },
      template: {
        metadata: { labels, annotations: { [CONFIG_HASH]: sha } },
        spec: {
          enableServiceLinks: false,
          automountServiceAccountToken: false,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: model.user,
            runAsGroup: model.user,
            fsGroup: model.user,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [
            {
              name: GATEWAY_WORKLOAD,
              image: model.image,
              ports,
              envFrom: [{ configMapRef: { name: GATEWAY_VALUES } }],
              env: model.credentials.map((c) => ({
                name: `${c.env}_FILE`,
                value: `${GATEWAY_SECRETS_PATH}/${c.file}`,
              })),
              volumeMounts: [
                { name: "data", mountPath: model.data.path },
                {
                  name: "credentials",
                  mountPath: GATEWAY_SECRETS_PATH,
                  readOnly: true,
                },
              ],
              // The image's own health check allows 20 s before it counts a failure.
              startupProbe: {
                ...probe,
                periodSeconds: 5,
                failureThreshold: 12,
              },
              readinessProbe: probe,
              livenessProbe: { ...probe, failureThreshold: 3 },
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ["ALL"] },
              },
              resources: {
                requests: { cpu: "100m", memory: "512Mi" },
                limits: { memory: `${model.limits.memoryMib}Mi` },
              },
            },
          ],
          volumes: [
            {
              name: "data",
              persistentVolumeClaim: { claimName: GATEWAY_CLAIM },
            },
            {
              name: "credentials",
              secret: { secretName: GATEWAY_CREDENTIALS, defaultMode: 0o440 },
            },
          ],
        },
      },
    },
  };
  const policy: KubeObject = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: meta(GATEWAY_WORKLOAD),
    spec: {
      podSelector: { matchLabels: selector },
      policyTypes: ["Ingress"],
      ingress: [
        {
          from: [
            {
              podSelector: {
                matchLabels: { "app.kubernetes.io/name": "traefik" },
              },
            },
          ],
          ports: ports.map((p) => ({
            protocol: "TCP",
            port: p.containerPort,
          })),
        },
        {
          from: [
            {
              namespaceSelector: {
                matchLabels: { "app.kubernetes.io/part-of": model.host },
              },
            },
          ],
          ports: [{ protocol: "TCP", port: model.ports.api }],
        },
      ],
    },
  };
  const routes: KubeObject[] = model.routes.map((r) => ({
    apiVersion: "gateway.networking.k8s.io/v1",
    kind: "HTTPRoute",
    metadata: meta(
      r.name === "gateway" ? GATEWAY_WORKLOAD : `gateway-${r.name}`,
    ),
    spec: {
      parentRefs: [
        {
          group: "gateway.networking.k8s.io",
          kind: "Gateway",
          name: GATEWAY_NAME,
          namespace,
        },
      ],
      hostnames: [r.hostname],
      rules: [
        {
          matches: [{ path: { type: "PathPrefix", value: "/" } }],
          backendRefs: [{ name: GATEWAY_WORKLOAD, port: r.port }],
        },
      ],
    },
  }));
  return [config, secret, claim, service, policy, workload, ...routes];
}
