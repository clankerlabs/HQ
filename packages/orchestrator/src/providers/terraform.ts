import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { ActionNeededError } from "../shared/action-needed.ts";
import { sshSettings, type HostSpec } from "../schema/host.ts";
import { SSH_ADDRESS_PATTERN, secretName } from "../schema/refs.ts";
import { sharedMasker } from "./secrets/mask.ts";
import {
  execMachineName,
  sameIdentity,
  type ExecContext,
  type ExecIdentity,
  type ExecMachine,
} from "./machine/exec.ts";
import { readTerraformFolder } from "./terraform-folder.ts";
import {
  assertStateKept,
  assertVersion,
  programOf,
  readPlan,
  terraform,
  terraformEnv,
  terraformOutputs,
  type TerraformProcess,
  type TerraformResult,
  type TerraformRun,
} from "./terraform-run.ts";

/**
 * The Terraform folders of a host (`terraform` in its spec): one can declare the host's server
 * (`machine.provider: terraform`), and the outputs of any can be secrets (providers/secrets/terraform-outputs.ts).
 *
 * How a folder is run is terraform-run.ts; here the engine reads ONE output, the server's address. Two ways to
 * use it, and the spec says which:
 *
 *   - `apply: false` (the default): the engine only READS. Whoever runs `terraform apply` today keeps doing it,
 *     the login key is the owner's, and `host down` stops what HQ started and leaves the server alone.
 *   - `apply: true`: the folder is this host's. `host up` plans and applies it, handing the host's public key to
 *     one of its variables, and `host down` destroys it. A plan that would delete or replace anything is
 *     refused: that is run by a person, in Terraform, who has read it.
 */

/** What a run is made with: the exec context, whose recording runner tests replace with `runTerraform`. */
export interface TerraformContext extends ExecContext {
  runTerraform?: (p: TerraformProcess) => Promise<TerraformResult>;
}

type Machine = NonNullable<HostSpec["machine"]["terraform"]>;

function machineOf(spec: HostSpec): Machine {
  const block = spec.machine.terraform;
  if (spec.machine.provider !== "terraform" || !block)
    throw new Error(
      `host ${spec.id}: this is not a \`machine.provider: terraform\` host`,
    );
  return block;
}

/** One Terraform folder of a host spec, and what `terraform` is run with in it. */
export interface TerraformFolder {
  hostId: string;
  /** Its name under `terraform` in the spec. */
  name: string;
  block: HostSpec["terraform"][string];
  /** Where a relative `dir` starts: the host spec's own folder. */
  cwd: string;
  /** The values `block.env` names, by secret name. */
  secrets: Readonly<Record<string, string>>;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv | undefined;
  runTerraform?: TerraformContext["runTerraform"] | undefined;
}

/** The folder that declares the host's server. */
function folderOf(ctx: TerraformContext): TerraformFolder {
  const name = machineOf(ctx.spec).folder;
  return {
    hostId: ctx.spec.id,
    name,
    block: ctx.spec.terraform[name]!,
    cwd: ctx.cwd,
    secrets: ctx.secrets,
    log: ctx.log,
    env: ctx.env,
    runTerraform: ctx.runTerraform,
  };
}

/** What a workflow has to install before it runs a verb for this host: each program, at the version its folders pin. */
export function terraformPrograms(
  spec: HostSpec,
  cwd: string,
): { dir: string; command: string; version: string | null }[] {
  const found = new Map<
    string,
    { dir: string; command: string; version: string | null }
  >();
  for (const { dir } of Object.values(spec.terraform)) {
    const said = readTerraformFolder(path.resolve(cwd, dir));
    const command = said?.command ?? "terraform";
    const version = said?.version ?? null;
    found.set(`${command} ${version ?? dir}`, { dir, command, version });
  }
  return [...found.values()];
}

