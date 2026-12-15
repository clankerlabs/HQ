import type { AppDefinition, SecretGenerator } from "../index.js";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { encodeSecretName, decodeSecretName } from "./names.js";
import { wrapValue } from "./secrets.js";
import { recordStoredOrWarn } from "./secret-meta.js";
import type { RepoInfra } from "./repo.js";

/**
 * A repository's DECLARED secrets: the `secrets` block of its `orchestrator.app`
 * (see `SecretDeclaration` in the framework). The names are what its environments
 * read with `ctx.secret(...)`; a name is required unless the declaration says
 * `required: false`, and a stage must hold every required one before anything is
 * planned. A declaration may say `generate`, and `orchestrator infra secrets ensure`
 * then mints the value on the runner and never prints it.
 *
 * Names only ever leave this file: the checks print names and descriptions, never
 * a stored value.
 */

/** The values `generate` may name: what the runner can mint, and how. */
export const GENERATORS = {
  "random-hex-16": () => randomBytes(16).toString("hex"),
  "random-hex-32": () => randomBytes(32).toString("hex"),
  "random-base64url-32": () => randomBytes(32).toString("base64url"),
  uuid: () => randomUUID(),
} as const satisfies Record<SecretGenerator, () => string>;

type GeneratorName = SecretGenerator;

/** The same names `orchestrator infra secrets set` accepts. */
const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

export interface DeclaredSecret {
  name: string;
  description?: string | undefined;
  required: boolean;
  generate?: GeneratorName | undefined;
}

export interface SecretsSchema {
  /** Where it was declared (for messages). */
  file: string;
  /** In the declaration's order. */
  secrets: DeclaredSecret[];
}

export type LoadedSchema =
  | { kind: "none" }
  | { kind: "ok"; schema: SecretsSchema };

/**
 * The secrets an app declares, or "none" when it has no `secrets` block (then nothing is
 * checked up front and any name may be read).
 */
export function declaredSecrets(
  def: AppDefinition,
  config: string,
): LoadedSchema {
  if (def.secrets === undefined) return { kind: "none" };
  return {
    kind: "ok",
    schema: {
      file: `${path.basename(config)} (secrets)`,
      secrets: Object.entries(def.secrets).map(([name, d]) => ({
        name,
        description: d.description,
        required: d.required !== false,
        generate: d.generate,
      })),
    },
  };
}

export interface SecretsCheck {
  /** Required names the stage does not hold. */
  missing: DeclaredSecret[];
  /** Optional names it does not hold. */
  optionalMissing: DeclaredSecret[];
  /** Declared names it holds. */
  present: string[];
}

/** Compare the declaration with the NAMES a stage holds (an empty value is not held). */
export function checkSecrets(
  schema: SecretsSchema,
  held: ReadonlySet<string>,
): SecretsCheck {
  const out: SecretsCheck = { missing: [], optionalMissing: [], present: [] };
  for (const s of schema.secrets) {
    if (held.has(s.name)) out.present.push(s.name);
    else (s.required ? out.missing : out.optionalMissing).push(s);
  }
  return out;
}

/** The names a stage reads (its own and the app-wide fallback), never a value. */
export async function heldSecretNames(infra: RepoInfra): Promise<Set<string>> {
  const held = new Set<string>();
  for (const [stored, value] of Object.entries(
    await infra.driver.listSecrets(),
  )) {
    const name = decodeSecretName(stored);
    if (name !== undefined && value !== "") held.add(name);
  }
  return held;
}

export interface Where {
  /** The config path as the caller wrote it (it goes into the commands we print). */
  config: string;
  stage: string;
}

/** The exact commands that set each name, one per line. Names only. */
function setCommands(names: readonly string[], where: Where): string[] {
  return names.map(
    (n) =>
      `  orchestrator infra secrets set ${n} --config ${where.config} --stage ${where.stage}`,
  );
}

/** The message for a stage that lacks required names: all of them at once, with the commands. */
export function renderMissing(
  schema: SecretsSchema,
  missing: readonly DeclaredSecret[],
  app: string,
  where: Where,
  o: { suggestEnsure?: boolean } = {},
): string {
  const lines = [
    `${missing.length} required secret${missing.length === 1 ? " is" : "s are"} not set for ${app}/${where.stage} (declared in ${schema.file}):`,
    ...missing.map(
      (m) =>
        `  ${m.name}${m.description ? ` — ${m.description}` : ""}${m.generate ? ` [can be generated: ${m.generate}]` : ""}`,
    ),
    "set each one (the value on standard input):",
    ...setCommands(
      missing.map((m) => m.name),
      where,
    ),
  ];
  if (o.suggestEnsure !== false) {
    const ensurable = missing.some((m) => m.generate);
    lines.push(
      `or let the orchestrator ${ensurable ? "generate what it can and " : ""}store what you give it in a private (0600) values file:`,
      `  orchestrator infra secrets ensure --config ${where.config} --stage ${where.stage} [--values-file <file>]`,
    );
  }
  return lines.join("\n");
}

