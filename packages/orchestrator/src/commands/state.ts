import * as fs from "node:fs";
import * as path from "node:path";
import { hostVerb } from "./shared.ts";
import {
  commaList,
  flagString,
  UsageError,
  type VerbContext,
} from "./context.ts";
import {
  generateIdentity,
  identityFile,
  isRecipient,
  parseIdentities,
} from "../state/age.ts";
import { exportState, importState, moveState } from "../state/transfer.ts";

/**
 * `state key`, `state export`, `state import`, `state move` (docs/state.md): a host's state and
 * its secret store carried from the place it ran in, as one file only an identity opens. Names
 * and counts are printed, never a value, never the identity.
 */

/** `1 secret`, `2 secrets`. */
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** A new file, 0600, never over another. */
function writePrivate(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  try {
    fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new UsageError(
        `${file} already exists: nothing was written (name a new file)`,
      );
    throw e;
  }
}

/** `state key --out <file>`: a new age identity, written 0600; its recipient printed. */
export async function stateKeyVerb(ctx: VerbContext): Promise<number> {
  const out = flagString(ctx.flags, "out");
  if (!out) throw new UsageError("state key needs --out <file>");
  const id = generateIdentity();
  writePrivate(out, identityFile(id, new Date()));
  ctx.io.out(`wrote ${out} (an age identity: keep it as a secret)`);
  ctx.io.out(`recipient: ${id.recipient}`);
  ctx.io.out(
    `Next: \`hq state export --host <id> --recipient ${id.recipient} --out <file>\` where the state is, then \`hq state import --host <id> --in <file> --identity ${out}\` here.`,
  );
  return 0;
}

/** `state export --host <id> --recipient <age1…>[,…] --out <file>`. */
export async function stateExportVerb(ctx: VerbContext): Promise<number> {
  const { id, deps, spec } = hostVerb(
    ctx,
    "state export needs --host <id> --recipient <age1…> --out <file>",
  );
  const recipients = commaList(ctx.flags.recipient);
  const out = flagString(ctx.flags, "out");
  if (!recipients.length || !out)
    throw new UsageError(
      "state export needs --recipient <age1…> (the key of whoever imports it) and --out <file>",
    );
  for (const r of recipients)
    if (!isRecipient(r))
      throw new UsageError(
        `\`${r.slice(0, 12)}…\` is not an age recipient (age1…): \`hq state key\` or \`age-keygen\` prints one`,
      );
  if (fs.existsSync(out))
    throw new UsageError(
      `${out} already exists: nothing was written (name a new file)`,
    );
  const r = await exportState(spec, deps, recipients, objectsFetch(ctx));
  writePrivate(out, r.file);
  ctx.io.out(`exported the state of host ${spec.id}: ${r.from}`);
  ctx.io.out(
    `  ${count(r.keys.length, "object")}${r.secretNames ? `, ${count(r.secretNames.length, "secret")} (${r.secretNames.join(", ") || "none"})` : ""}`,
  );
  ctx.io.out(
    `wrote ${out}, sealed to ${recipients.length} recipient${recipients.length === 1 ? "" : "s"}: only their identities open it`,
  );
  ctx.io.out(
    `Next: carry the file to the new place and run \`hq state import --host ${id} --in ${out} --identity <file>\` there.`,
  );
  return 0;
}

/** The identities: `--identity <file>` or `--identity-env <NAME>` (the platform's secret, by name). */
function identities(ctx: VerbContext): string[] {
  const file = flagString(ctx.flags, "identity");
  const envName = flagString(ctx.flags, "identity-env");
  if (!file === !envName)
    throw new UsageError(
      "state import needs one of --identity <file> or --identity-env <NAME> (a variable the platform's secrets set)",
    );
  if (envName) {
    const v = ctx.io.env[envName];
    if (!v)
      throw new UsageError(
        `the variable ${envName} is not set: it should hold the age identity (AGE-SECRET-KEY-1…)`,
      );
    return parseIdentities(v);
  }
  return parseIdentities(fs.readFileSync(file!, "utf8"));
}

