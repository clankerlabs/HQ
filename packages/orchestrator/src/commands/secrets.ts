import {
  parsePerDeveloperSecretName,
  perDeveloperSecretName,
} from "../container/egress.ts";
import { loadHostSpec } from "../host/spec-file.ts";
import {
  mintMissingGatewaySecrets,
  secretsList,
  secretsMeta,
  secretsRemove,
  secretsRotate,
  secretsSet,
} from "../host/stored-secrets.ts";
import {
  inboxAccept,
  inboxOpen,
  SEAL_PAGE_DEFAULT,
  sealLink,
} from "../host/inbox.ts";
import { ageDays } from "../infra/secret-meta.ts";
import { importSecrets, renderImport } from "../host/secrets-import.ts";
import { setupPlan } from "../setup/plan.ts";
import { renderVarlockSchema } from "../host/varlock-schema.ts";
import { engineDeps, hostVerb, readStdin } from "./shared.ts";
import {
  commaList,
  flagString,
  UsageError,
  type VerbContext,
} from "./context.ts";

/**
 * The host's secrets verbs (`secrets import|set|list|schema|rotate`,
 * `secrets inbox open|accept`): names in and out of the host's secrets
 * provider, never a value printed.
 */

export async function secretsImportVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const id = flagString(flags, "host");
  const file = flagString(flags, "env-file");
  const fromEnv = flags["from-env"] === true;
  if (!id || (!file && !fromEnv) || (file && fromEnv)) {
    io.err(
      "error: secrets import needs --host <id> and one of --env-file <file> or --from-env [--map <secret>=<VARIABLE>,…] [--dry-run] [--overwrite] [--mint]",
    );
    return 2;
  }
  const map: Record<string, string> = {};
  for (const pair of commaList(flags.map)) {
    const eq = pair.indexOf("=");
    if (eq < 1 || eq === pair.length - 1) {
      io.err(`error: --map takes <secret>=<VARIABLE> pairs, not \`${pair}\``);
      return 2;
    }
    map[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const deps = engineDeps(io);
  const importSpec = loadHostSpec(id, deps.root);
  // Temporary credentials stop working when their session ends; the store keeps what it is given.
  if (fromEnv && (io.env.AWS_SESSION_TOKEN ?? "") !== "")
    io.err(
      "warning: AWS_SESSION_TOKEN is set, so the AWS keys in this shell are temporary: the token is not stored and the keys stop working when the session ends. Import an IAM user's access key instead.",
    );
  const result = await importSecrets(importSpec, deps, {
    ...(file ? { file } : { env: io.env }),
    map,
    dryRun: flags["dry-run"] === true,
    overwrite: flags.overwrite === true,
  });
  // `--mint`: the gateway secrets the engine generates (the broker key)
  // are not the owner's to bring; mint each one the store does not hold.
  // They are never in `missing` for that reason, so mint before judging.
  if (flags.mint === true && !result.dryRun) {
    const minted = await mintMissingGatewaySecrets(importSpec, deps);
    for (const name of minted) io.out(`minted ${name}`);
    result.missing = result.missing.filter((n) => !minted.includes(n));
  }
  io.out(renderImport(result, id));
  return result.missing.length ? 1 : 0;
}

/**
 * `secrets inbox open`: the names the seal link is made for: the ones given, or with --missing every
 * credential a person creates in a vendor's console that the store does not hold yet (the plan's last group).
 */
export async function secretsInboxOpenVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const { id, deps, spec } = hostVerb(
    ctx,
    "secrets inbox open needs --host <id>",
  );
  let names = commaList(flags.name);
  if (flags.missing) {
    if (names.length) {
      io.err("error: secrets inbox open takes --name or --missing, not both");
      return 2;
    }
    const todo = (await setupPlan(spec, deps)).rows.filter(
      (r) => r.method === "console" && r.state !== "stored",
    );
    if (!todo.length) {
      io.out(
        `nothing to seal: every credential host ${id} reads from a vendor's console is stored`,
      );
      return 0;
    }
    for (const r of todo)
      io.out(
        `seal for: ${r.name}: ${r.what}${r.scope ? ` (permissions: ${r.scope})` : ""}`,
      );
    names = todo.map((r) => r.name);
  }
  const page = flagString(flags, "page") ?? SEAL_PAGE_DEFAULT;
  if (!names.length) {
    io.err(
      "error: secrets inbox open needs --name <NAME>[,<NAME>…] or --missing",
    );
    return 2;
  }
  const { publicKey } = await inboxOpen(spec, deps, names);
  io.out(`inbox public key: ${publicKey}`);
  io.out(`seal link: ${sealLink(page, publicKey, names)}`);
  io.out(
    `Next: open the link, fill in the fields, tap Seal, then Copy. Paste the sealed text to your agent, or run \`secrets inbox accept --host ${id}\` with it on standard input. The key works once.`,
  );
  return 0;
}

