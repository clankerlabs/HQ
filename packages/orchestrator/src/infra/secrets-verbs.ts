import * as path from "node:path";
import { flagString, type VerbContext } from "../verb-io.js";
import { loadDefinition, openRepoInfra } from "./repo.js";
import {
  checkSecrets,
  ensureSecrets,
  declaredSecrets,
  heldSecretNames,
  readValuesFile,
  renderMissing,
} from "./secrets-schema.js";

/**
 * `orchestrator infra secrets check|ensure`: the verbs over a repository's
 * declared secrets (the `secrets` block of `orchestrator.app`, or the old `secrets.schema.json`; secrets-schema.ts). They print
 * names, descriptions and how a name was set, never a value.
 *
 * Exit codes: 0 done (every required name is held), 1 a required name is
 * missing or the run failed, 2 the arguments are wrong.
 */
export const infraSecretsCheckVerb = (ctx: VerbContext): Promise<number> =>
  secretsSchemaVerb("check", ctx);

export const infraSecretsEnsureVerb = (ctx: VerbContext): Promise<number> =>
  secretsSchemaVerb("ensure", ctx);

async function secretsSchemaVerb(
  sub: "check" | "ensure",
  ctx: VerbContext,
): Promise<number> {
  const { io } = ctx;
  const config = flagString(ctx.flags, "config");
  const stage = flagString(ctx.flags, "stage");
  if (!config || !stage) {
    io.err(
      "error: infra secrets needs --config <orchestrator.config.ts> --stage <stage>",
    );
    return 2;
  }
  const a = { config, stage, flags: ctx.flags };
  const where = { config: a.config, stage: a.stage };
  const loaded = declaredSecrets(await loadDefinition(a.config), a.config);
  if (loaded.kind === "none") {
    io.err(
      `error: ${path.basename(a.config)} declares no secrets: add a \`secrets\` block to orchestrator.app (docs/configuration.md), or scaffold a repository with \`orchestrator init\``,
    );
    return 1;
  }
  const schema = loaded.schema;

  let values: Record<string, string> | undefined;
  const valuesFile = flagString(a.flags, "values-file");
  if (valuesFile !== undefined) {
    if (sub !== "ensure" || !valuesFile) {
      io.err(
        sub !== "ensure"
          ? "error: --values-file belongs to `infra secrets ensure`"
          : "error: --values-file needs a path",
      );
      return 2;
    }
    const read = readValuesFile(
      path.resolve(valuesFile),
      new Set(schema.secrets.map((s) => s.name)),
    );
    if (read.errors.length) {
      for (const e of read.errors) io.err(`error: ${e}`);
      return 1;
    }
    values = read.values;
  }

  const infra = await openRepoInfra({
    config: path.resolve(a.config),
    stage: a.stage,
    env: io.env,
    log: (l) => io.out(l),
    ...(io.infraRun ? { run: io.infraRun } : {}),
  });
  const app = infra.definition.name;

  if (sub === "check") {
    const r = checkSecrets(schema, await heldSecretNames(infra));
    if (a.flags.json === true) {
      io.out(
        JSON.stringify(
          {
            app,
            stage: a.stage,
            schema: schema.file,
            ok: r.missing.length === 0,
            present: r.present,
            missing: r.missing.map((m) => m.name),
            optionalMissing: r.optionalMissing.map((m) => m.name),
          },
          null,
          2,
        ),
      );
      return r.missing.length ? 1 : 0;
    }
    for (const n of r.present) io.out(`ok       ${n}`);
    for (const m of r.optionalMissing) io.out(`optional ${m.name} (not set)`);
    if (r.missing.length) {
      io.err(`error: ${renderMissing(schema, r.missing, app, where)}`);
      return 1;
    }
    io.out(
      `${app}/${a.stage}: every required secret is set (${r.present.length} of ${schema.secrets.length} declared)`,
    );
    return 0;
  }

  const r = await ensureSecrets(infra, schema, {
    ...(values ? { values } : {}),
    allStages: a.flags["all-stages"] === true,
    record: {
      env: io.env,
      now: (io.now ?? (() => new Date()))(),
      warn: io.out,
    },
  });
  for (const s of r.set) io.out(`set      ${s.name} (${s.from})`);
  for (const n of r.alreadySet) io.out(`kept     ${n} (already set)`);
  for (const n of r.skipped) io.out(`skipped  ${n} (optional, nothing to set)`);
  if (r.missing.length) {
    io.err(
      `error: ${renderMissing(schema, r.missing, app, where, { suggestEnsure: false })}`,
    );
    return 1;
  }
  io.out(`${app}/${a.stage}: every required secret is set`);
  return 0;
}
