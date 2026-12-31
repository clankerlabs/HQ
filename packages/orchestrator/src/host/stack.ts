import { engineModule } from "../infra/workdir.ts";
import { checkStackOutputs, describeVerdict } from "../app/outputs-gate.ts";
import type { ProgramOptions } from "../providers/context.ts";
import {
  CUSTOM_NAME_PREFIX,
  customModules,
  resolveModule,
  specDirOf,
  usesCustomProvider,
} from "../providers/custom.ts";
import { dnsProvider } from "../providers/dns/index.ts";
import { ingressProvider } from "../providers/ingress/index.ts";
import type { ExecContext, ExecMachine } from "../providers/machine/exec.ts";
import { machineProvider } from "../providers/machine/index.ts";
import { programEnv, splitProgramEnv } from "../providers/program-env.ts";
import type { SecretsProvider } from "../providers/secrets/types.ts";
import type { StateBackend } from "../providers/state/types.ts";
import {
  assertRuntimeRunnable,
  composeHostFacts,
  declaresComposeRuntime,
} from "../runtime/compose/host-spec.ts";
import { composeHostNames } from "../runtime/compose/names.ts";
import type { HostSpec } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import type { ExportedResource, HostEngineDeps, StackHandle } from "./deps.ts";
import { assertNoDnsDeletions, type Step } from "./dns-gate.ts";
import { logicalNames, programLogicalNames } from "./layout.ts";
import {
  hostSecretNames,
  optionalHostSecretNames,
  resolveHostSecrets,
  secretsProvider,
} from "./secrets.ts";
import { openState } from "./state.ts";

export interface OpenedStack {
  /** A handed-over machine (`exec`, `terraform`): the one held for this host now; absent when there is none. */
  machine?: ExecMachine;
  stack: StackHandle;
  state: StateBackend;
  secrets: Record<string, string>;
  provider: SecretsProvider;
  /** The checkpoint as read at open (what `assertStackOwned` checked). */
  exported: { resources: ExportedResource[] };
}

/**
 * What the holder of a handed-over machine (providers/machine/hand-over.ts) is called with: the spec's own
 * folder for a relative path, the secrets this run resolved (its `env` and the public key).
 */
export function execContextOf(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Readonly<Record<string, string>>,
): ExecContext {
  return {
    spec,
    secrets,
    cwd: specDirOf(spec, deps.root),
    log: deps.log,
  };
}

/**
 * The machine of a host that is handed over, asked for before the host's program runs and before any verb
 * that reaches it. `host up` (`acquire`) makes it, after the holder's own `doctor` has said it can reach what
 * it manages; every other verb reads it as it is now (`resolve`), because its address can change, and a
 * machine it does not hold is none: nothing here creates one. Nothing for any other machine.
 */
async function settleMachine(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Readonly<Record<string, string>>,
  acquire: boolean,
): Promise<ExecMachine | undefined> {
  const { handOver } = machineProvider(spec);
  if (!handOver) return undefined;
  const ctx = execContextOf(spec, deps, secrets);
  if (!acquire) {
    const found = await handOver.resolve(ctx);
    if (!found)
      deps.log(
        `host ${spec.id}: ${handOver.holder} holds no machine for this host (${handOver.whenNone})`,
      );
    return found;
  }
  const ready = await handOver.doctor(ctx);
  deps.log(
    `host ${spec.id}: ${handOver.holder} is ready${ready.message ? `: ${ready.message}` : ""}`,
  );
  const machine = await handOver.acquire(ctx);
  deps.log(
    `host ${spec.id}: machine ${machine.identity.cloudId} at ${machine.address}${machine.created ? " (made by this call)" : ""}`,
  );
  return machine;
}

