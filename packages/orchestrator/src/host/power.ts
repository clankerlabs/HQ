import { machineProvider } from "../providers/machine/index.ts";
import type { PowerCall, ServerPower } from "../providers/machine/power.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import type { HostSpec } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import type { ContainerDeps } from "../container/deps.ts";
import { openHostStack, targetFromOutputs } from "./stack.ts";
import { resolveSshTarget } from "./ssh-target.ts";

/**
 * A server that stopped itself once every pod on it slept (`sync.sleep.stopServer`): is it off, and
 * `host wake`, which turns it on again. Nothing on the host can do that, so it is asked of the cloud,
 * with the keys the host's own program uses.
 */

const WAIT_TRIES = 60;
const WAIT_MS = 5_000;

function powerOf(
  spec: HostSpec,
  deps: ContainerDeps,
  secrets: Readonly<Record<string, string>>,
): { power: ServerPower; call: PowerCall } | undefined {
  const provider = machineProvider(spec);
  const power = provider.power?.(spec);
  if (!power) return undefined;
  const stated = Object.entries(
    provider.credentialEnv(spec, (ref) => secrets[secretName(ref)]),
  ).filter(([, v]) => v !== undefined);
  return {
    power,
    call: {
      env: { ...deps.env, ...Object.fromEntries(stated) },
      fetch: deps.fetch,
      now: deps.now,
    },
  };
}

/** Is the host's server off? False on a host whose server never stops itself. */
export async function serverIsOff(
  spec: HostSpec,
  deps: ContainerDeps,
  secrets: Readonly<Record<string, string>>,
): Promise<boolean> {
  const p = powerOf(spec, deps, secrets);
  return p ? (await p.power.state(p.call)) !== "running" : false;
}

/** `host wake`: starts the server and waits until it answers. Says so and changes nothing when it runs already. */
export async function wakeHost(
  spec: HostSpec,
  deps: ContainerDeps,
): Promise<"woken" | "running"> {
  const opened = await openHostStack(spec, deps);
  const p = powerOf(spec, deps, opened.secrets);
  if (!p)
    throw new ActionNeededError(
      `host wake: the server of host ${spec.id} never stops itself (\`machine.provider: ${spec.machine.provider}\`); \`hq pod wake\` wakes a pod that sleeps`,
    );
  let state = await p.power.state(p.call);
  // One that is on its way down takes no order until it is off.
  for (let i = 0; state === "stopping" && i < WAIT_TRIES; i++) {
    if (i === 0) deps.log(`host ${spec.id}: its server is stopping; waiting`);
    await deps.sleep(WAIT_MS);
    state = await p.power.state(p.call);
  }
  if (state === "stopping")
    throw new Error(`host ${spec.id}: its server is still stopping; try again`);
  if (state === "running") return "running";
  await p.power.start(p.call);
  deps.log(`host ${spec.id}: its server is starting`);
  for (let i = 0; (await p.power.state(p.call)) !== "running"; i++) {
    if (i >= WAIT_TRIES)
      throw new Error(
        `host ${spec.id}: its server did not start in five minutes`,
      );
    await deps.sleep(WAIT_MS);
  }
  const t = targetFromOutputs(spec, await opened.stack.outputs());
  // The tailnet client and sshd come up some moments after the machine does.
  for (let i = 0; ; i++) {
    try {
      const { target, leave } = await resolveSshTarget(
        spec,
        deps,
        opened.secrets,
        t,
      );
      try {
        await deps.ssh.waitReady(target, { attempts: 12, delayMs: WAIT_MS });
      } finally {
        await leave();
      }
      return "woken";
    } catch (e) {
      if (i >= 3) throw e;
      await deps.sleep(WAIT_MS);
    }
  }
}
