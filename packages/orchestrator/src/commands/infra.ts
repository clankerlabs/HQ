import * as fs from "node:fs";
import * as path from "node:path";
import {
  classifyStage,
  describeTerraform,
  isPreviewStage,
  previewStageName,
  type AppDefinition,
} from "../app/app.ts";
import { engineRangeProblem } from "../replica/engine-range.ts";
import { parseFleetText } from "../fleet/read.ts";
import { urnLogicalName } from "../host/stack.ts";
import { phase } from "../host/phase.ts";
import { toolkitVersion } from "../init/init.ts";
import { programOf } from "../providers/terraform-run.ts";
import { maskInCi } from "../providers/secrets/types.ts";
import type { FleetPolicy } from "../schema/fleet.ts";
import { readStdin } from "./shared.ts";
import { commaList, flagString, type VerbContext } from "./context.ts";
import {
  detectDrift,
  renderDrift,
  renderDriftSummary,
} from "../infra/drift.ts";
import { writeEnvFile, writeSecretFile } from "../infra/env-file.ts";
import { infraPlanLifecycle } from "../infra/infra-lifecycle.ts";
import { encodeSecretName } from "../infra/names.ts";
import { planDigest, planStepLine } from "../infra/plan-digest.ts";
import { assertNoSecretOutputs, renderViolations } from "../infra/policy.ts";
import { listPreviews, renderPreviews } from "../infra/previews.ts";
import {
  diffWithPolicy,
  loadDefinition,
  openRepoInfra,
  programEnv,
  repoRootOf,
  type RepoInfra,
} from "../infra/repo.ts";
import { RemovalRefusedError, removeStage } from "../infra/remove.ts";
import { preflightSecrets } from "../infra/secrets-schema.ts";
import { storedSecret } from "../infra/secrets.ts";
import { STATE_TOKEN_ENV, assertStateAccount } from "../infra/state.ts";
import { accountObjects } from "../infra/state.ts";
import { buildStaticContract } from "../infra/static-contract.ts";
import { renderTokenCheck, tokenCheck } from "../infra/token-check.ts";
import {
  inspectWorkers,
  renderWorkerInspection,
} from "../infra/worker-inspect.ts";

/**
 * The `infra` verbs: a repository's own environments, declared in its
 * `orchestrator.config.ts` and run one stage at a time. Each takes the CLI's
 * context; the seams it needs (the HTTP client, the clock, the program's
 * runner) are the `Io`'s, so a test runs them with fakes and no network.
 */

/** `--config` and `--stage`, which nearly every infra verb needs; `null` when one is missing (reported). */
function configStage(
  ctx: VerbContext,
  key: string,
): { config: string; stage: string } | null {
  const config = flagString(ctx.flags, "config");
  const stage = flagString(ctx.flags, "stage");
  if (!config || !stage) {
    ctx.io.err(
      `error: ${key} needs --config <orchestrator.config.ts> --stage <stage>`,
    );
    return null;
  }
  return { config, stage };
}

