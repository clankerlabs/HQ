// The engine behind `pod_run` and `pod_status`.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BoardCall } from "../client/client.ts";
import { cancellation } from "../client/http.ts";
import type { Thread } from "../client/wire.ts";

// The engine is beside this client in an HQ checkout (packages/orchestrator), as hq finds it;
// HQ_ORCHESTRATOR names another entry file. A pod carries none: the tools then say where to run.
function engineBin(env = process.env): string | null {
  const file =
    env.HQ_ORCHESTRATOR ||
    fileURLToPath(
      new URL("../../../orchestrator/bin/orchestrator.js", import.meta.url),
    );
  return existsSync(file) ? file : null;
}

// The HQ the engine reads its host specs from: FACTORY_ROOT when set, else the checkout the engine is
// in when that is an HQ (it has `.hq/`), so an agent working in a sibling checkout reaches it.
function engineEnv(bin: string, env = process.env): NodeJS.ProcessEnv {
  if (env.FACTORY_ROOT || env.HQ_ORCHESTRATOR) return env;
  const hq = path.resolve(path.dirname(bin), "..", "..", "..");
  return existsSync(path.join(hq, ".hq")) ? { ...env, FACTORY_ROOT: hq } : env;
}

// The last `max` characters of a stream, with a note of what was cut.
function tail(text: string, max = 16_000): string {
  return text.length <= max
    ? text
    : `[… ${text.length - max} characters before]\n${text.slice(-max)}`;
}

// Runs `orchestrator <args>`. The engine's own exit code comes back.
// An aborted `signal` sends the engine SIGTERM: it stops what it started (a pod run stops in the pod).
interface Ran {
  code: number;
  out: string;
  err: string;
}
function engine(
  args: string[],
  { cwd, signal }: { cwd?: string; signal?: AbortSignal } = {},
): Promise<Ran> {
  const bin = engineBin();
  if (!bin)
    return Promise.reject(
      new Error(
        "the engine is not here: pod_run and pod_status run where your HQ is (pnpm hq …), not in a pod",
      ),
    );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: engineEnv(bin),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stop = () => child.kill("SIGTERM");
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    child.on("close", () => signal?.removeEventListener("abort", stop));
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => {
      err += c;
      if (err.length > 1_000_000) err = err.slice(-200_000);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
  });
}

// `pod run … --json`: the record on stdout whatever the command's exit code; anything else is the
// engine refusing, and its last lines say why.
export interface PodRunArgs {
  host: string;
  user: string;
  command: string[];
  repo?: string;
  entry?: string;
  dir?: string;
  env?: string[];
  download?: string[];
  junit?: string[];
  keep?: boolean;
  install?: boolean;
  post?: string;
  re?: string;
}
interface RunRecord {
  summary: string;
  [field: string]: unknown;
}
export async function podRun(board: BoardCall, a: PodRunArgs) {
  const flags = ["--host", a.host, "--user", a.user];
  if (a.repo) flags.push("--repo", a.repo);
  if (a.entry) flags.push("--entry", a.entry);
  const dir = path.resolve(a.dir || process.cwd());
  flags.push("--dir", dir);
  for (const n of a.env ?? []) flags.push("--env", n);
  for (const g of a.download ?? []) flags.push("--download", g);
  for (const g of a.junit ?? []) flags.push("--junit", g);
  if (a.keep) flags.push("--keep");
  if (a.install) flags.push("--install");
  // A cancel stops the run, in the pod too: a test run is safe to stop, unlike a board change.
  const signal = cancellation.getStore();
  const r = await engine(
    ["pod", "run", ...flags, "--json", "--", ...a.command],
    { cwd: dir, signal },
  );
  if (signal?.aborted)
    throw new Error(
      "pod run cancelled: the run was stopped in the pod and its folder removed",
    );
  let record: RunRecord;
  try {
    record = JSON.parse(r.out);
  } catch {
    throw new Error(
      `pod run did not run (exit ${r.code}):\n${tail(r.err, 4000)}`,
    );
  }
  const result = { ...record, output: tail(r.err) };
  if (!a.post && !a.re) return result;
  const where = a.re ? { re: a.re } : { channel: a.post };
  const { message } = await board<Thread>("POST", "/messages", {
    ...where,
    text: record.summary,
  });
  return { ...result, posted: message?.id ?? null };
}

/** The runs made from this machine, or one of them. */
export async function podRuns(id?: string): Promise<{ runs: unknown[] }> {
  const r = await engine([
    "pod",
    "runs",
    "--json",
    ...(id ? ["--run", id] : []),
  ]);
  if (r.code !== 0) throw new Error(tail(r.err || r.out, 4000));
  const parsed = JSON.parse(r.out);
  return { runs: Array.isArray(parsed) ? parsed : [parsed] };
}
