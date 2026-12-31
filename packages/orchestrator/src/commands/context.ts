import type { GatewayDataIo } from "../host/gateway-data.ts";
import type { ContainerDeps } from "../container/deps.ts";
import type { RunOne } from "../fleet/runner.ts";
import type { HostEngineDeps } from "../host/deps.ts";
import type { TailscaleCli } from "../host/tailnet.ts";
import type { InfraIo } from "../infra/driver.ts";
import type { ReadinessProbes } from "../doctor/readiness.ts";
import type { WhereProbes } from "../where/where.ts";

/**
 * What every verb handler receives, and the one way a handler says "the command
 * was wrong". This module imports types only: the CLI loads it before it knows
 * which verb runs, and `help` must not load the engine to print a list.
 */

/** The CLI's streams and seams. Tests inject fakes for the seams; the CLI binds the real ones. */
export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  /** stdin as text, for `secrets set` (the value is never an argument). */
  readStdin?: () => Promise<string>;
  /** The host engine's external seams; tests inject fakes, the CLI binds the real ones. */
  engineDeps?: HostEngineDeps;
  /** The container engine's seams (a superset of the host engine's). */
  containerDeps?: ContainerDeps;
  /** This device's Tailscale client, which `doctor` reads a pod's connection from (tests inject a fake; the CLI binds the real one). */
  tailscale?: TailscaleCli;
  /** The probes of `doctor --host`'s readiness section (tests inject fakes; the CLI binds the real ones). */
  readiness?: ReadinessProbes;
  /** The probes of `where` (tests inject fakes; the CLI binds the real ones). */
  where?: WhereProbes;
  /** `gateway backup` and `gateway restore` on the host (tests; the CLI binds the real ones). */
  gatewayData?: GatewayDataIo;
  /** The `infra` verbs' process runner (tests; the CLI binds the real one). */
  infra?: InfraIo;
  /** The HTTP client of the verbs that ask Cloudflare or GitHub directly (`infra token-check`, `previews`, `ci audit`; tests inject a fake). */
  fetch?: typeof fetch;
  /** The clock `infra previews` and `fleet run` take times from (tests). */
  now?: () => Date;
  /** The process runner of `fleet clone|exec|run` (tests). */
  runOne?: RunOne;
}

/** A parsed flag value: a string option, a repeated one, or a bare one. */
export type FlagValue = string | boolean | string[] | undefined;

/** The context of one verb run. */
export interface VerbContext {
  /** The positionals after the verb path (words after a `--` come last). */
  args: string[];
  /** The verb's flags, as `node:util` `parseArgs` returns them for the verb's options. */
  flags: Readonly<Record<string, FlagValue>>;
  /** The raw words after the verb path, for verbs that read past `--` (`fleet exec`). */
  argv: string[];
  io: Io;
}

export type VerbHandler = (ctx: VerbContext) => Promise<number>;

/** The command was wrong: the CLI prints `error: <message>` and the verb's usage, and exits 2. */
export class UsageError extends Error {
  override name = "UsageError";
}

/** A string flag's value (the last one when it repeats), else undefined. */
export function flagString(
  flags: VerbContext["flags"],
  name: string,
): string | undefined {
  const v = flags[name];
  if (Array.isArray(v)) return v[v.length - 1];
  return typeof v === "string" ? v : undefined;
}

/** Every value of a flag that may repeat (`--repo a --repo b`). */
export function flagValues(
  flags: VerbContext["flags"],
  name: string,
): string[] {
  const v = flags[name];
  if (Array.isArray(v)) return [...v];
  return typeof v === "string" ? [v] : [];
}

/** A comma list, trimmed, empty items dropped: `a, b,,c` is three. Every value of a repeated flag is split. */
export function commaList(value: FlagValue): string[] {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [value]
      : [];
  return values
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

/** `--json` prints the value as JSON, else the rendered text. */
export function emit<T>(
  io: Io,
  json: boolean,
  value: T,
  render: (value: T) => string,
): void {
  io.out(json ? JSON.stringify(value, null, 2) : render(value));
}
