import { usesPrivateNetwork } from "../providers/access/index.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HostSpec } from "../schema/host.js";
import { tailscaleHostname } from "./layout.js";

/**
 * The RUNNER'S side of the tailnet: how `host converge`,
 * `host diagnostics` and every container verb reach a host whose spec says
 * `access.provider: tailscale` — over the tailnet, so the host's TCP/22 is
 * closed to the world (providers/compute/hetzner.ts `firewallRules`).
 *
 * Where the engine runs decides what happens:
 *   - a machine already on the tailnet (an operator's laptop, a runner a
 *     previous step joined): `tailscale status` says Running, the host is a
 *     peer, its tailnet address is used, nothing is joined or left;
 *   - a fresh GitHub runner with tailscaled started by the workflow step
 *     (`.github/workflows/orchestrator-deploy.yml`): NeedsLogin, so an EPHEMERAL,
 *     single-use, tagged key is minted on the runner
 *     (providers/access/tailscale.ts `mintRunnerAuthKey`), the runner joins
 *     under its own throwaway name, uses the host's address, and logs out at
 *     the end — the ephemeral device disappears with it, and so does a
 *     cancelled job's;
 *   - no `tailscale` binary, or the daemon is down, or the host is not a
 *     peer (not joined yet — `host up`'s first converge —, or a tailnet ACL
 *     that does not let the host's tag reach itself): the caller falls back
 *     to the public address and says why. That is a USABILITY fallback, not
 *     a security one: with `compute.firewall.ssh` unset the public 22 is
 *     closed and the ssh fails by name.
 *
 * The key never touches argv: `tailscale up --auth-key=file:<0600 temp file>`
 * reads it from a file that exists for the one call (the host's own join
 * reads its key from stdin, which ssh hands it as a real pipe).
 * The command is `FACTORY_TAILSCALE` (default `tailscale`; the workflow sets
 * `sudo -n tailscale`, since tailscaled's socket is root's on a runner).
 */
interface TailscaleRun {
  code: number;
  out: string;
  err: string;
}

export interface TailscaleCli {
  /** `tailscale <args>` with optional stdin. Resolves with the exit code; a missing binary is code 127, never a rejection. */
  run(args: readonly string[], stdin?: string): Promise<TailscaleRun>;
}

export const TAILSCALE_COMMAND_ENV = "FACTORY_TAILSCALE";

export function tailscaleCommand(env: NodeJS.ProcessEnv): string[] {
  const raw = (env[TAILSCALE_COMMAND_ENV] ?? "tailscale").trim();
  const argv = raw.split(/\s+/).filter(Boolean);
  if (!argv.length)
    throw new Error(`${TAILSCALE_COMMAND_ENV} is set but empty`);
  return argv;
}

export function defaultTailscaleCli(
  env: NodeJS.ProcessEnv = process.env,
): TailscaleCli {
  const [bin, ...pre] = tailscaleCommand(env);
  return {
    run(args, stdin) {
      return new Promise((resolve) => {
        const child = spawn(bin!, [...pre, ...args], {
          stdio: ["pipe", "pipe", "pipe"],
          env,
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
        child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
        child.on("error", (e) =>
          resolve({ code: 127, out, err: `${err}${(e as Error).message}` }),
        );
        child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
        child.stdin.on("error", () => {});
        if (stdin !== undefined) child.stdin.end(stdin);
        else child.stdin.end();
      });
    },
  };
}

/** The shape of `tailscale status --json` this module reads. */
interface TailscaleStatus {
  BackendState?: string;
  Self?: { DNSName?: string; HostName?: string; TailscaleIPs?: string[] };
  Peer?: Record<
    string,
    {
      DNSName?: string;
      HostName?: string;
      TailscaleIPs?: string[];
      Online?: boolean;
    }
  >;
}

async function status(cli: TailscaleCli): Promise<TailscaleStatus | null> {
  const r = await cli.run(["status", "--json"]);
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.out) as TailscaleStatus;
  } catch {
    return null;
  }
}

const label = (name: string | undefined) =>
  (name ?? "").replace(/\.$/, "").split(".")[0] ?? "";

/** The host's IPv4 tailnet address among the peers, or null. Exact name only (layout.ts), never a prefix. */
export function hostPeerAddress(
  st: TailscaleStatus,
  hostname: string,
): { ip: string; online: boolean } | null {
  for (const p of Object.values(st.Peer ?? {})) {
    const name = label(p.DNSName) || label(p.HostName);
    if (name !== hostname) continue;
    const ip = (p.TailscaleIPs ?? []).find((a) =>
      /^\d+\.\d+\.\d+\.\d+$/.test(a),
    );
    if (!ip) continue;
    return { ip, online: p.Online !== false };
  }
  return null;
}

function runnerNodeName(spec: HostSpec): string {
  return `${spec.id}-runner-${randomBytes(3).toString("hex")}`;
}

type TailnetResolution =
  | { ok: true; ip: string; joined: boolean; node: string }
  | { ok: false; reason: string };

export interface TailnetSession {
  /** The host's address on the tailnet, or why it could not be reached that way. */
  resolution: TailnetResolution;
  /** Leave the tailnet if this session joined it; a no-op otherwise. Always call it. */
  leave(): Promise<void>;
}

