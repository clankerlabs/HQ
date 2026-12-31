import { tailscaleClient } from "../container/tailscale.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import {
  mintRunnerAuthKey,
  removeNamedDevices,
} from "../providers/access/tailscale.ts";
import { machineProvider } from "../providers/machine/index.ts";
import { MissingSecretsError } from "../providers/secrets/types.ts";
import { containerEngineOf } from "../runtime/compose/engine.ts";
import { type HostSpec, sshSettings } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import type { HostKeyPolicy, SshTarget } from "../transport/ssh.ts";
import type { HostEngineDeps, HostVerbOptions } from "./deps.ts";
import type { Step } from "./dns-gate.ts";
import {
  hostKeyEffects,
  hostKeyStateOf,
  withRekeyIntent,
} from "./host-key-lifecycle.ts";
import {
  HOST_KEY_SECRET,
  HostKeyError,
  hostKeyFingerprint,
  HostKeyMismatch,
  parseHostKeyLine,
} from "./hostkey.ts";
import { openState } from "./state.ts";
import { secretsProvider } from "./secrets.ts";
import { type ConvergeTarget, createsOrReplacesServer } from "./stack.ts";
import {
  defaultTailscaleCli,
  openTailnetSession,
  type TailnetSession,
} from "./tailnet.ts";

/** Probe script: prints the backend state and advertised DNS label, tab-separated. */
export const TAILSCALE_PROBE = `tailscale status --json 2>/dev/null | jq -r '[.BackendState // "unknown", ((.Self.DNSName // .Self.HostName // "") | split(".")[0])] | @tsv' 2>/dev/null || echo unknown`;

function hostSshTarget(
  spec: HostSpec,
  secrets: Record<string, string>,
  target: ConvergeTarget,
  hostKey: HostKeyPolicy,
): SshTarget {
  const machine = machineProvider(spec);
  if (spec.transport.provider === "local")
    return {
      host: "localhost",
      user: machine.sshUser(spec),
      privateKey: "",
      hostKey,
      transport: "local",
      containerEngine: containerEngineOf(spec).id,
    };
  return {
    host: target.serverIp,
    user: machine.sshUser(spec),
    privateKey: secrets[secretName(sshSettings(spec).privateKey)]!,
    hostKey,
  };
}

/**
 * What a connection to this host checks the host's key against (host/hostkey.ts).
 *
 * The recorded key is read from the orchestrator's own store on every call,
 * never taken from a resolved set: a verb that resolved only the ssh names (host
 * diagnostics, a container verb) must be pinned too. An unreadable store is an
 * error, not a first use — a pin that quietly turns into "trust whatever
 * answers" when the store cannot be read is no pin.
 *
 * `rekey` is the deliberate replacement (`host trust`, and a `host up` that
 * is creating or replacing the server): the recorded key is not used, the key
 * the next connection sees is recorded in its place, and `expect` (an
 * OpenSSH fingerprint the operator read on the host) must match it first.
 *
 * A recorded `rekey-pending` intent (host-key-lifecycle.ts: a `host up` wrote it before an apply
 * that creates or replaces the server, and did not get to record the new key) is honoured like
 * that run's own rekey. Any other key change is refused.
 */