/**
 * The preflight of `infra diff` and `infra deploy`: when the repository declares
 * its secrets, every required one must be held before anything is planned. No
 * file, nothing to check.
 */
export async function preflightSecrets(
  infra: RepoInfra,
  where: Where,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const loaded = declaredSecrets(infra.definition, where.config);
  if (loaded.kind === "none") return { ok: true };
  const { missing } = checkSecrets(loaded.schema, await heldSecretNames(infra));
  if (!missing.length) return { ok: true };
  return {
    ok: false,
    message: renderMissing(
      loaded.schema,
      missing,
      infra.definition.name,
      where,
    ),
  };
}

// ── `ensure` ────────────────────────────────────────────────────────────────

/**
 * Read `NAME=value` lines from a values file. The file must be a regular file
 * only its owner can read: a values file holds credentials, and one that others
 * can read is refused before a byte of it is. Errors name the line, never the value.
 */
export function readValuesFile(
  file: string,
  declared: ReadonlySet<string>,
): { values: Record<string, string>; errors: string[] } {
  const errors: string[] = [];
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { values: {}, errors: [`values file ${file} does not exist`] };
  }
  if (!st.isFile())
    return {
      values: {},
      errors: [`values file ${file} is not a regular file (a link is refused)`],
    };
  if (st.mode & 0o077)
    return {
      values: {},
      errors: [
        `values file ${file} is readable by other users (mode ${(st.mode & 0o777).toString(8)}): run \`chmod 600 ${file}\` and try again; nothing was read`,
      ],
    };
  const values: Record<string, string> = {};
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const eq = line.indexOf("=");
    const name = eq > 0 ? line.slice(0, eq).trim() : "";
    if (!SECRET_NAME.test(name)) {
      errors.push(`${file}:${i + 1}: expected NAME=value`);
      return;
    }
    if (!declared.has(name)) {
      errors.push(
        `${file}:${i + 1}: \`${name}\` is not declared in the secrets schema`,
      );
      return;
    }
    if (name in values) {
      errors.push(`${file}:${i + 1}: \`${name}\` appears twice`);
      return;
    }
    const value = line.slice(eq + 1).trim();
    if (!value) {
      errors.push(`${file}:${i + 1}: \`${name}\` has an empty value`);
      return;
    }
    values[name] = value;
  });
  return { values, errors };
}

export interface EnsureResult {
  /** name -> how it was set. */
  set: { name: string; from: "generated" | "values file" }[];
  alreadySet: string[];
  /** Optional names left unset (nothing to give them). */
  skipped: string[];
  /** Required names still missing: nothing generated them and the values file did not hold them. */
  missing: DeclaredSecret[];
}

/**
 * Store what the schema declares and the stage lacks: a value from the values
 * file, else a generated one (`x-generate`). Names already held are left alone
 * (a re-run never rotates a key). Values go to the store on stdin only.
 */
export async function ensureSecrets(
  infra: RepoInfra,
  schema: SecretsSchema,
  o: {
    values?: Record<string, string>;
    allStages?: boolean;
    /** What the record of each write is made from (infra/secret-meta.ts). */
    record?: {
      env: NodeJS.ProcessEnv;
      now: Date;
      warn: (line: string) => void;
    };
  },
): Promise<EnsureResult> {
  const held = o.allStages
    ? new Set(
        Object.keys(await infra.driver.listFallbackSecrets())
          .map(decodeSecretName)
          .filter((n): n is string => n !== undefined),
      )
    : await heldSecretNames(infra);
  const result: EnsureResult = {
    set: [],
    alreadySet: [],
    skipped: [],
    missing: [],
  };
  for (const s of schema.secrets) {
    if (held.has(s.name)) {
      result.alreadySet.push(s.name);
      continue;
    }
    const given = o.values?.[s.name];
    const value =
      given !== undefined
        ? given
        : s.generate
          ? GENERATORS[s.generate]()
          : undefined;
    if (value === undefined) {
      if (s.required) result.missing.push(s);
      else result.skipped.push(s.name);
      continue;
    }
    await infra.driver.setSecret(encodeSecretName(s.name), wrapValue(value), {
      fallback: o.allStages === true,
    });
    if (o.record)
      await recordStoredOrWarn(
        infra.driver,
        s.name,
        {
          source: "infra secrets ensure",
          env: o.record.env,
          now: o.record.now,
          fallback: o.allStages === true,
        },
        o.record.warn,
      );
    result.set.push({
      name: s.name,
      from: given !== undefined ? "values file" : "generated",
    });
  }
  return result;
}