/** The folder as it is run, its secrets handed over and masked. */
function runOf(f: TerraformFolder): TerraformRun {
  const { block, hostId } = f;
  const own: Record<string, string> = {};
  for (const [name, ref] of Object.entries(block.env)) {
    const v = f.secrets[secretName(ref)];
    if (v === undefined || v === "")
      throw new Error(
        `host ${hostId}: \`terraform.${f.name}.env.${name}\` names ${ref}, which was not resolved before Terraform ran`,
      );
    own[name] = v;
  }
  sharedMasker.add(Object.values(own));
  if (block.workspace) own.TF_WORKSPACE = block.workspace;
  return {
    who: `host ${hostId}`,
    name: block.dir,
    from: "the host spec's own folder",
    dir: path.resolve(f.cwd, block.dir),
    env: terraformEnv(f.env ?? process.env, block.passEnv, own),
    log: f.log,
    spawn: f.runTerraform,
  };
}

const init = (r: TerraformRun, { block }: TerraformFolder) =>
  terraform(
    r,
    "init",
    "-input=false",
    "-no-color",
    ...block.backendConfig.map((c) => `-backend-config=${c}`),
  );

const valuesOf = async (r: TerraformRun): Promise<Record<string, unknown>> =>
  Object.fromEntries(
    Object.entries(await terraformOutputs(r)).map(([k, o]) => [k, o.value]),
  );

/** The outputs of a folder that is only read, whether or not anybody ran `init` in this checkout. */
export async function readTerraformOutputs(
  f: TerraformFolder,
): Promise<Record<string, unknown>> {
  const r = runOf(f);
  await assertVersion(r);
  // A checkout nobody ran `init` in does not know its backend yet.
  if (!fs.existsSync(path.join(r.dir, ".terraform"))) await init(r, f);
  return valuesOf(r);
}

/** The machine the folder's state names now, or undefined when its state holds no such output. */
async function held(ctx: TerraformContext): Promise<ExecMachine | undefined> {
  return machineIn(ctx, await valuesOf(runOf(folderOf(ctx))));
}

function machineIn(
  ctx: TerraformContext,
  outputs: Record<string, unknown>,
): ExecMachine | undefined {
  const block = machineOf(ctx.spec);
  const { dir } = folderOf(ctx).block;
  const output = outputs[block.addressOutput];
  // `null` and `""` are how a configuration says "no server now".
  if (output === undefined || output === null || output === "")
    return undefined;
  // A map holds several servers, each by its name.
  const servers = z.record(z.string(), z.unknown()).safeParse(output).data;
  const key = block.addressKey ?? ctx.spec.id;
  if (servers && block.apply)
    throw new ActionNeededError(
      `host ${ctx.spec.id}: the output \`${block.addressOutput}\` of ${dir} holds several servers, and \`apply: true\` is for a folder that belongs to one host: apply it yourself and drop \`apply\``,
    );
  if (servers && !(key in servers))
    throw new ActionNeededError(
      `host ${ctx.spec.id}: the output \`${block.addressOutput}\` of ${dir} names ${Object.keys(servers).join(", ") || "no server"}, and not \`${key}\`: add it there and apply, or say this host's name in it with \`machine.terraform.addressKey\``,
    );
  const value = servers ? servers[key] : output;
  if (value === null || value === "") return undefined;
  if (typeof value !== "string" || !SSH_ADDRESS_PATTERN.test(value))
    throw new ActionNeededError(
      `host ${ctx.spec.id}: the output \`${block.addressOutput}\` of ${dir} is not one host name or IP address${servers ? ` for \`${key}\`` : ""}: add an output that is, and name it in \`machine.terraform.addressOutput\``,
    );
  return {
    // Terraform's state is the record of the machine; the address is what tells one apart from the next.
    identity: {
      hostId: ctx.spec.id,
      name: execMachineName(ctx.spec),
      cloudId: value,
    },
    address: value,
    created: false,
  };
}

/** `-var` for each variable the engine sets: Terraform refuses one its files do not declare, by name. */
function varArgs(ctx: TerraformContext): string[] {
  const block = machineOf(ctx.spec);
  const publicKey = (
    ctx.secrets[secretName(sshSettings(ctx.spec).publicKey)] ?? ""
  ).trim();
  if (!publicKey)
    throw new Error(
      `host ${ctx.spec.id}: the host's public key was not resolved before Terraform ran: the configuration authorises it for the login`,
    );
  return Object.entries({
    ...block.variables,
    [block.sshKeyVariable]: publicKey,
  }).map(
    ([name, v]) =>
      `-var=${name}=${typeof v === "string" ? v : JSON.stringify(v)}`,
  );
}

