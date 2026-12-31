/**
 * The SECRETS seam. A host spec names credentials only as `secret:NAME`
 * (schema/refs.ts); a `SecretsProvider` turns a list of NAMES into values
 * ON THE RUNNER, once, before the Pulumi CLI runs. The values then reach:
 *
 *   - the cloud providers as PROCESS ENVIRONMENT of the program's child
 *     (`HCLOUD_TOKEN`, `CLOUDFLARE_API_TOKEN`, `UPSTASH_*`), or the program
 *     as `ORCHESTRATOR_PROGRAM_SECRETS` for an explicit provider — never a
 *     `secure:` blob in a committed file;
 *   - the program as plain closure values, wrapped in `pulumi.secret()` only
 *     where a resource input must hold one (the tunnel secret). Never a stack
 *     OUTPUT — `no-secret-outputs.test.ts`.
 *   - the SSH converge (the root private key, the tunnel token, a minted
 *     Tailscale key) over stdin — never on a command line or in cloud-init.
 *
 * Three implementations: `orchestrator` (the host's own encrypted store, kept
 * beside its state), `factory-secrets` (a JSON map handed to the reusable
 * workflow as ONE secret) and `aws-secrets-manager` (one secret per name in
 * the owner's AWS account, read with the runner's own AWS credentials).
 */
import { MASK_MIN, sharedMasker } from "./mask.ts";
/**
 * When a stored value was stored, by what and through which verb (infra/secret-meta.ts). Non-secret:
 * never the value, a hash of it or its length. A provider that cannot keep it has no `meta`.
 */
export interface SecretMeta {
  name: string;
  /** ISO 8601 time of the write. */
  storedAt: string;
  /** `workflow:<run id>` when the engine ran in a workflow, else `local`. */
  by: string;
  /** The verb that stored it (`secrets set`, `secrets inbox accept`, …), `engine` for the engine's own writes. */
  source: string;
}

export interface SecretsProvider {
  readonly kind: "orchestrator" | "factory-secrets" | "aws-secrets-manager";
  /** Resolve every name; MISSING names are an error listing all of them at once (never one per round trip). */
  resolve(names: readonly string[]): Promise<Record<string, string>>;
  /**
   * Write one secret, for `orchestrator secrets set NAME`. Absent where the
   * provider has no write path the engine should own (factory-secrets is a
   * GitHub secret the owner edits). `source` is the verb that stores it, for the record
   * of when and by what a value was stored (`meta`); absent, the engine's own write.
   */
  set?(name: string, value: string, source?: string): Promise<void>;
  /**
   * Delete one stored secret for good, for `orchestrator secrets remove NAME`. Absent where
   * `set` is, for the same reason. The caller has checked that the name is held.
   */
  remove?(name: string): Promise<void>;
  /**
   * The record of each stored value that has one, by name: when, by what, through which
   * verb (never the value). A value stored before records existed is absent. Absent where
   * the provider keeps nothing beside a value.
   */
  meta?(): Promise<Record<string, SecretMeta>>;
  /**
   * Every NAME the provider holds, for `orchestrator secrets list` — names only,
   * never a value: an operator checks which developers' secrets are seeded
   * (`NAME__LOGIN`, egress.ts `perDeveloperSecretName`) without decrypting
   * one.
   */
  list(): Promise<string[]>;
  /** One line for `orchestrator doctor` / error messages: where the names live. */
  describe(): string;
}

export class MissingSecretsError extends Error {
  readonly missing: readonly string[];

  constructor(missing: readonly string[], where: string) {
    super(
      `${missing.length} secret(s) are not set in ${where}:\n${missing.map((n) => `  ${n}`).join("\n")}\n\n` +
        `Set each with \`hq secrets set <NAME> --host <id>\` (docs/first-week.md).`,
    );
    this.missing = missing;

    this.name = "MissingSecretsError";
  }
}

/**
 * In GitHub Actions, register every resolved value (one command per line, as the
 * runner requires) so a value that reaches a log is starred out. On stderr, so it
 * never lands inside a verb's JSON on stdout. Short values are left alone: masking
 * `true` or `443` would star out ordinary words.
 */
export function maskInCi(values: Iterable<string>): void {
  // Every resolved value also joins the process-wide masker, which stars it out
  // of remote output wherever it runs (CI or a terminal).
  const list = [...values];
  sharedMasker.add(list);
  if (process.env.GITHUB_ACTIONS !== "true") return;
  for (const v of list)
    for (const line of v.split(/\r?\n/))
      if (line.trim().length >= MASK_MIN)
        process.stderr.write(`::add-mask::${line}\n`);
}

/** Shared tail: keep the requested names, fail on the ones the source did not have. */
export function pickResolved(
  source: Record<string, unknown>,
  names: readonly string[],
  where: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    const v = source[name];
    if (typeof v === "string" && v !== "") out[name] = v;
    else missing.push(name);
  }
  if (missing.length) throw new MissingSecretsError(missing, where);
  maskInCi(Object.values(out));
  return out;
}