/** `state import --host <id> --in <file> (--identity <file> | --identity-env <NAME>)`. */
export async function stateImportVerb(ctx: VerbContext): Promise<number> {
  const { id, deps, spec } = hostVerb(
    ctx,
    "state import needs --host <id> --in <file> --identity <file>",
  );
  const input = flagString(ctx.flags, "in");
  if (!input) throw new UsageError("state import needs --in <file>");
  const ids = identities(ctx);
  const r = await importState(
    spec,
    deps,
    fs.readFileSync(input),
    ids,
    objectsFetch(ctx),
  );
  ctx.io.out(
    `imported the state of host ${spec.id}, exported from its ${r.bundle.backend} backend at ${r.bundle.exportedAt}`,
  );
  ctx.io.out(`into ${r.into}`);
  ctx.io.out(
    `  ${count(r.written.length, "object")} written${r.unchanged.length ? `, ${r.unchanged.length} already there with the same bytes` : ""}`,
  );
  if (r.secretNames)
    ctx.io.out(
      `  ${count(r.secretNames.length, "secret")} read back (${r.secretNames.join(", ") || "none"})`,
    );
  ctx.io.out(
    `Next: \`hq host diagnostics --host ${id}\`; the file still opens with the identity, so remove it once you no longer need it.`,
  );
  return 0;
}

const MOVE_TARGETS = ["file", "ephemeral", "r2", "s3"] as const;

/** `state move --host <id> --to <file|ephemeral|r2|s3> [--account <id>] [--region <r> --state-bucket <name>]`. */
export async function stateMoveVerb(ctx: VerbContext): Promise<number> {
  const { id, deps, spec } = hostVerb(
    ctx,
    "state move needs --host <id> --to <backend>",
  );
  const to = flagString(ctx.flags, "to");
  const account = flagString(ctx.flags, "account");
  const region = flagString(ctx.flags, "region");
  const bucket = flagString(ctx.flags, "state-bucket");
  if (!to || !(MOVE_TARGETS as readonly string[]).includes(to))
    throw new UsageError(`state move needs --to ${MOVE_TARGETS.join("|")}`);
  if (to === "r2" && !account)
    throw new UsageError(
      "state move --to r2 needs --account <id>: the account that holds the state bucket",
    );
  if (to !== "r2" && account)
    throw new UsageError("--account belongs to --to r2");
  if (to === "s3" && !(region && bucket))
    throw new UsageError(
      "state move --to s3 needs --region <region> and --state-bucket <name>: the bucket of your account the state goes to",
    );
  if (to !== "s3" && (region || bucket))
    throw new UsageError("--region and --state-bucket belong to --to s3");
  const r = await moveState(
    spec,
    deps,
    id,
    {
      backend: to as (typeof MOVE_TARGETS)[number],
      ...(account ? { accountId: account } : {}),
      ...(region ? { region } : {}),
      ...(bucket ? { bucket } : {}),
    },
    objectsFetch(ctx),
  );
  ctx.io.out(`moved the state of host ${spec.id}`);
  ctx.io.out(`  from ${r.from}`);
  ctx.io.out(`  to   ${r.to}`);
  ctx.io.out(
    `  ${count(r.written.length, "object")} written${r.unchanged.length ? `, ${r.unchanged.length} already there with the same bytes` : ""}`,
  );
  if (r.secretNames)
    ctx.io.out(
      `  ${count(r.secretNames.length, "secret")} read back (${r.secretNames.join(", ") || "none"})`,
    );
  ctx.io.out(`rewrote the state block of ${r.specFile}`);
  ctx.io.out(
    "The source was left as it was: remove it yourself once the host runs from the new backend.",
  );
  return 0;
}

function objectsFetch(ctx: VerbContext): { objectsFetch?: typeof fetch } {
  return ctx.io.fetch ? { objectsFetch: ctx.io.fetch } : {};
}
