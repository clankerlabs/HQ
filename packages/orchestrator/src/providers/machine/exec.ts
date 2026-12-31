import { spawn } from "node:child_process";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { z } from "zod";
import { transition } from "@clankerlabs/common/core/lifecycle";
import type { HostSpec } from "../../schema/host.ts";
import { sshSettings } from "../../schema/host.ts";
import { SSH_ADDRESS_PATTERN, secretName } from "../../schema/refs.ts";
import { cloudNames } from "../../host/layout.ts";
import { sharedMasker } from "../secrets/mask.ts";
import type { ProviderContext } from "../context.ts";
import { execRunLifecycle } from "./exec-run-lifecycle.ts";

/**
 * `machine.provider: exec` — a machine the engine cannot declare, handed over by a program of yours.
 *
 * The program is named in the host spec (`machine.exec.command`, an argument list, never a shell line). The
 * engine runs it once per operation and speaks versioned JSON with it over standard input and output:
 *
 *   - stdin: exactly one request object;
 *   - stdout: exactly one response object;
 *   - stderr: diagnostics for the person running the verb (secret values are starred out);
 *   - a non-zero exit, or `{"error": "…"}`, is a failure of that operation.
 *
 * Five operations, protocol version 1 (docs/hosts.md#a-machine-a-program-hands-over):
 *
 *   doctor    read-only: can this program reach what it manages? Never creates or bills anything.
 *   acquire   the machine of this host, made if it does not exist. IDEMPOTENT on the host id: asked twice, it
 *             answers with the same machine and makes no second one. Returns the machine's identity and the
 *             address the engine logs in to.
 *   resolve   the machine of this host as it is now (its address may have changed), or `null` when there is none.
 *   release   remove the machine. The request names its FULL identity, exactly as `acquire` returned it, and
 *             the program refuses any other: a release is never "the machine called this".
 *   list      every machine the program holds, as an array (an empty one is `[]`, never absent or `null`).
 *
 * What the engine does with the answers: it never trusts a machine whose identity is not this host's (`hostId`
 * is the host's id, `name` is the host's `namePrefix`), never releases one it was not given, and logs in over
 * ssh with the host's own key pair, which the program must make acceptable for the login the engine names. The
 * rest of the converge (installing the container engine, the pods, the sign-in) is the `ssh` profile's, the
 * same as on a server you already had.
 */
export const EXEC_PROTOCOL_VERSION = 1;

const EXEC_OPERATIONS = [
  "doctor",
  "acquire",
  "resolve",
  "release",
  "list",
] as const;
export type ExecOperation = (typeof EXEC_OPERATIONS)[number];

/** What a program that hands over a machine is given of the environment: enough to find itself and reach the network, nothing else. */
export const INHERITED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TZ",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
] as const;

/** A program that answers with more than this is refused: an answer is a small JSON object. */
export const EXEC_MAX_OUTPUT_BYTES = 1024 * 1024;

/** The placeholder the host program declares as the server's address while no machine is held (a preview, a removal). */
export const NO_MACHINE_ADDRESS = "0.0.0.0";

const Text = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\x21-\x7e]+$/, "printable characters with no space");

/** What names ONE machine: the host it is for, its name, and the id the program's own system knows it by. */
const IdentitySchema = z.strictObject({
  hostId: Text,
  name: Text,
  cloudId: Text,
});
export type ExecIdentity = z.infer<typeof IdentitySchema>;

const SshSchema = z.strictObject({
  address: z
    .string()
    .regex(SSH_ADDRESS_PATTERN, "a host name or an IP address"),
});

const MachineSchema = z.looseObject({
  identity: IdentitySchema,
  ssh: SshSchema,
  created: z.boolean().optional(),
});

const Envelope = z.looseObject({
  protocolVersion: z.unknown().optional(),
  error: z.string().optional(),
});

export interface ExecMachine {
  identity: ExecIdentity;
  /** The address the engine logs in to, as the program says it is now. */
  address: string;
  /** `acquire` only: this answer made the machine (so its ssh host key is new and is recorded in place of any earlier). */
  created: boolean;
}

/** A refusal or a failure of the program behind `machine.exec`, naming the operation. */
export class ExecProviderError extends Error {
  readonly operation: ExecOperation;

  constructor(operation: ExecOperation, message: string) {
    super(`machine.exec ${operation}: ${message}`);
    this.operation = operation;

    this.name = "ExecProviderError";
  }
}

export interface ExecProcess {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  timeoutMs: number;
}