/** `secrets inbox accept`: the sealed text on stdin, stored (all or none), the key burned. */
export async function secretsInboxAcceptVerb(
  ctx: VerbContext,
): Promise<number> {
  const { deps, spec } = hostVerb(
    ctx,
    "secrets inbox accept needs --host <id>",
  );
  const stored = await inboxAccept(spec, await readStdin(ctx.io), deps, {
    overwrite: ctx.flags.overwrite === true,
  });
  for (const x of stored) ctx.io.out(`stored ${x.name} (${x.bytes} bytes)`);
  return 0;
}

export async function secretsSetVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const name = ctx.args[0];
  const id = flagString(flags, "host");
  if (!name || !id) {
    io.err(
      "error: secrets set needs <NAME> --host <id> [--developer <login>] (value on stdin)",
    );
    return 2;
  }
  // `--developer <login>`: the per-developer name (`NAME__<LOGIN>`), the
  // only name a `perDeveloper` egress secret is ever read under.
  const developer = flagString(flags, "developer");
  if (developer !== undefined && !developer.trim()) {
    io.err("error: secrets set --developer needs a GitHub login");
    return 2;
  }
  const stored =
    developer === undefined ? name : perDeveloperSecretName(name, developer);
  const deps = engineDeps(io);
  const value = (await readStdin(io)).replace(/\r?\n$/, "");
  if (!value) {
    io.err("error: secrets set read an empty value from stdin");
    return 2;
  }
  await secretsSet(loadHostSpec(id, deps.root), stored, value, deps);
  return 0;
}

/** `secrets remove <NAME>`: one stored secret deleted, once `--confirm "remove <NAME>"` is typed. */
export async function secretsRemoveVerb(ctx: VerbContext): Promise<number> {
  const name = ctx.args[0];
  if (!name || ctx.args.length > 1)
    throw new UsageError("secrets remove needs one <NAME> and --host <id>");
  const { deps, spec } = hostVerb(ctx, "secrets remove needs --host <id>");
  const developer = flagString(ctx.flags, "developer");
  if (developer !== undefined && !developer.trim())
    throw new UsageError("secrets remove --developer needs a GitHub login");
  await secretsRemove(
    spec,
    developer === undefined ? name : perDeveloperSecretName(name, developer),
    flagString(ctx.flags, "confirm"),
    deps,
  );
  return 0;
}

/** `secrets schema`: the host's credential names as a varlock .env.schema (names only). */
export async function hostSecretsSchemaVerb(ctx: VerbContext): Promise<number> {
  const id = flagString(ctx.flags, "host");
  if (!id) throw new UsageError("secrets schema needs --host <id>");
  ctx.io.out(renderVarlockSchema(loadHostSpec(id, engineDeps(ctx.io).root)));
  return 0;
}

/**
 * `secrets list`: the names the provider holds (never a value); NAME__LOGIN rows shown as "NAME (developer LOGIN)".
 *
 * `--stale <days>`: only the values stored longer ago than that, with their ages, and the names of unknown age
 * (a value stored before records existed, or in a provider that keeps none) apart: unknown is never stale.
 * `--json`: every entry with `storedAt` and `ageDays` (null when unknown). `--strict` (with `--stale`): exit 1
 * when any is stale. Names, times and ages: the record holds nothing derived from a value (infra/secret-meta.ts).
 */
