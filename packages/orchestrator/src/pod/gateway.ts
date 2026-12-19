import { hostGatewayImage } from "../replica.js";
import {
  GATEWAY_APP_PORT,
  GATEWAY_DATA_PATH,
  GATEWAY_PORT,
  GATEWAY_UID,
  appHostname,
  gatewayRowsOf,
  hostServesApp,
  gatewaySecretFile,
} from "../schema/gateway-config.js";
import type { HostSpec } from "../schema/host.js";

/**
 * THE PORTABLE GATEWAY MODEL: what the host's gateway is, with no runtime in it, as `model.ts` is for a pod.
 *
 * The gateway (`apps/gateway/`: workerd with Durable Objects on local SQLite) is one container with one
 * volume, a few values and a few credentials, and a name or two it answers on. Each runtime renders it in
 * its own terms:
 *
 *   - `compose`: the host's converge writes `docker-compose.gateway.yml` from the declaration table
 *     (`host/gateway.ts`, `renderGatewayCompose`), and the volume `gateway_gateway-data` holds `/data`;
 *   - `kubernetes`: a StatefulSet of one replica, a claim for `/data`, a Service and one `HTTPRoute` per
 *     name (`runtime/kubernetes/gateway.ts`).
 *
 * Both are the same gateway because both read the same table (`schema/gateway-config.ts`): which values
 * the service gets, which of them are credentials, the one port it answers on, the user it runs as. This
 * module is the table read once, as data, and `test/gateway-model.test.ts` holds the compose rendering to
 * it. Nothing under `src/pod/` imports a runtime (`tests/pod-model-boundary.test.ts`).
 *
 * A credential is NAMED here, never held: the value reaches a runtime at the moment it declares the
 * gateway, as a file of the same name.
 */

/** A name the gateway answers on, and the container port behind it. */
interface GatewayRoute {
  /** `gateway`: the API, the sign-in and the pod gate; `app`: the web app, on a host that serves it. */
  name: "gateway" | "app";
  hostname: string;
  port: number;
}

/** A credential: its environment name, the file it travels as, and whether the gateway starts without it. */
interface GatewayCredential {
  env: string;
  file: string;
  required: boolean;
}

export interface GatewayModel {
  /** The host's id. */
  host: string;
  /** The image, repository and exact tag. */
  image: string;
  /** The uid the container runs as, and owns the credential files. */
  user: number;
  /** ALL of the gateway's state. */
  data: { path: string };
  /** The container ports, by what answers on them. `cluster`: the node's port in a gateway cluster, when it is one. */
  ports: { api: number; app?: number; cluster?: number };
  /** The plain values, by name (every one a row of the table that is not a credential). */
  env: Record<string, string>;
  credentials: GatewayCredential[];
  /** A memory ceiling in MiB (also the swap ceiling) and a ceiling on processes. */
  limits: { memoryMib: number; processes: number };
  /** The one route that needs no credential, which every runtime asks before it sends traffic. */
  health: { path: string; port: number };
  routes: GatewayRoute[];
}

/** What the container is held to, as the compose file has held it since the gateway ran on a host. */
const LIMITS = { memoryMib: 2048, processes: 1024 };

/** The environment a gateway renders its values from: `gatewayEnv`'s answer, by name. */
export type GatewayValues = Readonly<Record<string, string | undefined>>;

/**
 * The gateway of a host, from its spec and its resolved values (`host/gateway.ts`, `gatewayEnv`: plain
 * values and credentials, by name). Refused when the spec has no gateway, or runs it on another host
 * (`gateway.remote`): that host has no gateway of its own to describe.
 */
export function buildGatewayModel(
  spec: HostSpec,
  values: GatewayValues,
): GatewayModel {
  const block = spec.gateway;
  if (!block) throw new Error(`host ${spec.id} has no \`gateway:\` block`);
  if (block.remote)
    throw new Error(
      `host ${spec.id}: \`gateway.remote\` runs the gateway on another host, so this host has none to describe`,
    );
  const tag = values.FACTORY_GATEWAY_TAG;
  if (!tag)
    throw new Error(
      `host ${spec.id}: no gateway image tag (\`gateway.imageTag\`) was resolved`,
    );
  const env: Record<string, string> = {};
  const credentials: GatewayCredential[] = [];
  for (const row of gatewayRowsOf(spec)) {
    if (row.consumer !== "service") continue;
    // Traefik by its container name is the Compose runtime's front door: the pods of a cluster reach the
    // gateway by its Service (`runtime/kubernetes/gateway.ts` `gatewayOrigin`), so no value names it.
    if (row.env === "GATEWAY_POD_ORIGIN") continue;
    if (row.sensitive) {
      credentials.push({
        env: row.env,
        file: gatewaySecretFile(row.env),
        required: row.required,
      });
      continue;
    }
    const v = values[row.env] ?? row.default;
    if (v === undefined || v === "") {
      if (row.required)
        throw new Error(
          `host ${spec.id}: ${row.env} (${row.why}) was not resolved`,
        );
      continue;
    }
    env[row.env] = v;
  }
  const clusterPort = block.cluster
    ? Number(values.GATEWAY_CLUSTER_ADDRESS?.split(":").pop())
    : undefined;
  if (block.cluster && !Number.isInteger(clusterPort))
    throw new Error(
      `host ${spec.id}: the gateway cluster's address (GATEWAY_CLUSTER_ADDRESS) was not resolved`,
    );
  const routes: GatewayRoute[] = [
    { name: "gateway", hostname: block.host, port: GATEWAY_PORT },
  ];
  if (hostServesApp(spec))
    routes.push({
      name: "app",
      hostname: appHostname(spec),
      port: GATEWAY_APP_PORT,
    });
  return {
    host: spec.id,
    image: `${hostGatewayImage(spec)}:${tag}`,
    user: GATEWAY_UID,
    data: { path: GATEWAY_DATA_PATH },
    ports: {
      api: GATEWAY_PORT,
      ...(hostServesApp(spec) ? { app: GATEWAY_APP_PORT } : {}),
      ...(clusterPort !== undefined ? { cluster: clusterPort } : {}),
    },
    env,
    credentials,
    limits: LIMITS,
    health: { path: "/healthz", port: GATEWAY_PORT },
    routes,
  };
}
