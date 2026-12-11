import * as fs from "node:fs";
import * as path from "node:path";
import type { DoctorFinding } from "./doctor.js";
import type { AppDefinition } from "./index.js";
import { declaredSecrets } from "./infra/secrets-schema.js";
import { CONFIG_FILE, configPath } from "./repo-files.js";

/**
 * The secrets part of `orchestrator doctor --dir`: do the secrets the
 * environments READ (`ctx.secret("X")`, `ctx.optionalSecret("X")` with a
 * literal name, found in the text of `infra/**.ts`) and the secrets the
 * repository DECLARES (`.orchestrator/secrets.schema.json`) agree?
 *
 *   read, not declared                    warn: `infra secrets check` and the deploy preflight cannot name it
 *   read with ctx.secret, x-optional      warn: the run fails when it is absent
 *   declared, read nowhere                warn: a stale line (a name a workflow or script fetches with
 *                                         `orchestrator infra secrets get|set NAME` counts as read, and a
 *                                         config that reads a name it computes is not judged)
 *
 * The check reads text, like the rest of the repository doctor: a name built in
 * code is invisible to it, and the report says so by saying nothing about it.
 */

export function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const CALL = /(?<!pulumi)\.(secret|optionalSecret)\(/g;
const LITERAL =
  /(?<!pulumi)\.(secret|optionalSecret)\(\s*(["'`])([^"'`$\\\s]+)\2\s*\)/g;

function walk(
  dir: string,
  accept: (f: string) => boolean,
  depth = 4,
): string[] {
  if (!fs.existsSync(dir) || depth < 0) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory())
      return e.name === "node_modules" || e.name.startsWith(".")
        ? []
        : walk(full, accept, depth - 1);
    return accept(e.name) ? [full] : [];
  });
}

interface SecretReads {
  /** name -> files, and whether any call read it with ctx.secret (required). */
  literal: Map<string, { files: Set<string>; required: boolean }>;
  /** Calls whose name is not a literal. */
  dynamic: number;
}

function readsOf(dir: string): SecretReads {
  const out: SecretReads = { literal: new Map(), dynamic: 0 };
  const files = fs.existsSync(configPath(dir)) ? [configPath(dir)] : [];
  for (const file of files) {
    const text = stripComments(fs.readFileSync(file, "utf8"));
    const rel = path.relative(dir, file).split(path.sep).join("/");
    const total = [...text.matchAll(CALL)].length;
    let literal = 0;
    for (const m of text.matchAll(LITERAL)) {
      literal++;
      const e = out.literal.get(m[3]!) ?? { files: new Set(), required: false };
      e.files.add(rel);
      if (m[1] === "secret") e.required = true;
      out.literal.set(m[3]!, e);
    }
    out.dynamic += total - literal;
  }
  return out;
}

/** Names fetched or stored by the repository's own workflows and scripts. */
function externalReads(dir: string): Set<string> {
  const names = new Set<string>();
  const files = [
    ...walk(
      path.join(dir, ".github", "workflows"),
      (f) => /\.ya?ml$/.test(f),
      1,
    ),
    ...walk(path.join(dir, "scripts"), () => true, 2),
    ...(fs.existsSync(path.join(dir, "package.json"))
      ? [path.join(dir, "package.json")]
      : []),
  ];
  for (const f of files) {
    let text: string;
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(
      /\bsecrets\s+(?:get|set)\s+([A-Za-z][A-Za-z0-9_]*)/g,
    ))
      names.add(m[1]!);
  }
  return names;
}

export function checkDeclaredSecrets(
  dir: string,
  def?: AppDefinition,
): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const add = (
    level: DoctorFinding["level"],
    message: string,
    files?: string[],
  ) =>
    findings.push({
      area: "secrets",
      level,
      message,
      ...(files ? { files } : {}),
    });
  const reads = readsOf(dir);
  const SECRETS_SCHEMA_FILE_REL = CONFIG_FILE;
  const loaded = def
    ? declaredSecrets(def, configPath(dir))
    : ({ kind: "none" } as const);
  if (loaded.kind === "none") {
    if (reads.literal.size)
      add(
        "warn",
        `the environments read ${reads.literal.size} secret(s) (${[...reads.literal.keys()].join(", ")}) but ${CONFIG_FILE} has no \`secrets\` block: \`orchestrator infra secrets check\` and the deploy preflight cannot name what is missing`,
        [CONFIG_FILE],
      );
    return findings;
  }
  const declared = new Map(loaded.schema.secrets.map((s) => [s.name, s]));
  let problems = 0;
  for (const [name, r] of reads.literal) {
    const files = [...r.files];
    const d = declared.get(name);
    if (!d) {
      problems++;
      add(
        "warn",
        `${files.join(", ")} reads secret \`${name}\`, but ${SECRETS_SCHEMA_FILE_REL} does not declare it: add it (required unless the stage can run without it)`,
        [...files, SECRETS_SCHEMA_FILE_REL],
      );
    } else if (r.required && !d.required) {
      problems++;
      add(
        "warn",
        `${files.join(", ")} reads \`${name}\` with ctx.secret, which fails when it is absent, but ${SECRETS_SCHEMA_FILE_REL} declares it \`required: false\`: make it required, or read it with ctx.optionalSecret`,
        [...files, SECRETS_SCHEMA_FILE_REL],
      );
    }
  }
  const external = externalReads(dir);
  if (reads.dynamic === 0)
    for (const d of declared.values())
      if (!reads.literal.has(d.name) && !external.has(d.name)) {
        problems++;
        add(
          "warn",
          `${SECRETS_SCHEMA_FILE_REL} declares \`${d.name}\`, but nothing in the config reads it and no workflow or script fetches it: remove it, or read it`,
          [SECRETS_SCHEMA_FILE_REL],
        );
      }
  if (!problems)
    add(
      "ok",
      `${SECRETS_SCHEMA_FILE_REL}: ${declared.size} secret(s) declared (${loaded.schema.secrets.filter((s) => s.required).length} required), agreeing with what the config reads`,
    );
  return findings;
}