export async function secretsListVerb(ctx: VerbContext): Promise<number> {
  const { deps, spec } = hostVerb(ctx, "secrets list needs --host <id>");
  const staleFlag = ctx.flags.stale;
  const json = ctx.flags.json === true;
  const strict = ctx.flags.strict === true;
  if (strict && staleFlag === undefined)
    throw new UsageError("secrets list --strict needs --stale <days>");
  const days = staleFlag === undefined ? undefined : parseDays(staleFlag);
  const names = await secretsList(spec, deps);
  if (days === undefined && !json) {
    for (const stored of names) {
      const dev = parsePerDeveloperSecretName(stored);
      ctx.io.out(
        dev ? `${dev.name} (developer ${dev.developer})\n` : `${stored}\n`,
      );
    }
    return 0;
  }
  const metas = await secretsMeta(spec, deps);
  const now = deps.now();
  const rows = names.map((stored) => {
    const dev = parsePerDeveloperSecretName(stored);
    const m = metas?.[stored];
    const age = m ? ageDays(m.storedAt, now) : null;
    return {
      name: dev ? dev.name : stored,
      ...(dev ? { developer: dev.developer } : {}),
      storedAt: m?.storedAt ?? null,
      ageDays: age,
      by: m?.by ?? null,
      source: m?.source ?? null,
      stale: days !== undefined && age !== null && age > days,
    };
  });
  const shown =
    days === undefined
      ? rows
      : rows.filter((r) => r.stale || r.ageDays === null);
  const stale = rows.filter((r) => r.stale).length;
  if (json) {
    ctx.io.out(
      JSON.stringify(
        {
          staleAfterDays: days ?? null,
          ageKept: metas !== undefined,
          secrets: shown,
        },
        null,
        2,
      ),
    );
  } else {
    for (const r of shown) {
      const who = r.developer ? `${r.name} (developer ${r.developer})` : r.name;
      ctx.io.out(
        r.ageDays === null
          ? `${who}: unknown age\n`
          : `${who}: ${r.ageDays} days old (stored ${r.storedAt!.slice(0, 10)})\n`,
      );
    }
    ctx.io.out(
      `${stale} stale (stored more than ${days} days ago), ${rows.filter((r) => r.ageDays === null).length} of unknown age${metas === undefined ? `: ${spec.secrets.provider} keeps no record of when a value was stored` : ""}\n`,
    );
  }
  return strict && stale > 0 ? 1 : 0;
}

/** `--stale <days>`: a whole number of days. */
function parseDays(flag: unknown): number {
  const raw = Array.isArray(flag) ? flag[flag.length - 1] : flag;
  if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw))
    throw new UsageError("--stale takes a whole number of days");
  return Number(raw);
}

/**
 * `secrets rotate`: mints a gateway secret, writes it via the provider's set; prints the converge to run.
 * `GATEWAY_BROKER_SECRET --overlap` keeps the old value as the previous key (gateway verifies under both)
 * and `--finish` removes it once every pod has been provisioned again.
 */
export async function secretsRotateVerb(ctx: VerbContext): Promise<number> {
  const { io } = ctx;
  const name = ctx.args[0];
  const id = flagString(ctx.flags, "host");
  if (!name || !id) {
    io.err(
      "error: secrets rotate needs <NAME> --host <id> [--yes] [--overlap | --finish]",
    );
    return 2;
  }
  const overlap = ctx.flags.overlap === true;
  const finish = ctx.flags.finish === true;
  if (overlap && finish)
    throw new UsageError(
      "secrets rotate: --overlap and --finish are separate steps, give one",
    );
  const deps = engineDeps(io);
  const r = await secretsRotate(
    loadHostSpec(id, deps.root),
    name,
    { yes: ctx.flags.yes === true, overlap, finish },
    deps,
  );
  if (r.previous === "kept") {
    io.out(
      `rotated ${r.env} (${r.name}) with an overlap; the new value and the old one (kept as the previous key) are in the secrets provider and were not printed\n`,
    );
    io.out(
      `effect: pod cookies, hook URLs and pod capabilities signed under the old value are still accepted; new ones are signed under the new value. Provision the pods again (\`hq container provision\`) to hand them new capabilities\n`,
    );
    io.out(`publish it: ${r.converge}\n`);
    io.out(
      `then, once every pod holds a new capability and the audit lines \`broker-key\` have stopped: hq secrets rotate ${r.env} --host ${id} --finish, and converge again\n`,
    );
    return 0;
  }
  if (finish) {
    if (r.previous === "none") {
      io.out(
        `no overlap is open for ${r.env}: there is no previous key to remove, nothing was written\n`,
      );
      return 0;
    }
    io.out(
      `finished the overlap of ${r.env}: the previous key is ended (it now equals the current value, which is unchanged)\n`,
    );
    io.out(
      `effect: anything still signed under the old value stops working once gateway has restarted on this\n`,
    );
    io.out(`publish it: ${r.converge}\n`);
    return 0;
  }
  io.out(
    `rotated ${r.env} (${r.name}); the new value is in the secrets provider and was not printed\n`,
  );
  if (r.previous === "cleared")
    io.out(
      `the open overlap was ended too: the old value is no longer accepted\n`,
    );
  if (r.impact) io.out(`effect: ${r.impact}\n`);
  io.out(`publish it: ${r.converge}\n`);
  return 0;
}