/** What `mint` hands back: the key, and whether the node it creates is ephemeral (deleted by the tailnet when it goes offline) or must be forgotten by name after the logout. */
export interface RunnerKey {
  key: string;
  ephemeral: boolean;
}

/**
 * Reach `spec`'s host over the tailnet: use the node this engine runs on if
 * it is already Running, else join with a key `mint()` returns. Polls for the
 * host peer (a just-joined node sees its peers a moment later).
 */
export async function openTailnetSession(
  spec: HostSpec,
  deps: {
    cli: TailscaleCli;
    /** A key for one join; a rejection is a reason for the public fallback, never a crash. */
    mint: () => Promise<RunnerKey>;
    /** Delete the runner's device record by name after a non-ephemeral join (the devices API). */
    forget?: (node: string) => Promise<void>;
    log: (line: string) => void;
    attempts?: number;
    delayMs?: number;
  },
): Promise<TailnetSession> {
  const none = (reason: string): TailnetSession => ({
    resolution: { ok: false, reason },
    leave: async () => {},
  });
  if (!usesPrivateNetwork(spec))
    return none(`access.provider is ${spec.access.provider}`);
  const hostname = tailscaleHostname(spec);
  let st = await status(deps.cli);
  if (!st)
    return none(
      `no usable \`tailscale\` on this machine (${TAILSCALE_COMMAND_ENV} unset, the binary missing, or tailscaled not running)`,
    );
  let joined = false;
  let ephemeral = true;
  let node = label(st.Self?.DNSName) || label(st.Self?.HostName);
  const state = st.BackendState ?? "unknown";
  if (state !== "Running") {
    if (state !== "NeedsLogin" && state !== "Stopped")
      return none(`tailscaled is ${state}; expected Running or NeedsLogin`);
    node = runnerNodeName(spec);
    deps.log(
      `tailnet: this machine is ${state} — joining as ${node} with an ephemeral key`,
    );
    let minted: RunnerKey;
    try {
      minted = await deps.mint();
    } catch (e) {
      return none(`could not mint a join key: ${(e as Error).message}`);
    }
    ephemeral = minted.ephemeral;
    // The key goes through a 0600 file that lives for the one `up` and is
    // removed in `finally` — never argv (visible in `ps`), and not stdin:
    // under `sudo -n tailscale` the CLI opens /dev/stdin by path, and a
    // socket-pair stdin (what a spawn hands it) answers ENXIO. The host's own join keeps its stdin form,
    // which arrives through ssh as a real pipe.
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-tailnet-"));
    const keyFile = path.join(keyDir, "key");
    let up: TailscaleRun;
    try {
      fs.writeFileSync(keyFile, minted.key, { mode: 0o600 });
      up = await deps.cli.run([
        "up",
        `--auth-key=file:${keyFile}`,
        `--hostname=${node}`,
        "--accept-routes=false",
        "--accept-dns=false",
        "--timeout=60s",
      ]);
    } finally {
      fs.rmSync(keyDir, { recursive: true, force: true });
    }
    if (up.code !== 0) {
      // A single-use key that is not ephemeral may have registered the node before `up` gave up
      // (the timeout): its record would stay until someone cleaned it, so it is deleted here.
      if (!ephemeral && deps.forget) {
        try {
          await deps.forget(node);
        } catch (e) {
          deps.log(
            `::warning::tailnet: could not delete device ${node} (${(e as Error).message}) — \`orchestrator host tailnet-cleanup --names ${node}\` removes it`,
          );
        }
      }
      return none(
        `tailscale up exited ${up.code}: ${up.err.trim().split("\n").pop() ?? ""}`,
      );
    }
    joined = true;
  }
  const leave = async () => {
    if (!joined) return;
    joined = false;
    const r = await deps.cli.run(["logout"]);
    deps.log(
      r.code === 0
        ? `tailnet: left as ${node}${ephemeral ? " (ephemeral node removed)" : ""}`
        : `::warning::tailnet: logout exited ${r.code}${ephemeral ? `; the ephemeral node ${node} expires on its own` : ""}`,
    );
    if (!ephemeral && deps.forget) {
      try {
        await deps.forget(node);
        deps.log(`tailnet: device ${node} deleted`);
      } catch (e) {
        deps.log(
          `::warning::tailnet: could not delete device ${node} (${(e as Error).message}) — \`orchestrator host tailnet-cleanup --names ${node}\` removes it`,
        );
      }
    }
  };
  const attempts = deps.attempts ?? 15;
  const delayMs = deps.delayMs ?? 2_000;
  for (let i = 1; i <= attempts; i++) {
    st = i === 1 && !joined ? st : await status(deps.cli);
    const peer = st ? hostPeerAddress(st, hostname) : null;
    if (peer) {
      deps.log(
        `tailnet: ${hostname} is ${peer.ip}${peer.online ? "" : " (reported offline — trying anyway)"}${joined ? ` via ${node}` : ""}`,
      );
      return { resolution: { ok: true, ip: peer.ip, joined, node }, leave };
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
  }
  const wasJoined = joined;
  await leave();
  return none(
    `${hostname} is not a peer of this node${wasJoined ? ` (${node})` : ""} — the host has not joined yet (\`host up\`'s first converge), or the tailnet ACL does not let ${spec.access.tailscale?.tag ?? "its tag"} reach ${hostname}`,
  );
}