/** What a run of the program left (stdout and stderr), and how it ended: one of four, never two at once. */
export type ExecProcessResult = {
  stdout: string;
  stderr: string;
} & (
  | {
      end: "exited";
      /** `null` when a signal killed it from outside. */
      code: number | null;
    }
  /** It could not be started (no such file), with the system's words. */
  | { end: "spawn-failed"; spawnError: string }
  /** It did not answer by its deadline and was stopped. */
  | { end: "timed-out" }
  /** It wrote more than `EXEC_MAX_OUTPUT_BYTES` to standard output and was stopped. */
  | { end: "overflowed" }
);

/** Run one program once: stdin in, stdout and stderr out, killed at its deadline. No shell. */
export function spawnProgram(p: ExecProcess): Promise<ExecProcessResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let at: string = execRunLifecycle.initial;
    // The first event that ends the run wins: a later one is refused by the machine and ignored.
    const end = (
      event: "close" | "error" | "deadline" | "flood",
      detail?: { code?: number | null; spawnError?: string },
    ): void => {
      const moved = transition(execRunLifecycle, at, event);
      if (!moved.ok) return;
      at = moved.state;
      clearTimeout(timer);
      if (moved.effects.includes("kill-group")) {
        killGroup();
        // The deadline resolves the call itself: a descendant that keeps the pipes open cannot hold it past it.
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      }
      const kept = { stdout, stderr };
      switch (moved.state) {
        case "exited":
          return resolve({
            ...kept,
            end: "exited",
            code: detail?.code ?? null,
          });
        case "spawn-failed":
          return resolve({
            ...kept,
            end: "spawn-failed",
            spawnError: detail?.spawnError ?? "",
          });
        case "timed-out":
          return resolve({ ...kept, end: "timed-out" });
        case "overflowed":
          return resolve({ ...kept, end: "overflowed" });
        case "running":
          return;
        default: {
          const unreachable: never = moved.state;
          throw new Error(`exec_run: unhandled state ${String(unreachable)}`);
        }
      }
    };
    // Its own process group, so a wrapper script's children (a CLI that hangs) are stopped with it.
    const child = spawn(p.command, p.args, {
      cwd: p.cwd,
      env: p.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: true,
    });
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => end("deadline"), p.timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      if (stdout.length + c.length > EXEC_MAX_OUTPUT_BYTES) {
        end("flood");
        return;
      }
      stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      if (stderr.length < EXEC_MAX_OUTPUT_BYTES) stderr += c;
    });
    child.on("error", (e: NodeJS.ErrnoException) =>
      end("error", { spawnError: e.message }),
    );
    // A program that exits without reading its input closes the pipe: that is its answer, not ours.
    child.stdin.on("error", () => {});
    child.on("close", (code) => end("close", { code }));
    child.stdin.end(p.stdin);
  });
}

/** What every call to the program is made with. */
export interface ExecContext {
  spec: HostSpec;
  /** Runner-resolved secret values by name: the `machine.exec.env` ones, and the host's public key. */
  secrets: Readonly<Record<string, string>>;
  /** Where a relative program path starts: the host spec's own folder. */
  cwd: string;
  log: (line: string) => void;
  /** Tests bind a recording runner; the default runs the real program. */
  run?: (p: ExecProcess) => Promise<ExecProcessResult>;
  env?: NodeJS.ProcessEnv;
}

function execBlock(spec: HostSpec) {
  const block = spec.machine.exec;
  if (spec.machine.provider !== "exec" || !block)
    throw new Error(
      `host ${spec.id}: this is not a \`machine.provider: exec\` host`,
    );
  return block;
}

/** The name the program is asked to give the machine: the host's own cloud name (`namePrefix`). */
export function execMachineName(spec: HostSpec): string {
  return cloudNames(spec).server;
}

/** The program's argument list as it is run: a relative path is the spec's folder's, a bare name is looked up on PATH. */
export function execCommandLine(
  spec: HostSpec,
  cwd: string,
): { command: string; args: string[] } {
  const [first, ...args] = execBlock(spec).command;
  const command =
    first!.includes("/") && !path.isAbsolute(first!)
      ? path.resolve(cwd, first!)
      : first!;
  return { command, args };
}

function childEnv(
  ctx: ExecContext,
  block: NonNullable<HostSpec["machine"]["exec"]>,
): Record<string, string> {
  const source = ctx.env ?? process.env;
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const v = source[name];
    if (v !== undefined) env[name] = v;
  }
  for (const [name, ref] of Object.entries(block.env)) {
    const v = ctx.secrets[secretName(ref)];
    if (v === undefined || v === "")
      throw new Error(
        `host ${ctx.spec.id}: \`machine.exec.env.${name}\` names ${ref}, which was not resolved before the program ran`,
      );
    env[name] = v;
  }
  return env;
}