/** Plan into a file only this user can read, look at what it would do, and apply exactly that plan. */
async function planAndApply(
  ctx: TerraformContext,
  mode: "up" | "destroy",
): Promise<void> {
  const r = runOf(folderOf(ctx));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hq-terraform-"));
  const file = path.join(tmp, "plan");
  try {
    await terraform(
      r,
      "plan",
      "-input=false",
      "-no-color",
      ...(mode === "destroy" ? ["-destroy"] : []),
      `-out=${file}`,
      ...varArgs(ctx),
    );
    if (mode === "up") {
      const gone = (await readPlan(r, file)).resource_changes
        .filter((c) => c.change.actions.includes("delete"))
        .map((c) => c.address);
      if (gone.length)
        throw new ActionNeededError(
          `host ${ctx.spec.id}: the plan of ${r.name} would delete or replace ${gone.join(", ")}, and \`host up\` deletes nothing; nothing was applied. Read the plan above and run \`${programOf(r).command} apply\` in that folder yourself if it is what you want`,
        );
    }
    await terraform(r, "apply", "-input=false", "-no-color", file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** `terraform init` and `validate`: the folder is a configuration, and its backend answers. Creates nothing. */
export async function terraformDoctor(
  ctx: TerraformContext,
): Promise<{ message?: string }> {
  const r = runOf(folderOf(ctx));
  await assertVersion(r);
  await init(r, folderOf(ctx));
  if (!machineOf(ctx.spec).apply)
    return { message: `${r.name} is read, never applied` };
  assertStateKept(r, ctx.env ?? process.env);
  await terraform(r, "validate", "-no-color");
  return {
    message: `${r.name} is valid, and \`host up\` applies it`,
  };
}

export async function terraformAcquire(
  ctx: TerraformContext,
): Promise<ExecMachine> {
  const block = machineOf(ctx.spec);
  const folder = folderOf(ctx);
  const { dir } = folder.block;
  const before = await held(ctx);
  if (block.apply) await planAndApply(ctx, "up");
  const now = block.apply ? await held(ctx) : before;
  if (!now)
    throw new ActionNeededError(
      block.apply
        ? `host ${ctx.spec.id}: ${dir} was applied and has no output \`${block.addressOutput}\`: add one that holds the server's address, or name yours in \`machine.terraform.addressOutput\``
        : `host ${ctx.spec.id}: the state of ${dir} holds no output \`${block.addressOutput}\`: run \`${programOf(runOf(folder)).command} apply\` there first, or name the output that holds the server's address in \`machine.terraform.addressOutput\``,
    );
  return {
    ...now,
    // A new address in HQ's own apply is a new server, whose ssh host key nobody has seen.
    created:
      block.apply && (!before || !sameIdentity(before.identity, now.identity)),
  };
}

export async function terraformResolve(
  ctx: TerraformContext,
): Promise<ExecMachine | undefined> {
  return machineIn(ctx, await readTerraformOutputs(folderOf(ctx)));
}

/** What `host down` gives back: the folder's machine when HQ applies the folder, nothing when it only reads it. */
export async function terraformList(
  ctx: TerraformContext,
): Promise<ExecIdentity[]> {
  if (!machineOf(ctx.spec).apply) return [];
  const machine = await terraformResolve(ctx);
  return machine ? [machine.identity] : [];
}

/** `terraform destroy` of the folder, once its state still names exactly the machine that was listed. */
export async function terraformRelease(
  ctx: TerraformContext,
  identity: ExecIdentity,
): Promise<void> {
  const { dir } = folderOf(ctx).block;
  const machine = machineOf(ctx.spec).apply
    ? await terraformResolve(ctx)
    : undefined;
  if (!machine || !sameIdentity(machine.identity, identity))
    throw new ActionNeededError(
      `host ${ctx.spec.id}: ${dir} does not hold the machine \`${identity.cloudId}\` (${machine ? `it holds \`${machine.identity.cloudId}\`` : "it holds none that HQ made"}): nothing was destroyed`,
    );
  await planAndApply(ctx, "destroy");
}
