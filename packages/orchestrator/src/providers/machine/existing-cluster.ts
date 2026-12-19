import type * as pulumi from "@pulumi/pulumi";
import type { ProviderContext } from "../context.js";

/**
 * `machine.provider: existing` over `transport.provider: kube` — a cluster the owner already has (a managed
 * one on any cloud, k3s on a server, or a kind cluster of their own), reached with the kubeconfig the
 * environment provides. The engine creates no machine, no node pool and no cluster, and puts nothing on a
 * machine: every object it makes is inside the cluster, in the namespaces it names, as the stages of the
 * kubernetes runtime (`runtime/kubernetes/`). So the host program declares nothing, and `host down` can only
 * remove what a stage of this host created.
 *
 * Its address is not the spec's to state: it is whatever the cloud gives the front door's Service once it
 * is a load balancer, known after the stage has applied it.
 */
export function declareClusterHost(ctx: ProviderContext): {
  serverIp: pulumi.Output<string>;
} {
  throw new Error(
    `host ${ctx.spec.id}: a cluster you already have has no machine for the host program to declare: its objects are the stages of the kubernetes runtime, and its address is the front door's load balancer's, read from the cluster once the stage has applied it`,
  );
}
