import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { ActionNeededError } from "../shared/action-needed.ts";
import { lineBuffer } from "../shared/lines.ts";
import { INHERITED_ENV } from "./machine/exec.ts";
import { sharedMasker } from "./secrets/mask.ts";
import { readTerraformFolder } from "./terraform-folder.ts";

/**
 * One Terraform folder, run. The folder stays an ordinary Terraform folder: its files, its state and its backend
 * are Terraform's, and the engine keeps no copy of any of them. The program (`terraform` or `tofu`) and its
 * version are the ones the folder's files say (terraform-folder.ts). A host's folders (terraform.ts) and a
 * stage's (infra/terraform-driver.ts) are both run through here.
 *
 * What is never logged: the outputs, the state and the plan as JSON (`output -json`, `show -json`), which hold
 * sensitive values in the clear. The human output of `init`, `plan` and `apply` is shown, with the engine's
 * secrets masked.
 */
export interface TerraformRun {
  /** Whose folder it is, as its errors begin: `host dev-1`, `acme/staging`. */
  who: string;
  /** The folder as its owner wrote it. */
  name: string;
  /** What `name` is relative to, for the reader of an error. */
  from: string;
  /** The folder, absolute. */
  dir: string;
  /** All the program reads (`terraformEnv`). */
  env: Record<string, string>;
  log: (line: string) => void;
  /** The runner tests record with. */
  spawn?: ((p: TerraformProcess) => Promise<TerraformResult>) | undefined;
}

export interface TerraformProcess {
  command: string;
  args: string[];
  /** The Terraform folder. */
  cwd: string;
  env: Record<string, string>;
  /** Called with each line of standard error, and of standard output unless it is an answer (JSON). */
  onLine: (line: string) => void;
}

export type TerraformResult = { stdout: string; stderr: string } & (
  | { code: number | null }
  | { spawnError: NodeJS.ErrnoException }
);

/**
 * Run terraform once, with no shell. There is no deadline: Terraform's providers have their own, and killing
 * it while it applies loses the record of what it made. It shares this process's group, so a person's Ctrl-C
 * reaches it and it stops the way Terraform does, saving its state.
 */
export function spawnTerraform(p: TerraformProcess): Promise<TerraformResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(p.command, p.args, {
      cwd: p.cwd,
      env: p.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    const out = lineBuffer(p.onLine);
    const err = lineBuffer(p.onLine);
    const answers = p.args.includes("-json");
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
      if (!answers) out.push(c);
    });
    child.stderr.on("data", (c: string) => {
      stderr += c;
      err.push(c);
    });
    child.on("error", (spawnError: NodeJS.ErrnoException) =>
      resolve({ stdout, stderr, spawnError }),
    );
    child.on("close", (code) => {
      out.end();
      err.end();
      resolve({ stdout, stderr, code });
    });
  });
}

/**
 * What the program reads and nothing else: the machine's basics, the names `pass` lists and the values `own`
 * gives. Nobody is at a prompt, and no version check leaves the machine. The engine's own credentials are in
 * neither, so a provider never sees them.
 */
export function terraformEnv(
  source: NodeJS.ProcessEnv,
  pass: readonly string[],
  own: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...INHERITED_ENV, ...pass]) {
    const v = source[name];
    if (v !== undefined) env[name] = v;
  }
  return {
    ...env,
    ...own,
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
  };
}

/** The program the folder is written for, and the exact version it pins. */
export function programOf(
  r: Pick<TerraformRun, "who" | "name" | "from" | "dir">,
): {
  command: string;
  version?: string;
} {
  const said = readTerraformFolder(r.dir);
  if (!said)
    throw new ActionNeededError(
      `${r.who}: ${r.dir} holds no Terraform files (\`${r.name}\` is read from ${r.from})`,
    );
  return said;
}

