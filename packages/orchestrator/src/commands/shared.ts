import * as fs from "node:fs";
import { defaultContainerDeps, type ContainerDeps } from "../container/deps.ts";
import { defaultDeps, type HostEngineDeps } from "../host/deps.ts";
import { hostSpecPath, loadHostSpec } from "../host/spec-file.ts";
import { isHostRefForm } from "../fleet/host-ref.ts";
import type { HostSpec } from "../schema/host.ts";
import {
  flagString,
  UsageError,
  type Io,
  type VerbContext,
} from "./context.ts";

/**
 * The seams and guards the verb handlers share: the engine's dependencies
 * (the injected fakes, else the real ones), `--host` read into a host spec,
 * stdin and the job summary. Loaded by the handlers, never by `help`.
 */

export function engineDeps(io: Io): HostEngineDeps {
  return io.engineDeps ?? { ...defaultDeps(io.env), log: io.out };
}

export function containerDeps(io: Io): ContainerDeps {
  return io.containerDeps ?? { ...defaultContainerDeps(io.env), log: io.out };
}

/**
 * `--host <id>`, loaded: the id, the engine's dependencies and the host spec.
 * No `--host` is a usage error with `message` (the verb's own words).
 */
export function hostVerb(
  ctx: VerbContext,
  message: string,
): { id: string; deps: HostEngineDeps; spec: HostSpec } {
  const id = flagString(ctx.flags, "host");
  if (!id) throw new UsageError(message);
  const deps = engineDeps(ctx.io);
  return { id, deps, spec: loadHostSpec(id, deps.root) };
}

/**
 * `--host` takes what every verb's `--host` takes: a host id
 * (`hosts/<id>.yml` under FACTORY_ROOT), a path to a .yml, or one of the
 * `host.ref` (a path or a repository reference) — so the reusable workflow passes its `host` input
 * to `validate`, `plan` and the verb verbatim. `null` = the id
 * did not load (already reported).
 */
export function hostOption(
  io: Io,
  host: string | undefined,
): { hostSpec?: { spec: HostSpec; source: string }; hostRef?: string } | null {
  if (!host) return {};
  if (isHostRefForm(host)) return { hostRef: host };
  const root = engineDeps(io).root;
  try {
    return {
      hostSpec: {
        spec: loadHostSpec(host, root),
        source: hostSpecPath(host, root),
      },
    };
  } catch (e) {
    io.err(`error: ${(e as Error).message}`);
    return null;
  }
}

/** stdin as text: the injected reader, else the process's. */
export function readStdin(io: Io): Promise<string> {
  return (io.readStdin ?? defaultReadStdin)();
}

async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function appendSummary(io: Io, summary: string): void {
  if (!io.env.GITHUB_STEP_SUMMARY) return;
  try {
    fs.appendFileSync(io.env.GITHUB_STEP_SUMMARY, summary);
  } catch (e) {
    io.err(
      `warning: could not append the job summary: ${(e as Error).message}`,
    );
  }
}