export async function openHostStack(
  spec: HostSpec,
  deps: HostEngineDeps,
  // `acquire` is `host up` alone and is never part of the program's input.
  { acquire, ...options }: ProgramOptions & { acquire?: boolean } = {},
): Promise<OpenedStack> {
  assertRuntimeRunnable(spec);
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  const secrets = await resolveHostSecrets(provider, spec, deps.log);
  const machine = await settleMachine(spec, deps, secrets, acquire === true);

  const zoneIds = await dnsProvider(spec).resolveZones(
    spec,
    secrets,
    deps.fetch,
  );

  // The state's home and the program's resources share one child environment;
  // where they need one variable with different values the home keeps it and
  // the resource value travels in the program's secrets (providers/program-env.ts).
  const split = splitProgramEnv(
    spec.id,
    programEnv(spec, secrets),
    state.env(),
  );
  const envVars = split.envVars;
  // Whatever hands the machine over is called with its own credential; the stack's program is given only what
  // another part of the host reads too (one cloud token may serve both).
  const { handOver, preflightSecrets } = machineProvider(spec);
  const shared = handOver
    ? hostSecretNames(handOver.withoutEnv(spec)).concat(
        optionalHostSecretNames(handOver.withoutEnv(spec)),
      )
    : [];
  const holderOnly = new Set(
    (handOver ? preflightSecrets(spec) : [])
      .flatMap((s) => (s.ref ? [secretName(s.ref)] : []))
      .filter((n) => !shared.includes(n)),
  );
  const entrySecrets: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(secrets).filter(([n]) => !holderOnly.has(n)),
    ),
    ...split.secrets,
  };
  const stack = await deps.automation.open({
    envVars,
    entry: {
      app: state.app,
      stage: state.stage,
      state,
      module: engineModule("../infra/host-entry.ts"),
      exportName: "orchestratorHost",
      // The owner's own provider modules and the packages they use.
      ...(usesCustomProvider(spec)
        ? {
            providers: spec.providers,
            bundles: Object.fromEntries(
              Object.entries(customModules(spec)).map(([kind, module]) => [
                kind,
                resolveModule(module, specDirOf(spec, deps.root)),
              ]),
            ),
          }
        : {}),
      // Programmatic options only: the optional names are a resolver concern,
      // so they never reach the input file on disk.
      input: {
        spec,
        zoneIds,
        options,
        ...(declaresComposeRuntime(spec)
          ? { composeHost: composeHostFacts(spec) }
          : {}),
        ...(machine ? { machine: { address: machine.address } } : {}),
      },
      secrets: entrySecrets,
    },
  });
  const exported = await stack.export();
  assertStackOwned(spec, state.stackName, exported);
  return {
    // The state keeps the address of the last apply; its holder says where the machine is now.
    stack: handOver ? withMachineAddress(stack, machine) : stack,
    state,
    secrets,
    provider,
    exported,
    ...(machine ? { machine } : {}),
  };
}

/**
 * The state's outputs of a host whose machine is handed over, with `serverIp` as its holder says it is
 * now: for the verbs that read the checkpoint and never open the host's program (`host diagnostics`, `host trust`).
 */
export async function outputsWithMachine(
  spec: HostSpec,
  deps: HostEngineDeps,
  provider: SecretsProvider,
  outputs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const seam = machineProvider(spec);
  if (!seam.handOver) return outputs;
  const names = seam
    .preflightSecrets(spec)
    .flatMap((s) => (s.ref ? [secretName(s.ref)] : []));
  const found = await settleMachine(
    spec,
    deps,
    names.length ? await provider.resolve(names) : {},
    false,
  );
  return { ...outputs, serverIp: found?.address ?? "" };
}

/** The stack as the verbs read it: its `serverIp` is the machine's address as its holder says it is now, empty when it holds none. */
function withMachineAddress(
  stack: StackHandle,
  machine: ExecMachine | undefined,
): StackHandle {
  return {
    ...stack,
    outputs: async () => ({
      ...(await stack.outputs()),
      serverIp: machine?.address ?? "",
    }),
  };
}

/** What every stack carries regardless of program: the stack itself and its providers. */
export const isInfrastructure = (type: string): boolean =>
  /^pulumi:(pulumi:Stack|providers:)/.test(type);

/** Before the address of a resource a Terraform folder holds: a key in it may hold any text (`web["a::b"]`). */
export const TERRAFORM_URN = "terraform::";

/** The logical name is the URN's last `::` segment (`urn:pulumi:<stack>::<project>::<type>::<name>`), or the whole Terraform address. */
export function urnLogicalName(urn: string): string {
  if (urn.startsWith(TERRAFORM_URN)) return urn.slice(TERRAFORM_URN.length);
  return urn.slice(urn.lastIndexOf("::") + 2);
}

