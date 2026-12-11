import * as fs from "node:fs";
import * as path from "node:path";
import { isSha } from "../schema/fleet.js";
import { FLEET_DIR } from "./fleet-file.js";
import { relativeInside } from "./layout.js";
import { selectTargets, type HqFleet } from "./list.js";
import { runOne, type RunOne } from "./runner.js";

/**
 * `orchestrator fleet clone`: puts the missing siblings next to the HQ
 * repository with the person's OWN git: a plain `git clone <url> <dir>`, so
 * whatever access their git has (a credential helper, an ssh rewrite) is the
 * access used, and no token is ever an argument. A directory that exists is
 * never touched: not cloned over, not reset, not cleaned. `--pull` is the one
 * thing done to a checkout that is there, and it is `git pull --ff-only`: a
 * checkout that cannot fast-forward is reported and left as it was.
 */

export interface CloneOutcome {
  name: string;
  /** Relative to the HQ. */
  path: string;
  /** What happened: fetched, fast-forwarded, already there, in the way (not a checkout), or git said no. */
  action: "cloned" | "pulled" | "present" | "blocked" | "failed";
  detail: string;
}

export interface CloneOptions {
  repos?: readonly string[] | undefined;
  pull: boolean;
  env: NodeJS.ProcessEnv;
  run?: RunOne;
}

export async function fleetClone(
  loaded: HqFleet,
  opts: CloneOptions,
): Promise<{ outcomes: CloneOutcome[]; unknown: string[]; known: string[] }> {
  const run = opts.run ?? runOne;
  const { targets, unknown, known } = selectTargets(loaded, {
    repos: opts.repos,
  });
  const outcomes: CloneOutcome[] = [];
  if (unknown.length) return { outcomes, unknown, known };
  const git = (name: string, cwd: string, args: string[]) =>
    run({ name, argv: ["git", ...args], cwd, env: opts.env });
  const said = (output: string, error?: string) =>
    [error, output.trim()].filter(Boolean).join("\n");

  // One at a time: git may ask the person something, and two questions at
  // once cannot be answered.
  for (const t of targets.filter((x) => !x.hq)) {
    const base = { name: t.name, path: t.path };
    if (t.present) {
      if (!opts.pull) {
        outcomes.push({ ...base, action: "present", detail: "" });
        continue;
      }
      const r = await git(t.name, t.dir, ["pull", "--ff-only"]);
      outcomes.push({
        ...base,
        action: r.ok ? "pulled" : "failed",
        detail: r.ok
          ? ""
          : `git pull --ff-only said no; the checkout is as it was\n${said(r.output, r.error)}`,
      });
      continue;
    }
    if (fs.existsSync(t.dir)) {
      outcomes.push({
        ...base,
        action: "blocked",
        detail:
          "a directory is there and it is not a git checkout; it was left as it is (move it away, then run this again)",
      });
      continue;
    }
    const refusal = await insideHqRefusal(loaded.hq.root, t.dir, (args) =>
      git(t.name, loaded.hq.root, args),
    );
    if (refusal !== null) {
      outcomes.push({ ...base, action: "blocked", detail: refusal });
      continue;
    }
    // A layout's root (`repos`) may not exist yet.
    fs.mkdirSync(path.dirname(t.dir), { recursive: true });
    const cloned = await git(t.name, path.dirname(t.dir), [
      "clone",
      "--",
      t.url,
      t.dir,
    ]);
    if (!cloned.ok) {
      outcomes.push({
        ...base,
        action: "failed",
        detail: `git clone ${t.url} failed\n${said(cloned.output, cloned.error)}`,
      });
      continue;
    }
    // A commit pin stays on the repository's default branch: a person works
    // on a branch, and the pinned commit is one `git checkout` away.
    if (isSha(t.ref)) {
      outcomes.push({
        ...base,
        action: "cloned",
        detail: `on its default branch (the fleet pins commit ${t.ref.slice(0, 12)})`,
      });
      continue;
    }
    const out = await git(t.name, t.dir, ["checkout", t.ref, "--"]);
    outcomes.push({
      ...base,
      action: out.ok ? "cloned" : "failed",
      detail: out.ok
        ? `at ${t.ref}`
        : `cloned, but \`git checkout ${t.ref}\` failed; the clone is kept\n${said(out.output, out.error)}`,
    });
  }
  return { outcomes, unknown, known };
}

/**
 * A checkout made INSIDE the HQ (`workspace.root: repos`) is a repository in a
 * repository: left unignored, `git add .` records it as a gitlink and the next
 * person finds an empty folder. So a clone into the HQ is made only where git
 * ignores the folder, and never where git already tracks files. Answers why
 * not, or `null`. A target outside the HQ, or an HQ that is not a git
 * checkout, has nothing to say.
 */
async function insideHqRefusal(
  hqRoot: string,
  target: string,
  git: (
    args: string[],
  ) => Promise<{ ok: boolean; code: number | null; output: string }>,
): Promise<string | null> {
  const top = await git(["rev-parse", "--show-toplevel"]);
  if (!top.ok || top.output.trim() === "") return null;
  // The HQ's git work tree: the HQ itself, or the repository an embedded HQ (`.hq/`) lives in.
  const rel = relativeInside(top.output.trim(), path.resolve(hqRoot, target));
  if (rel === null) return null;
  const abs = path.resolve(hqRoot, target);
  const tracked = await git(["ls-files", "--", abs]);
  if (tracked.ok && tracked.output.trim() !== "")
    return `${rel} holds files the HQ's git tracks; a checkout is not made over them (move them away or choose another workspace root), and nothing was cloned`;
  const ignored = await git(["check-ignore", "-q", "--", abs]);
  if (!ignored.ok && ignored.code === 1)
    return `${rel} is inside the HQ and git does not ignore it, so it would be committed as part of the HQ; add \`${ignorable(rel)}/\` to the HQ's .gitignore, then run this again`;
  return null;
}

/** The folder to name in the `.gitignore` line for `rel`: the first folder, but never the `.hq/` folder itself (that is the HQ). */
function ignorable(rel: string): string {
  const parts = rel.split("/");
  return parts[0] === FLEET_DIR && parts.length > 1
    ? parts.slice(0, 2).join("/")
    : parts[0]!;
}

export function cloneFailed(outcomes: readonly CloneOutcome[]): boolean {
  return outcomes.some((o) => o.action === "failed" || o.action === "blocked");
}

export function renderClone(
  outcomes: readonly CloneOutcome[],
  pull: boolean,
): string {
  if (outcomes.length === 0) return "the fleet lists no sibling repository";
  if (outcomes.every((o) => o.action === "present"))
    return `every sibling is checked out (${outcomes.length}); nothing to do${pull ? "" : " (--pull fast-forwards them)"}`;
  return outcomes
    .map((o) => {
      const [first, ...rest] = o.detail.split("\n");
      const head = `${o.action}: ${o.name} (${o.path})${first ? ` ${first}` : ""}`;
      return [head, ...rest.map((l) => `  ${l}`)].join("\n");
    })
    .join("\n");
}
