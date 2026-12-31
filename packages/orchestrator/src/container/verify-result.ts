import type { PodMemberPlan } from "../plan/plan.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import type { SshRunner } from "../transport/ssh.ts";
import type { TailscaleProbe } from "./tailnet-probe.ts";

export interface VerifyDeps {
  ssh: SshRunner;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

export interface VerifyResult {
  traefikCode: string;
  tailscale?: TailscaleProbe | undefined;
  publicStatus?: number | undefined;
  warnings: string[];
}

export class VerifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifyError";
  }
}

/** One member of a pod under verification: its pod plan (service, container, sshPort, health, routes) and its resolved manifest. */
export interface PodVerifyMember {
  plan: PodMemberPlan;
  manifest: ResolvedManifest;
}

interface PodMemberVerify {
  slug: string;
  service: string;
  container: string;
  sshPort: number;
  listening: boolean;
  /** `joined` on the first check; `healed` when the member was recreated into `net`'s current namespace; `isolated` for a member of its own namespace (`pod.isolated`). */
  netns: "joined" | "healed" | "isolated";
  /**
   * Its own default port answered HTTP 200 at `health` — undefined when the
   * member declares no `health` path (nothing to probe, not a failure).
   */
  healthy?: boolean | undefined;
}

export interface PodVerifyResult extends VerifyResult {
  selected: string;
  /** The selected member's default-port URL the loaded file points at. */
  apexTarget: string;
  /** The port the `:22` front door sends to (the selected member's `sshPort`). */
  frontDoor: number;
  /** The pod's ssh host key (`ssh-ed25519 <key>`), when `net` could be asked: what a person pins before the first connect. */
  hostKey?: string;
  members: PodMemberVerify[];
}