/**
 * REFUSE a stack this program did not build. A `host up` / `plan host` /
 * `host converge` / `host down` against a checkpoint some other program wrote
 * would preview replacing (or destroy) a running host under everyone's
 * containers. The test is structural rather than by name: every resource in
 * the export must be one of the logical names `layout.ts` would declare for
 * this spec (the stack and provider resources excepted). An empty stack — a
 * fresh `stack init` — passes; a stack holding a `hcloud:index/server:Server`
 * under a foreign logical name does not.
 */
export function assertStackOwned(
  spec: HostSpec,
  stackName: string,
  exported: { resources: ExportedResource[] },
): void {
  // The program's names, and the runtime's where the host's stack declares it (runtime/compose/).
  const ours = new Set([
    ...programLogicalNames(spec),
    ...composeHostNames(spec),
  ]);
  // A spec with a provider module of the owner's may hold what that module
  // named `custom-…`; no other spec may.
  const custom = usesCustomProvider(spec);
  const foreign = exported.resources.filter((r) => {
    if (isInfrastructure(r.type)) return false;
    const name = urnLogicalName(r.urn);
    return !ours.has(name) && !(custom && name.startsWith(CUSTOM_NAME_PREFIX));
  });
  if (foreign.length === 0) return;
  const examples = foreign
    .slice(0, 3)
    .map((r) => `${r.type} \`${urnLogicalName(r.urn)}\``)
    .join(", ");
  throw new Error(
    `stack ${stackName} holds ${foreign.length} resource(s) this program did not create (e.g. ${examples}); ` +
      `this is another program's checkpoint. The factory builds host ${spec.id} fresh and never adopts one.`,
  );
}

/** Preview + the DNS gate. Returns the steps for the caller's summary. */
export async function gatedPreview(
  stack: StackHandle,
  deps: HostEngineDeps,
): Promise<Step[]> {
  const { steps } = await stack.preview();
  const gate = assertNoDnsDeletions({
    steps,
    allowDeletion: deps.env.ALLOW_DNS_DELETION,
  });
  for (const l of gate.lines) deps.log(l);
  if (!gate.ok) throw new Error(`DNS gate refused: ${gate.reason}`);
  return steps;
}

export interface ConvergeTarget {
  serverIp: string;
  tunnelId?: string | undefined;
}

export function targetFromOutputs(
  spec: HostSpec,
  outputs: Record<string, unknown>,
): ConvergeTarget {
  const serverIp =
    machineProvider(spec).staticAddress(spec) ?? outputs.serverIp;
  if (typeof serverIp !== "string" || serverIp === "" || serverIp === "0.0.0.0")
    throw new Error(
      `stack output serverIp is empty — did \`host up\` succeed?`,
    );
  const tunnelId = outputs.tunnelId;
  if (
    ingressProvider(spec).requiresTunnelId &&
    (typeof tunnelId !== "string" || tunnelId === "")
  )
    throw new Error(
      `stack output tunnelId is empty but ingress is ${spec.ingress.provider}`,
    );
  return { serverIp, ...(typeof tunnelId === "string" ? { tunnelId } : {}) };
}

/**
 * Does this apply CREATE or REPLACE the host's server? Then the key recorded for
 * the old one is void: the run records the new server's key in its place
 * (the only way a recorded key is replaced without `host trust`, and only
 * by a server this engine is itself creating).
 */
export function createsOrReplacesServer(steps: readonly Step[]): boolean {
  const server = logicalNames().server;
  return steps.some(
    ([op, , urn]) =>
      urnLogicalName(urn) === server &&
      (op === "create" || op === "replace" || op === "create-replacement"),
  );
}

/** Does the checkpoint hold this program's server resource? */
export function hasServer(exported: {
  resources: ExportedResource[];
}): boolean {
  const server = logicalNames().server;
  return exported.resources.some((r) => urnLogicalName(r.urn) === server);
}

export function assertOutputKeys(outputs: Record<string, unknown>): void {
  // The same check the reusable workflow re-runs over the CLI's view of the
  // stack after every verb (scripts/no-secret-outputs.ts) — one allow-list,
  // two readers.
  const refusal = describeVerdict(checkStackOutputs(outputs));
  if (refusal)
    throw new Error(
      `stack outputs refused: ${refusal} — no-secret-outputs.test.ts pins the allow-list`,
    );
}
