import * as fs from "node:fs";
import { hostSecretNames, storableOptionalSecretNames } from "./secrets.ts";
import { secretsList, secretsSet } from "./stored-secrets.ts";
import { type HostEngineDeps } from "./deps.ts";
import type { HostSpec } from "../schema/host.ts";

/**
 * `orchestrator secrets import --host <id> --env-file <file>`: store, in one go,
 * every secret the host's spec asks for that a private `NAME=value` file
 * holds. It is how a credentials file another tool wrote (a cloud console's
 * download, or the private file `setup plan` tells you to fill in) reaches the host's own
 * encrypted store without a value passing through a terminal, an argument or
 * a log. Only NAMES are ever printed.
 *
 * A secret is looked up under, in order: a `--map secret=ENV_NAME` the caller
 * gave, the secret's own name, its UPPER_SNAKE form, and the conventional
 * variable names in `ENV_ALIASES`.
 */
const ENV_ALIASES: Readonly<Record<string, readonly string[]>> = {
  cloudflareApiKey: ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN"],
  hetznerToken: ["HCLOUD_TOKEN", "HETZNER_API_TOKEN"],
  tailscaleOAuthClientId: ["TS_OAUTH_CLIENT_ID", "TAILSCALE_OAUTH_CLIENT_ID"],
  tailscaleOAuthClientSecret: [
    "TS_OAUTH_CLIENT_SECRET",
    "TAILSCALE_OAUTH_CLIENT_SECRET",
  ],
  awsAccessKeyId: ["AWS_ACCESS_KEY_ID"],
  awsSecretAccessKey: ["AWS_SECRET_ACCESS_KEY"],
  ghcrPullToken: ["GHCR_PULL_TOKEN", "GHCR_TOKEN"],
};

/** `hostSshPrivateKey` → `HOST_SSH_PRIVATE_KEY`. */
export function upperSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toUpperCase();
}

/** The variable name a secret is conventionally exported as: its first alias, else its UPPER_SNAKE form. */
export function conventionalEnvName(secret: string): string {
  return ENV_ALIASES[secret]?.[0] ?? upperSnake(secret);
}

/** The variable names a secret is looked up under, most specific first. */
export function envNamesFor(
  secret: string,
  map: Readonly<Record<string, string>> = {},
): string[] {
  return [
    ...(map[secret] ? [map[secret]] : []),
    secret,
    upperSnake(secret),
    ...(ENV_ALIASES[secret] ?? []),
  ].filter((n, i, all) => all.indexOf(n) === i);
}

/**
 * A dotenv file: `NAME=value` lines, `export ` allowed, `#` comments, single or
 * double quotes (double quotes take `\n`, so a key in one line keeps its
 * lines). Nothing is expanded: a `$` is a `$`.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'"))
      value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]!] = value;
  }
  return out;
}

export interface ImportOptions {
  /** A private `NAME=value` file. Exactly one of `file` and `env`. */
  file?: string;
  /** The variables of the running process (a workflow's secrets): the same lookup, no file. */
  env?: Readonly<Record<string, string | undefined>>;
  /** `secret → variable name` overrides. */
  map?: Readonly<Record<string, string>>;
  /** Report what would be stored; write nothing. */
  dryRun?: boolean;
  /** Replace a secret the store already holds (default: keep it). */
  overwrite?: boolean;
}

export interface ImportResult {
  /** Stored (or, in a dry run, would be): `[secret, variable it came from]`. */
  stored: [string, string][];
  /** Already in the store and left alone. */
  kept: string[];
  /** Required by the spec and neither in the file nor in the store. */
  missing: string[];
  /** Variables in the file that no secret of this host reads. */
  unused: string[];
  dryRun: boolean;
}

/** A credentials file readable by anyone else on the machine is refused, as ssh refuses a key. */
export function assertPrivateFile(file: string): void {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(`${file} is not a file`);
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0)
    throw new Error(
      `${file} is readable by other users (mode ${(st.mode & 0o777).toString(8)}): run \`chmod 600 ${file}\` first`,
    );
}

export async function importSecrets(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: ImportOptions,
): Promise<ImportResult> {
  if ((opts.file === undefined) === (opts.env === undefined))
    throw new Error(
      "secrets import reads one source: a file or the environment",
    );
  const vars: Record<string, string | undefined> =
    opts.env ??
    (assertPrivateFile(opts.file!),
    parseEnvFile(fs.readFileSync(opts.file!, "utf8")));
  const required = hostSecretNames(spec);
  const optional = storableOptionalSecretNames(spec);
  const held = new Set(await secretsList(spec, deps));
  const result: ImportResult = {
    stored: [],
    kept: [],
    missing: [],
    unused: [],
    dryRun: opts.dryRun === true,
  };
  const used = new Set<string>();
  for (const secret of [...required, ...optional]) {
    const from = envNamesFor(secret, opts.map).find(
      (n) => vars[n] !== undefined && vars[n] !== "",
    );
    if (from) used.add(from);
    if (held.has(secret) && !opts.overwrite) {
      result.kept.push(secret);
      continue;
    }
    if (!from) {
      if (required.includes(secret) && !held.has(secret))
        result.missing.push(secret);
      continue;
    }
    if (!opts.dryRun)
      await secretsSet(
        spec,
        secret,
        vars[from]!,
        { ...deps, log: () => {} },
        "secrets import",
      );
    result.stored.push([secret, from]);
  }
  // The environment holds everything else too (PATH, HOME…): only a file's
  // leftovers say anything.
  result.unused = opts.env
    ? []
    : Object.keys(vars)
        .filter((n) => !used.has(n))
        .sort();
  return result;
}

export function renderImport(r: ImportResult, hostId: string): string {
  const lines: string[] = [];
  const verb = r.dryRun ? "would store" : "stored";
  for (const [secret, from] of r.stored)
    lines.push(`${verb} ${secret} (from ${from})`);
  for (const s of r.kept)
    lines.push(`kept ${s} (already stored; --overwrite replaces it)`);
  for (const s of r.missing)
    lines.push(
      `missing ${s}: not in the file and not stored (\`hq secrets set ${s} --host ${hostId}\`)`,
    );
  if (r.unused.length)
    lines.push(
      `not used by this host: ${r.unused.join(", ")} (\`--map <secret>=<VARIABLE>\` names one)`,
    );
  if (!lines.length)
    lines.push("nothing to store: the file holds no secret this host reads");
  return lines.join("\n");
}