async function hostKeyPolicy(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: { rekey?: boolean; expect?: string; strictRecord?: boolean } = {},
): Promise<HostKeyPolicy> {
  // A host that is this machine has no ssh server to check: nothing is read or recorded.
  if (spec.transport.provider === "local") return { alias: spec.id };
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  let recorded: string | undefined;
  if (!opts.rekey) {
    recorded = await recordedHostKey(spec, provider);
    if (recorded !== undefined) {
      const p = parseHostKeyLine(recorded)!;
      const line = `${p.alias} ${p.type} ${p.key}`;
      if (hostKeyEffects(hostKeyStateOf(recorded), "connect").includes("pin")) {
        deps.log(
          `ssh: host key ${hostKeyFingerprint(line)} (recorded in ${provider.describe()})`,
        );
        return { alias: spec.id, line };
      }
      deps.log(
        `ssh: an earlier run planned to replace ${spec.id} and did not record the new server's key — the key this connection sees is recorded in place of ${hostKeyFingerprint(line)}`,
      );
    }
  }
  return {
    alias: spec.id,
    record: async (line) => {
      const fp = hostKeyFingerprint(line);
      if (opts.expect && opts.expect !== fp)
        throw new HostKeyMismatch(spec.id, fp, opts.expect);
      try {
        if (!provider.set)
          throw new Error(`${provider.describe()} has no write path`);
        await provider.set(HOST_KEY_SECRET, line);
      } catch (e) {
        if (opts.strictRecord) throw e;
        deps.log(
          `warning: the host key ${fp} could not be recorded (${(e as Error).message}) — this run is pinned to it, the next one will trust on first use again; set ${HOST_KEY_SECRET} to \`${line}\` with \`hq secrets set\``,
        );
        return;
      }
      deps.log(
        `ssh: first connection to ${spec.id} — recorded host key ${fp} in ${provider.describe()}; every later connection is checked against it (compare it with \`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` on the host)`,
      );
    },
  };
}

/** The stored host key line, checked to be this host's; undefined when none is stored. */
async function recordedHostKey(
  spec: HostSpec,
  provider: ReturnType<typeof secretsProvider>,
): Promise<string | undefined> {
  let recorded: string | undefined;
  try {
    recorded = (await provider.resolve([HOST_KEY_SECRET]))[HOST_KEY_SECRET];
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
  }
  if (recorded === undefined) return undefined;
  const p = parseHostKeyLine(recorded);
  if (!p || p.alias !== spec.id)
    throw new Error(
      `host ${spec.id}: the stored ${HOST_KEY_SECRET} in ${provider.describe()} is not a \`${spec.id} ssh-ed25519 <key>\` line — fix it, or record the host's key again with \`hq host trust --host ${spec.id}\``,
    );
  return recorded;
}

/**
 * Record, BEFORE an apply that creates or replaces the server, that the recorded key is about to
 * be void (host-key-lifecycle.ts `replace_planned`): ONE write of the stored line with the intent
 * after it. The run that applies records the new key (the plain line, which clears the intent);
 * a run that dies first leaves the intent for the next connection to honour. Nothing is written
 * when no key is recorded (the first connection records one anyway) or the intent is there.
 */
export async function recordRekeyIntent(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<void> {
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const recorded = await recordedHostKey(spec, provider);
  if (
    !hostKeyEffects(hostKeyStateOf(recorded), "replace_planned").includes(
      "write-intent",
    )
  )
    return;
  if (!provider.set)
    throw new Error(
      `host ${spec.id}: ${provider.describe()} has no write path, so the replacement of the server cannot be recorded before it is applied`,
    );
  await provider.set(HOST_KEY_SECRET, withRekeyIntent(recorded!));
  deps.log(
    `host up: the server is about to be replaced — recorded in ${provider.describe()} that its key ${hostKeyFingerprint(recorded!)} is void until the new one is recorded`,
  );
}

/** How long the tailnet address gets to answer ssh before the public fallback: 6 × 5 s. */
export const TAILNET_SSH_ATTEMPTS = 6;

export const TAILNET_SSH_DELAY_MS = 5_000;

export interface ResolvedSshTarget {
  target: SshTarget;
  /** `tailnet` when the host is reached on its tailnet address, `local` when it is this machine, `public` otherwise. */
  via: "tailnet" | "public" | "local";
  /** Leave the tailnet if this call joined it (a no-op otherwise). Every verb calls it when done. */
  leave(): Promise<void>;
}

/**
 * Where ssh goes: a host with `access.provider: tailscale` is
 * reached on its TAILNET address — the runner joins for the length of the
 * job (host/tailnet.ts) — so its public TCP/22 can be closed
 * (providers/machine/hetzner.ts). When the tailnet is not usable from here
 * the public address is tried and the log says why; with the firewall
 * closed that ssh fails, by name, instead of silently reaching a port that
 * should not exist. An existing server and a host with no tailnet keep their address.
 */
export async function resolveSshTarget(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Record<string, string>,
  target: ConvergeTarget,
  hostKeyOpts: {
    rekey?: boolean;
    expect?: string;
    strictRecord?: boolean;
  } = {},
): Promise<ResolvedSshTarget> {
  const base = hostSshTarget(
    spec,
    secrets,
    target,
    await hostKeyPolicy(spec, deps, hostKeyOpts),
  );
  if (base.transport === "local")
    return { target: base, via: "local", leave: async () => {} };
  if (!usesPrivateNetwork(spec))
    return { target: base, via: "public", leave: async () => {} };
  const ts = spec.access.tailscale!;
  const client = tailscaleClient(spec, secrets, deps.fetch)!;
  const session: TailnetSession = await openTailnetSession(spec, {
    cli: deps.tailscale ?? defaultTailscaleCli(deps.env),
    // Ephemeral first; a tailnet that refuses ephemeral keys gets a
    // single-use non-ephemeral one, and the device is deleted after the job.
    mint: async () => {
      try {
        return { key: await mintRunnerAuthKey(spec, client), ephemeral: true };
      } catch (e) {
        deps.log(
          `tailnet: ${(e as Error).message} — minting a single-use non-ephemeral key instead (the device is deleted after the job)`,
        );
        return {
          key: await mintRunnerAuthKey(spec, client, { ephemeral: false }),
          ephemeral: false,
        };
      }
    },
    forget: async (node) => {
      const r = await removeNamedDevices([node], client, { log: () => {} });
      if (r.failed.length) throw new Error(`delete failed for ${node}`);
    },
    log: deps.log,
    ...(deps.tailnetWait ?? {}),
  });
  if (session.resolution.ok) {
    // The address is known; is sshd REACHABLE through it? A tailnet ACL
    // that does not let the runner's tag reach the host on 22 shows up only
    // here. A short wait, then the public fallback with the reason — never
    // the five-minute wait the real converge gives a booting host.
    const tailnetTarget = { ...base, host: session.resolution.ip };
    try {
      await deps.ssh.waitReady(tailnetTarget, {
        attempts: TAILNET_SSH_ATTEMPTS,
        delayMs: TAILNET_SSH_DELAY_MS,
        log: deps.log,
      });
      return { target: tailnetTarget, via: "tailnet", leave: session.leave };
    } catch (e) {
      // A host that answered with the WRONG key is not a host that does not
      // answer: the public address would only be asked the same question.
      if (e instanceof HostKeyError || e instanceof HostKeyMismatch) {
        await session.leave();
        throw e;
      }
      deps.log(
        `tailnet: ${session.resolution.ip} does not answer ssh (${(e as Error).message}) — the tailnet ACL must let ${ts.tag} reach ${ts.tag} on port 22; trying the public address ${target.serverIp}`,
      );
      await session.leave();
      return { target: base, via: "public", leave: async () => {} };
    }
  }
  deps.log(
    `tailnet: ${session.resolution.reason} — trying the public address ${target.serverIp}${
      spec.machine.firewall.ssh === true
        ? ""
        : " (machine.firewall.ssh is not true, so TCP/22 is closed there once `host up` has applied the firewall)"
    }`,
  );
  return { target: base, via: "public", leave: session.leave };
}

export function withRekey(
  opts: HostVerbOptions,
  steps: readonly Step[],
  deps: Pick<HostEngineDeps, "log">,
  madeMachine = false,
): HostVerbOptions {
  if (!createsOrReplacesServer(steps) && !madeMachine) return opts;
  deps.log(
    madeMachine
      ? "host up: this machine was made in this call — its host key is recorded in place of any earlier one"
      : "host up: this apply creates or replaces the server — its host key is recorded in place of any earlier one",
  );
  return { ...opts, rekeyHostKey: true };
}
