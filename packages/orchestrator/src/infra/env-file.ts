import * as fs from "node:fs";
import { sharedMasker } from "../providers/secrets/mask.js";

/**
 * The reserved program output `__env`: the environment a stage's application
 * needs (database address, keys it generated, names), a flat record of strings.
 * It may hold secrets, so it is NEVER printed and never reaches the plain
 * outputs: the binary drops `_`-prefixed outputs from its outputs file, so the
 * program (`repo-entry.ts`) writes it to a 0600 file in the work folder, the
 * engine reads and removes that file, and the only way out is a 0600 file the
 * caller names (`infra deploy --env-out`), whose values are masked first.
 */
export const ENV_OUTPUT = "__env";
/** The variable naming the file the program writes the environment to (set only for a deploy that asked for it). */
export const ENV_FILE_VARIABLE = "ORCHESTRATOR_ENV_FILE";
/** Where, in a stage's work folder, that file goes. */
export const ENV_FILE_NAME = "stage-env.json";

const KEY = /^[A-Z_][A-Z0-9_]*$/;

export function parseEnvOutput(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error(`${ENV_OUTPUT} must be a record of strings`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!KEY.test(k))
      throw new Error(`${ENV_OUTPUT}: \`${k}\` is not an environment name`);
    if (typeof v !== "string")
      throw new Error(`${ENV_OUTPUT}: \`${k}\` must be a string`);
    out[k] = v;
  }
  return out;
}

/** A dotenv line: plain when safe, else double-quoted with the escapes a shell `source` and dotenv readers share. */
export function dotenvLine(key: string, value: string): string {
  if (/[\r\n]/.test(value))
    throw new Error(
      `${key} holds a newline: an environment file cannot carry one portably, so store it base64-encoded`,
    );
  if (/^[A-Za-z0-9_./:@%+=,-]*$/.test(value)) return `${key}=${value}`;
  const q = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`");
  return `${key}="${q}"`;
}

/**
 * Write the environment to `file` (mode 0600, created exclusively then
 * replaced), after registering every value with the masker and, on GitHub
 * Actions, with the runner's own `::add-mask::`.
 */
export type EnvFormat = "shell" | "docker";

/** A line `docker run --env-file` reads: the value verbatim (Docker does not unquote), so a newline cannot be carried. */
export function dockerEnvLine(key: string, value: string): string {
  if (/[\r\n]/.test(value))
    throw new Error(
      `${key} holds a newline: an environment file cannot carry one portably, so store it base64-encoded`,
    );
  return `${key}=${value}`;
}

export function writeEnvFile(
  file: string,
  env: Record<string, string>,
  log: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
  format: EnvFormat = "shell",
): void {
  const values = Object.values(env).filter((v) => v.length >= 8);
  sharedMasker.add(values);
  if (process.env.GITHUB_ACTIONS === "true")
    for (const v of values)
      for (const line of v.split("\n"))
        if (line.length >= 8)
          log(`::add-mask::${line.replace(/%/g, "%25").replace(/\r/g, "%0D")}`);
  const body = `${Object.entries(env)
    .map(([k, v]) =>
      format === "docker" ? dockerEnvLine(k, v) : dotenvLine(k, v),
    )
    .join("\n")}\n`;
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}

/**
 * Write ONE stored value, raw, to `file` (0600): what a workflow reads back
 * with `$(cat file)` for a key it must hand to another tool. The value is
 * registered with the masker and, on GitHub Actions, the runner's own
 * `::add-mask::` first, and it is never printed.
 */
export function writeSecretFile(
  file: string,
  value: string,
  log: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
): void {
  sharedMasker.add([value]);
  if (process.env.GITHUB_ACTIONS === "true")
    for (const line of value.split("\n"))
      if (line.length >= 8)
        log(`::add-mask::${line.replace(/%/g, "%25").replace(/\r/g, "%0D")}`);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, value, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}