export async function infraTokenCheckVerb(ctx: VerbContext): Promise<number> {
  const a = configStage(ctx, "infra token-check");
  if (!a) return 2;
  const { io } = ctx;
  const def = await loadDefinition(path.resolve(a.config));
  const outside = engineRangeProblem(
    def.engine,
    `${a.config}: \`engine\``,
    io.env,
  );
  if (outside) throw new Error(outside);
  // The stage must be one the config knows (a listed stage or a preview's name).
  classifyStage(def, a.stage);
  const token = io.env[STATE_TOKEN_ENV];
  if (!token) {
    io.err(`error: ${STATE_TOKEN_ENV} is not set (the credential to check)`);
    return 2;
  }
  maskInCi([token]);
  const report = await tokenCheck({
    app: def.name,
    stage: a.stage,
    declared: def.state?.accountId,
    runner: io.env.ORCHESTRATOR_STATE_ACCOUNT,
    token,
    objects: (accountId) => accountObjects(accountId, token, io.fetch),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  if (ctx.flags.json === true) io.out(`${JSON.stringify(report)}\n`);
  else for (const l of renderTokenCheck(report)) io.out(l);
  return report.ok ? 0 : 1;
}

/**
 * `infra worker inspect`: read-only. The account id and the Cloudflare token are
 * values the stage already stores (their names are flags, defaulting to the
 * names the family's repositories use); the answer is names and tags only.
 */
export async function infraWorkerInspectVerb(
  ctx: VerbContext,
): Promise<number> {
  const where = configStage(ctx, "infra worker");
  if (!where) return 2;
  const { flags, io } = ctx;
  const json = flags.json === true;
  const accountSecret =
    flagString(flags, "account-secret") ?? "cloudflareAccountId";
  const tokenSecret = flagString(flags, "token-secret") ?? "cloudflareApiToken";
  const infra = await openRepoInfra({
    config: path.resolve(where.config),
    stage: where.stage,
    env: io.env,
    log: (l) => (json ? io.err(l) : io.out(l)),
    ...(io.infra ? { io: io.infra } : {}),
  });
  const held = await infra.secretsEnv();
  const token = held[tokenSecret];
  if (!token) {
    io.err(
      `error: ${tokenSecret} is not stored for ${infra.definition.name}/${where.stage} (the Cloudflare token to read the Workers with; --token-secret names another)`,
    );
    return 1;
  }
  maskInCi([token]);
  const account = flagString(flags, "account") ?? held[accountSecret];
  if (!account) {
    io.err(
      `error: ${accountSecret} is not stored for ${infra.definition.name}/${where.stage} (the account to read; pass --account <id> or --account-secret <name>)`,
    );
    return 1;
  }
  const report = await inspectWorkers({
    accountId: account,
    token,
    only: commaList(flags.only),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  if (json) io.out(`${JSON.stringify(report)}\n`);
  else for (const l of renderWorkerInspection(report)) io.out(l);
  // A requested script the account does not hold is a typo until proven otherwise.
  return report.missing.length ? 1 : 0;
}

export async function infraPreviewsVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const configFlag = flagString(flags, "config");
  if (!configFlag) {
    io.err("error: infra previews needs --config <orchestrator.config.ts>");
    return 2;
  }
  const a = {
    expired: flags.expired === true,
    remove: flags.remove === true,
    yes: flags.yes === true,
    json: flags.json === true,
  };
  const config = path.resolve(configFlag);
  const def = await loadDefinition(config);
  const outside = engineRangeProblem(
    def.engine,
    `${configFlag}: \`engine\``,
    io.env,
  );
  if (outside) throw new Error(outside);
  const token = io.env[STATE_TOKEN_ENV];
  if (!token) {
    io.err(
      `error: ${STATE_TOKEN_ENV} is not set (the credential that opens the state)`,
    );
    return 2;
  }
  maskInCi([token]);
  if (a.remove && !a.yes) {
    io.err(
      "error: --remove deletes the expired preview stages; pass --yes to confirm (without --remove this only lists)",
    );
    return 2;
  }
  const account = assertStateAccount(
    def.name,
    def.state?.accountId,
    io.env.ORCHESTRATOR_STATE_ACCOUNT,
  );
  const report = await listPreviews(
    def,
    accountObjects(account, token, io.fetch),
    account,
    (io.now ?? (() => new Date()))(),
  );
  const expired = report.previews.filter((p) => p.expired);
  const removed: string[] = [];
  const failed: { stage: string; error: string }[] = [];
  if (a.remove) {
    for (const p of expired) {
      try {
        // The same decision again, at the moment of removal: only a preview, never protected.
        if (!isPreviewStage(def, p.stage))
          throw new Error(`${p.stage} is not a preview stage`);
        const infra = await openRepoInfra({
          config,
          stage: p.stage,
          env: io.env,
          log: (l) => {
            if (!a.json) io.out(l);
          },
          ...(io.infra ? { io: io.infra } : {}),
          ...(io.fetch ? { fetch: io.fetch } : {}),
        });
        try {
          const line = await removeStage(
            infra,
            {},
            {
              env: io.env,
              ...(io.fetch ? { fetch: io.fetch } : {}),
              log: (l) => {
                if (!a.json) io.out(l);
              },
            },
          );
          if (!a.json) io.out(line);
          removed.push(p.stage);
        } finally {
          infra.driver.close();
        }
      } catch (e) {
        failed.push({ stage: p.stage, error: (e as Error).message });
      }
    }
  }
  if (a.json)
    io.out(
      `${JSON.stringify({
        ...report,
        previews: a.expired ? expired : report.previews,
        removed,
        failed,
      })}\n`,
    );
  else {
    for (const l of renderPreviews(report, { expiredOnly: a.expired }))
      io.out(l);
    if (a.remove)
      io.out(
        `removed ${removed.length} expired preview(s)${removed.length ? `: ${removed.join(", ")}` : ""}`,
      );
  }
  for (const f of failed) io.err(`error: removing ${f.stage}: ${f.error}`);
  return failed.length ? 1 : 0;
}

/**
 * `orchestrator infra unlock`: clear the stage's state lock, which a killed run
 * leaves behind and every later command then fails on. The lock exists so two
 * runs never write one stage's state at once, so the verb needs a typed
 * confirmation, the way `infra remove` does in the workflow: `--yes`, or
 * `--confirm "unlock <stage>"` (exactly). It reads and writes no resource and
 * never takes a stage down; it only lets the next command start.
 */
export async function infraUnlockVerb(ctx: VerbContext): Promise<number> {
  const a = configStage(ctx, "infra unlock");
  if (!a) return 2;
  const { io } = ctx;
  const confirm = flagString(ctx.flags, "confirm");
  const typed = `unlock ${a.stage}`;
  if (ctx.flags.yes !== true && confirm !== typed) {
    io.err(
      `error: infra unlock clears ${a.stage}'s state lock, which protects the stage from two runs at once; confirm that no run is using it with --yes, or --confirm '${typed}'${confirm !== undefined ? ` (got '${confirm}')` : ""}`,
    );
    return 2;
  }
  const infra = await openRepoInfra({
    config: path.resolve(a.config),
    stage: a.stage,
    env: io.env,
    log: (l) => io.out(l),
    ...(io.infra ? { io: io.infra } : {}),
    ...(io.now ? { now: io.now } : {}),
  });
  try {
    await infra.driver.unlock();
  } catch (e) {
    io.err(`error: ${(e as Error).message}`);
    return 1;
  } finally {
    infra.driver.close();
  }
  io.out(`${infra.definition.name}/${a.stage} unlocked`);
  return 0;
}

/** What a runner installs before it runs a verb on the stage: the program its Terraform folder is for, and the version it pins. */
function terraformOf(def: AppDefinition, stage: string, root: string) {
  const declared = describeTerraform(def, stage);
  if (!declared) return undefined;
  const { command, version } = programOf({
    who: `${def.name}/${stage}`,
    name: declared.dir,
    from: "the repository's root",
    dir: path.resolve(root, declared.dir),
  });
  return { dir: declared.dir, command, version: version ?? null };
}

/** `infra stage`: read the declaration only (no state, no credential). */
export async function infraStageVerb(ctx: VerbContext): Promise<number> {
  const config = flagString(ctx.flags, "config");
  const listed = flagString(ctx.flags, "stage");
  const number = flagString(ctx.flags, "pull-request");
  if (!config || (listed === undefined) === (number === undefined)) {
    ctx.io.err(
      "error: infra stage needs --config <orchestrator.config.ts> and one of --stage <stage> and --pull-request <number>",
    );
    return 2;
  }
  const def = await loadDefinition(path.resolve(config));
  const stage = listed ?? previewStageName(def, Number(number));
  const program = terraformOf(def, stage, repoRootOf(config));
  ctx.io.out(
    `${JSON.stringify({ ...classifyStage(def, stage), ...(program ? { terraform: program } : {}) })}\n`,
  );
  return 0;
}

/** `infra static-contract`: the static-site toolkit's contract, built from the config's static block. */
export async function infraStaticContractVerb(
  ctx: VerbContext,
): Promise<number> {
  const { io } = ctx;
  const config = flagString(ctx.flags, "config");
  if (!config) {
    io.err(
      "error: infra static-contract needs --config <orchestrator.config.ts>",
    );
    return 2;
  }
  const contract = buildStaticContract(
    await loadDefinition(path.resolve(config)),
    toolkitVersion(),
  );
  if (contract === undefined) {
    io.err(
      `${path.basename(config)} declares no static block: nothing to publish`,
    );
    return 3;
  }
  const text = `${JSON.stringify(contract, null, 2)}\n`;
  const out = flagString(ctx.flags, "out");
  if (out) fs.writeFileSync(path.resolve(out), text);
  else io.out(text);
  return 0;
}

const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/** `infra secrets get <NAME> --out <file>`: one stored value to a 0600 file (masked, never printed). */
export async function infraSecretsGetVerb(ctx: VerbContext): Promise<number> {
  const a = configStage(ctx, "infra secrets");
  if (!a) return 2;
  const { io } = ctx;
  const name = ctx.args[0];
  const out = flagString(ctx.flags, "out");
  // Checked before the config is bundled, so a typo costs nothing.
  if (!name || !SECRET_NAME.test(name) || !out) {
    io.err("error: infra secrets get <NAME> --out <file> --config … --stage …");
    return 2;
  }
  const infra = await openRepoInfra({
    config: path.resolve(a.config),
    stage: a.stage,
    env: io.env,
    log: (l) => io.out(l),
    ...(io.infra ? { io: io.infra } : {}),
  });
  const value = (await infra.secretsEnv())[name];
  if (value === undefined) {
    io.err(
      `error: ${name} is not stored for ${infra.definition.name}/${a.stage}`,
    );
    return 1;
  }
  writeSecretFile(path.resolve(out), value, io.out);
  io.out(`secret ${name} written to ${out}`);
  return 0;
}

/** `infra secrets set <NAME>`: store a secret of one stage (value on stdin). */
export async function infraSecretsSetVerb(ctx: VerbContext): Promise<number> {
  const a = configStage(ctx, "infra secrets");
  if (!a) return 2;
  const { flags, io } = ctx;
  const name = ctx.args[0];
  // Checked before the config is bundled, so a typo costs nothing.
  if (!name || !SECRET_NAME.test(name)) {
    io.err(
      "error: infra secrets set <NAME> --config … --stage … (value on stdin)",
    );
    return 2;
  }
  const infra = await openRepoInfra({
    config: path.resolve(a.config),
    stage: a.stage,
    env: io.env,
    log: (l) => io.out(l),
    ...(io.infra ? { io: io.infra } : {}),
  });
  // `--all-stages`: the value is the app-wide default every stage reads
  // until a stage stores its own (the store's fallback); without it the
  // value belongs to this stage alone.
  const everyStage = flags["all-stages"] === true;
  const where = everyStage
    ? `${infra.definition.name} (every stage)`
    : `${infra.definition.name}/${a.stage}`;
  // `--if-absent`: a stored value is never replaced (a re-run of a
  // bootstrap must not rotate a key the host already holds).
  if (flags["if-absent"]) {
    const held = everyStage
      ? await infra.driver.listFallbackSecrets()
      : await infra.driver.listSecrets();
    if (held[encodeSecretName(name)] !== undefined) {
      io.out(`secret ${name} already set for ${where}`);
      return 0;
    }
  }
  const value = (await readStdin(io)).replace(/\r?\n$/, "");
  if (!value) {
    io.err("error: infra secrets set read an empty value from stdin");
    return 2;
  }
  await infra.driver.setSecrets(
    storedSecret(name, value, {
      source: "infra secrets set",
      env: io.env,
      now: (io.now ?? (() => new Date()))(),
    }),
    { fallback: everyStage },
  );
  io.out(`secret ${name} set for ${where}`);
  return 0;
}

/** The `policy:` block of the `--policy` fleet file; `null` when the file is not a fleet file (reported). */
function policyOf(ctx: VerbContext): FleetPolicy | undefined | null {
  const file = flagString(ctx.flags, "policy");
  if (!file) return undefined;
  const parsed = parseFleetText(
    fs.readFileSync(path.resolve(file), "utf8"),
    file,
  );
  if (!parsed.fleet) {
    ctx.io.err(`error: ${parsed.errors.join("\n")}`);
    return null;
  }
  return parsed.fleet.policy;
}

/** `infra remove`: the stage and everything it holds, deleted (`remove.ts`). */
export async function infraRemoveVerb(ctx: VerbContext): Promise<number> {
  const a = configStage(ctx, "infra remove");
  if (!a) return 2;
  const { flags, io } = ctx;
  const policy = policyOf(ctx);
  if (policy === null) return 2;
  const infra = await openRepoInfra({
    config: path.resolve(a.config),
    stage: a.stage,
    env: io.env,
    log: (l) => io.out(l),
    ...(io.infra ? { io: io.infra } : {}),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  try {
    io.out(
      await removeStage(
        infra,
        {
          confirm: flagString(flags, "confirm"),
          withSecrets: flags["with-secrets"] === true,
          policy,
        },
        {
          env: io.env,
          ...(io.fetch ? { fetch: io.fetch } : {}),
          log: io.out,
        },
      ),
    );
  } catch (e) {
    if (!(e instanceof RemovalRefusedError)) throw e;
    io.err(`error: ${e.message}`);
    return 1;
  } finally {
    infra.driver.close();
  }
  return 0;
}

type PlanKey = "infra diff" | "infra deploy" | "infra drift";

/** `infra diff|deploy|drift`: the stage's program against its state, under the policy. */
async function infraPlan(ctx: VerbContext, key: PlanKey): Promise<number> {
  const a = configStage(ctx, key);
  if (!a) return 2;
  const { io } = ctx;
  const infra = await openRepoInfra({
    config: path.resolve(a.config),
    stage: a.stage,
    env: io.env,
    log: (l) => io.out(l),
    ...(io.infra ? { io: io.infra } : {}),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  try {
    return await planStage(ctx, key, a, infra);
  } finally {
    infra.driver.close();
  }
}

async function planStage(
  ctx: VerbContext,
  key: PlanKey,
  { config, stage }: { config: string; stage: string },
  infra: RepoInfra,
): Promise<number> {
  const { flags, io } = ctx;
  // The order of a plan and a deploy is the lifecycle's (`infra-lifecycle.ts`).
  const run = phase(infraPlanLifecycle);
  // The preflight: every secret the repository declares as required is held, or nothing is planned.
  if (key === "infra diff" || key === "infra deploy") {
    const pre = await preflightSecrets(infra, { config, stage });
    if (!pre.ok) {
      run.fire("secrets_missing");
      io.err(`error: ${pre.message}`);
      return 1;
    }
    run.fire("secrets_held");
  }
  const allow = commaList(flags["allow-destroy"]);
  // `--import name=id,name=id`: adopt live resources the program declares
  // (the logical name, then the provider's id) instead of creating them.
  const imports: Record<string, string> = {};
  for (const pair of commaList(flags.import)) {
    const at = pair.indexOf("=");
    if (at < 1 || at === pair.length - 1) {
      io.err(`error: --import wants name=id pairs, got \`${pair}\``);
      return 2;
    }
    imports[pair.slice(0, at)] = pair.slice(at + 1);
  }
  if (infra.definition.terraform && Object.keys(imports).length) {
    io.err(
      "error: a Terraform folder adopts a live resource with an `import` block of its own, not with --import",
    );
    return 2;
  }
  const importMap = Object.keys(imports).length ? imports : undefined;
  const policyData = policyOf(ctx);
  if (policyData === null) return 2;
  const policy = {
    allowDestroy: allow,
    ...(policyData ? { data: policyData } : {}),
  };
  if (key === "infra drift") {
    const report = await detectDrift(infra, {
      policy,
      ...(importMap ? { imports: importMap } : {}),
    });
    for (const l of renderDrift(report)) io.out(l);
    const summaryOut = flagString(flags, "summary-out");
    if (summaryOut) {
      fs.writeFileSync(path.resolve(summaryOut), renderDriftSummary(report));
      io.out(`wrote the drift summary to ${summaryOut}`);
    }
    // 0 clean, 2 drift (1 stays the error exit, as everywhere).
    return report.drifted ? 2 : 0;
  }
  const { events, violations } = await diffWithPolicy(infra, {
    policy,
    ...(importMap ? { imports: importMap } : {}),
  });
  run.fire("diff_read");
  for (const e of events) {
    // The properties whose inputs differ, so a reviewer can see what an update changes.
    const props = e.diffs && e.diffs.length ? ` (${e.diffs.join(", ")})` : "";
    io.out(`${e.op} ${e.type} ${urnLogicalName(e.urn)}${props}`);
  }
  if (key === "infra diff") {
    if (violations.length) {
      run.fire("refuse_policy", { violations: violations.length });
      io.err(
        `policy: ${violations.length} violation(s)\n${renderViolations(violations)}`,
      );
      return 1;
    }
    run.fire("report", { violations: 0 });
    io.out(
      `${infra.definition.name}/${stage}: ${events.length} step(s), policy ok`,
    );
    // What `infra deploy --approve` checks: the names and kinds of these steps, no value.
    io.out(
      `plan digest: ${planDigest(events, { stage, app: infra.definition.name })}`,
    );
    return 0;
  }
  // `infra deploy`: the plan, reviewed, applied.
  if (violations.length) {
    run.fire("refuse_policy", { violations: violations.length });
    io.err(
      `policy: ${violations.length} violation(s), nothing applied\n${renderViolations(violations)}`,
    );
    return 1;
  }
  // `--approve <digest>`: apply only the plan a person reviewed (the digest `infra diff` printed).
  const approved = flagString(flags, "approve");
  if (approved !== undefined) {
    const now = planDigest(events, { stage, app: infra.definition.name });
    if (now !== approved.trim()) {
      run.fire("refuse_plan", { violations: 0, planMatches: false });
      const first = events[0] ? planStepLine(events[0]) : "no steps";
      io.err(
        `error: the plan changed since it was approved (approved ${approved.trim()}, now ${now}); the plan now has ${events.length} step(s), first: ${first}\nnothing applied: run \`infra diff\` again and review it`,
      );
      return 1;
    }
  }
  run.fire("approve", { violations: 0, planMatches: true });
  const envOut = flagString(flags, "env-out");
  if (envOut) infra.driver.clearEnv();
  run.fire("deploy");
  // A preview is found by what it leaves in HQ's store: said before the apply, so one that fails half way expires too.
  if (infra.definition.terraform && infra.preview)
    await infra.publishOutputs({});
  const outputs = await infra.driver.deploy(
    await programEnv(infra, importMap, {
      policy,
      ...(envOut ? { envFile: infra.driver.envFile() } : {}),
    }),
  );
  run.fire("check_outputs");
  assertNoSecretOutputs(outputs, await infra.credentialValues());
  // Other apps in this state account may read these (`ctx.output`).
  run.fire("publish");
  await infra.publishOutputs(outputs);
  if (envOut) {
    const env = infra.driver.readEnv();
    const format = flagString(flags, "env-format") ?? "shell";
    if (format !== "shell" && format !== "docker") {
      io.err("error: --env-format is `shell` (default) or `docker`");
      return 2;
    }
    writeEnvFile(envOut, env, io.out, format);
    io.out(`wrote ${Object.keys(env).length} variable(s) to ${envOut}`);
  }
  const outputsOut = flagString(flags, "outputs-out");
  if (outputsOut) {
    fs.writeFileSync(
      path.resolve(outputsOut),
      `${JSON.stringify(outputs, null, 2)}\n`,
      { mode: 0o600 },
    );
    io.out(`wrote the outputs to ${outputsOut}`);
  }
  run.fire("finish");
  io.out(
    `${infra.definition.name}/${stage} deployed: ${Object.keys(outputs).join(", ") || "no outputs"}`,
  );
  return 0;
}

export const infraDiffVerb = (ctx: VerbContext): Promise<number> =>
  infraPlan(ctx, "infra diff");
export const infraDeployVerb = (ctx: VerbContext): Promise<number> =>
  infraPlan(ctx, "infra deploy");
export const infraDriftVerb = (ctx: VerbContext): Promise<number> =>
  infraPlan(ctx, "infra drift");