async function call(
  ctx: ExecContext,
  operation: ExecOperation,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const block = execBlock(ctx.spec);
  const { command, args } = execCommandLine(ctx.spec, ctx.cwd);
  const request = {
    protocolVersion: EXEC_PROTOCOL_VERSION,
    operation,
    host: { id: ctx.spec.id, namePrefix: ctx.spec.namePrefix },
    config: block.settings,
    ...body,
  };
  const env = childEnv(ctx, block);
  sharedMasker.add(
    Object.values(block.env).map((r) => ctx.secrets[secretName(r)]),
  );
  const run = ctx.run ?? spawnProgram;
  const result = await run({
    command,
    args,
    cwd: ctx.cwd,
    env,
    stdin: JSON.stringify(request),
    timeoutMs: block.timeoutSeconds * 1000,
  });
  for (const line of sharedMasker.mask(result.stderr).split("\n"))
    if (line.trim()) ctx.log(`exec ${operation}: ${line}`);
  switch (result.end) {
    case "spawn-failed":
      throw new ExecProviderError(
        operation,
        `${command} could not be started (${result.spawnError}); \`machine.exec.command\` is an argument list, the program first`,
      );
    case "timed-out":
      throw new ExecProviderError(
        operation,
        `${path.basename(command)} did not answer in ${block.timeoutSeconds} s (\`machine.exec.timeoutSeconds\`) and was stopped`,
      );
    case "overflowed":
      throw new ExecProviderError(
        operation,
        `${path.basename(command)} wrote more than ${EXEC_MAX_OUTPUT_BYTES} bytes: an answer is one small JSON object`,
      );
    case "exited":
      break;
    default: {
      const unreachable: never = result;
      throw new Error(
        `machine.exec: unhandled end ${JSON.stringify(unreachable)}`,
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    // A failing program often prints nothing parseable; its stderr is the reason.
    if (result.code !== 0)
      throw new ExecProviderError(
        operation,
        `${path.basename(command)} exited ${result.code}`,
      );
    throw new ExecProviderError(
      operation,
      `${path.basename(command)} did not answer with one JSON object on standard output`,
    );
  }
  const envelope = Envelope.safeParse(parsed);
  if (!envelope.success)
    throw new ExecProviderError(
      operation,
      "the answer is not a JSON object (one object on standard output, nothing else)",
    );
  if (envelope.data.error !== undefined)
    throw new ExecProviderError(
      operation,
      sharedMasker.mask(envelope.data.error),
    );
  if (result.code !== 0)
    throw new ExecProviderError(
      operation,
      `${path.basename(command)} exited ${result.code}`,
    );
  if (envelope.data.protocolVersion !== EXEC_PROTOCOL_VERSION)
    throw new ExecProviderError(
      operation,
      `the answer says protocol version ${String(envelope.data.protocolVersion)}, and this engine speaks ${EXEC_PROTOCOL_VERSION}`,
    );
  return envelope.data;
}

function parseMachine(
  ctx: ExecContext,
  operation: ExecOperation,
  raw: unknown,
): ExecMachine {
  const m = MachineSchema.safeParse(raw);
  if (!m.success)
    throw new ExecProviderError(
      operation,
      `the machine in the answer is not \`{ identity: { hostId, name, cloudId }, ssh: { address } }\` (${m.error.issues[0]?.path.join(".") || "answer"}: ${m.error.issues[0]?.message})`,
    );
  const { identity } = m.data;
  assertIsThisHosts(ctx.spec, identity, operation);
  return {
    identity,
    address: m.data.ssh.address,
    created: m.data.created === true,
  };
}

/** A machine that is not this host's is never used, listed as its own or released. */
function assertIsThisHosts(
  spec: HostSpec,
  identity: ExecIdentity,
  operation: ExecOperation,
): void {
  if (identity.hostId !== spec.id)
    throw new ExecProviderError(
      operation,
      `the machine is for host \`${identity.hostId}\`, not for \`${spec.id}\`: the engine uses and releases only its own host's machine`,
    );
  if (identity.name !== execMachineName(spec))
    throw new ExecProviderError(
      operation,
      `the machine is named \`${identity.name}\`, and host \`${spec.id}\`'s is \`${execMachineName(spec)}\` (its \`namePrefix\`)`,
    );
}

export function sameIdentity(a: ExecIdentity, b: ExecIdentity): boolean {
  return a.hostId === b.hostId && a.name === b.name && a.cloudId === b.cloudId;
}

/** `doctor`: read-only. The program's own words, when it has any. */
export async function execDoctor(
  ctx: ExecContext,
): Promise<{ message?: string }> {
  const r = await call(ctx, "doctor", {});
  return typeof r.message === "string"
    ? { message: sharedMasker.mask(r.message) }
    : {};
}

/** `acquire`: this host's machine, made if there is none. Idempotent on the host id. */
export async function execAcquire(ctx: ExecContext): Promise<ExecMachine> {
  const publicKey = (
    ctx.secrets[secretName(sshSettings(ctx.spec).publicKey)] ?? ""
  ).trim();
  if (!publicKey)
    throw new Error(
      `host ${ctx.spec.id}: the host's public key was not resolved before \`acquire\`: the program authorises it for the login`,
    );
  const r = await call(ctx, "acquire", {
    desired: {
      hostId: ctx.spec.id,
      name: execMachineName(ctx.spec),
      ssh: {
        user: ctx.spec.transport.ssh?.user ?? "root",
        publicKey,
      },
    },
  });
  if (r.machine === null || r.machine === undefined)
    throw new ExecProviderError("acquire", "the answer holds no `machine`");
  return parseMachine(ctx, "acquire", r.machine);
}

/**
 * `resolve`: this host's machine as it is now, or undefined when the program holds none. With `expected` the
 * answer must be exactly that machine (the whole identity), or it is refused.
 */
export async function execResolve(
  ctx: ExecContext,
  expected?: ExecIdentity,
): Promise<ExecMachine | undefined> {
  const r = await call(ctx, "resolve", {
    desired: { hostId: ctx.spec.id, name: execMachineName(ctx.spec) },
    ...(expected ? { expected } : {}),
  });
  if (r.machine === null) return undefined;
  if (r.machine === undefined)
    throw new ExecProviderError(
      "resolve",
      "the answer holds no `machine` (`null` says there is none)",
    );
  const m = parseMachine(ctx, "resolve", r.machine);
  if (expected && !sameIdentity(m.identity, expected))
    throw new ExecProviderError(
      "resolve",
      `asked for machine \`${expected.cloudId}\`, the answer is \`${m.identity.cloudId}\``,
    );
  return m;
}

/** `list`: every machine of THIS host that the program holds. Other hosts' machines are not this engine's and are left out. */
export async function execList(ctx: ExecContext): Promise<ExecIdentity[]> {
  const r = await call(ctx, "list", {});
  if (!Array.isArray(r.machines))
    throw new ExecProviderError(
      "list",
      "`machines` must be an array (an empty inventory is `[]`, never missing or `null`: an answer that proves nothing cannot prove a machine is gone)",
    );
  const all = r.machines.map((row, i) => {
    const m = z.looseObject({ identity: IdentitySchema }).safeParse(row);
    if (!m.success)
      throw new ExecProviderError(
        "list",
        `machines[${i}] has no complete \`identity: { hostId, name, cloudId }\``,
      );
    return m.data.identity;
  });
  return all.filter((id) => id.hostId === ctx.spec.id);
}

/**
 * `release`: remove one machine, named by its FULL identity. Refused here, before the program is run, when the
 * identity is not this host's; refused by the program when it is not the machine it holds under that identity;
 * and the answer must name the same identity back, so a program that released something else is caught.
 */
export async function execRelease(
  ctx: ExecContext,
  identity: ExecIdentity,
): Promise<void> {
  const full = IdentitySchema.safeParse(identity);
  if (!full.success)
    throw new ExecProviderError(
      "release",
      "a release names the machine's full identity (`hostId`, `name` and `cloudId`), exactly as `acquire` gave it",
    );
  assertIsThisHosts(ctx.spec, full.data, "release");
  const r = await call(ctx, "release", { identity: full.data });
  const echoed = IdentitySchema.safeParse(r.identity);
  if (
    r.released !== true ||
    !echoed.success ||
    !sameIdentity(echoed.data, full.data)
  )
    throw new ExecProviderError(
      "release",
      `the answer does not say \`released: true\` for exactly \`${full.data.cloudId}\``,
    );
}

/**
 * What the host program declares for a machine it did not make: the address the program last gave, and no
 * resource (the engine owns nothing of the machine, so a removal of the stack cannot delete it).
 */
export function declareHandedOverHost(ctx: ProviderContext): {
  serverIp: pulumi.Output<string>;
} {
  return {
    serverIp: pulumi.output(ctx.machine?.address ?? NO_MACHINE_ADDRESS),
  };
}