/** Run one subcommand in the folder; its standard output, or the failure in Terraform's own words. */
export async function terraform(
  r: TerraformRun,
  ...args: string[]
): Promise<string> {
  const { command } = programOf(r);
  const result = await (r.spawn ?? spawnTerraform)({
    command,
    args,
    cwd: r.dir,
    env: r.env,
    onLine: (line) => {
      if (line.trim())
        r.log(`${command} ${args[0]}: ${sharedMasker.mask(line)}`);
    },
  });
  if ("spawnError" in result)
    throw new ActionNeededError(
      `${r.who}: \`${command}\` could not be started (${result.spawnError.message}): install it on the machine that runs hq`,
    );
  if (result.code !== 0)
    throw new ActionNeededError(
      `${r.who}: \`${command} ${args[0]}\` failed in ${r.dir} (exit ${result.code}): ${sharedMasker.mask(result.stderr).trim().slice(-2000) || "its output is above"}`,
    );
  return result.stdout;
}

const Version = z.looseObject({ terraform_version: z.string() });

/** A state written by a newer version cannot be read by an older one: the version the folder pins is the only one. */
export async function assertVersion(r: TerraformRun): Promise<void> {
  const { version, command } = programOf(r);
  if (!version) return;
  const found = Version.parse(
    JSON.parse(await terraform(r, "version", "-json")),
  ).terraform_version;
  if (found !== version)
    throw new ActionNeededError(
      `${r.who}: ${r.name} pins ${command} ${version}, and the one on this machine is ${found}: install ${version}`,
    );
}

const Outputs = z.record(
  z.string(),
  z.looseObject({ value: z.unknown(), sensitive: z.boolean().default(false) }),
);

/** Every output in the folder's state, by name. Sensitive values are in it: nobody logs what this returns. */
export async function terraformOutputs(
  r: TerraformRun,
): Promise<Record<string, { value: unknown; sensitive: boolean }>> {
  return Outputs.parse(
    JSON.parse(await terraform(r, "output", "-json", "-no-color")),
  );
}

const Change = z.looseObject({
  address: z.string(),
  type: z.string().default(""),
  change: z.looseObject({
    actions: z.array(z.string()),
    before: z.unknown().optional(),
    after: z.unknown().optional(),
    after_unknown: z.unknown().optional(),
    replace_paths: z.array(z.array(z.unknown())).default([]),
    importing: z.unknown().optional(),
  }),
});
export type TerraformChange = z.infer<typeof Change>;

const Plan = z.looseObject({
  resource_changes: z.array(Change).default([]),
  resource_drift: z.array(Change).default([]),
});

/** What a saved plan would do, and what its refresh found changed since the last apply. Holds sensitive values. */
export async function readPlan(
  r: TerraformRun,
  file: string,
): Promise<z.infer<typeof Plan>> {
  return Plan.parse(
    JSON.parse(await terraform(r, "show", "-json", "-no-color", file)),
  );
}

/** A state in a file beside the configuration is gone with a runner that is thrown away. */
export function assertStateKept(
  r: TerraformRun,
  source: NodeJS.ProcessEnv,
): void {
  if (
    source.GITHUB_ACTIONS !== "true" ||
    source.RUNNER_ENVIRONMENT === "self-hosted"
  )
    return;
  const recorded = path.join(
    path.resolve(r.dir, r.env.TF_DATA_DIR ?? ".terraform"),
    "terraform.tfstate",
  );
  const type = fs.existsSync(recorded)
    ? (
        JSON.parse(fs.readFileSync(recorded, "utf8")) as {
          backend?: { type?: string };
        }
      ).backend?.type
    : undefined;
  if (type === undefined || type === "local")
    throw new ActionNeededError(
      `${r.who}: ${r.name} keeps its Terraform state in a file, and a GitHub-hosted runner is thrown away after the run: give it a remote backend (\`backend "s3"\`, \`cloud\`, ...) or run this verb from your own machine`,
    );
}
