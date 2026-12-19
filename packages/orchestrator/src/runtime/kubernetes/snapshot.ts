import { GATEWAY_DATA_PATH } from "../../schema/gateway-config.js";
import type { HostSpec } from "../../schema/host.js";
import {
  GATEWAY_CLAIM,
  GATEWAY_WORKLOAD,
  MANAGED_BY,
  systemNamespace,
} from "./names.js";
import type { KubeObject } from "./render.js";

/**
 * THE GATEWAY'S DATA ON A CLUSTER, as a backup reaches it. `/data` is ONE claim (`gateway-data`), so a
 * copy of it is the cluster's own: a VolumeSnapshot of the claim, for a cluster whose storage driver
 * takes them (a crash-consistent copy the cluster keeps and a restore reads back as a new claim), or a
 * tarball of the folder streamed out of the Pod through exec, which every cluster has. On a machine the
 * same data is the Docker volume `gateway_gateway-data` (`runtime/index.ts`, `gatewayData`).
 *
 * The workload is a StatefulSet of one replica, so its Pod is always `gateway-0`. A tarball of a
 * gateway that is serving can catch a SQLite file between two writes: the gateway's own backup
 * (`gateway-server backup`) takes the data with the server stopped, which on a cluster is the workload
 * scaled to zero first.
 */
export interface GatewayClaim {
  namespace: string;
  /** The claim that holds `/data`. */
  claim: string;
  /** The workload, and the one Pod and container of it a tarball is read through. */
  workload: string;
  pod: string;
  container: string;
  /** The command that writes the data folder as a tarball to its standard output. */
  tarball: string[];
}

export function gatewayClaim(spec: Pick<HostSpec, "id">): GatewayClaim {
  return {
    namespace: systemNamespace(spec.id),
    claim: GATEWAY_CLAIM,
    workload: GATEWAY_WORKLOAD,
    pod: `${GATEWAY_WORKLOAD}-0`,
    container: GATEWAY_WORKLOAD,
    tarball: ["tar", "-C", GATEWAY_DATA_PATH, "-cf", "-", "."],
  };
}

/**
 * A VolumeSnapshot of the gateway's claim. `snapshotClass` names the cluster's VolumeSnapshotClass;
 * absent, the cluster's default class for the claim's driver takes it.
 */
export function gatewaySnapshotObject(
  spec: Pick<HostSpec, "id">,
  name: string,
  snapshotClass?: string,
): KubeObject {
  const c = gatewayClaim(spec);
  return {
    apiVersion: "snapshot.storage.k8s.io/v1",
    kind: "VolumeSnapshot",
    metadata: {
      name,
      namespace: c.namespace,
      labels: {
        "app.kubernetes.io/name": GATEWAY_WORKLOAD,
        "app.kubernetes.io/managed-by": MANAGED_BY,
        "app.kubernetes.io/part-of": spec.id,
      },
    },
    spec: {
      ...(snapshotClass ? { volumeSnapshotClassName: snapshotClass } : {}),
      source: { persistentVolumeClaimName: c.claim },
    },
  };
}
