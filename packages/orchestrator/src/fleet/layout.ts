import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { issuePath } from "../validate/issues.ts";
import {
  DEFAULT_WORKSPACE_ROOT,
  LocalWorkspaceSchema,
  type FleetWorkspace,
} from "../schema/fleet.ts";

/**
 * Where the checkouts of the fleet are on THIS disk: the layout.
 *
 * Side by side (every repository a folder next to the repository that holds the
 * `.hq/` folder) is the default and the shape of a pod, but it is a choice of the person's disk, not a law: a
 * team may say another in the fleet file's `workspace:` block, and a person
 * may say theirs, narrower, in four places. The first that speaks wins,
 * for the root:
 *
 *   1. `--workspace-root <dir>`   the flag of the fleet verbs
 *   2. `HQ_WORKSPACE_ROOT`        the environment
 *   3. `hq.local.yml`             `workspace.root`, git-ignored, beside the fleet file
 *   4. `factory.yml`                   `workspace.root`
 *   5. `../..`                    next to the repository that holds `.hq/`
 *
 * `workspace.paths` (a checkout whose folder is not its member name) is
 * merged by name: the person's local file wins over the team's, and a path
 * is always read against whichever root won.
 *
 * Nothing here is read inside a pod. A pod puts every repository at
 * `/workspace/<name>` (`podWorkspacePath`, plan.ts) and plans from the fleet
 * file alone; `test/fleet-workspace.test.ts` pins that.
 */

/** The person's own layout file, beside the fleet file. It is never committed. */
const LOCAL_FILE = "hq.local.yml";

/** The environment variable that sets the workspace root. */
export const WORKSPACE_ROOT_ENV = "HQ_WORKSPACE_ROOT";

/** The flag that sets the workspace root, on the fleet verbs. */
export const WORKSPACE_ROOT_FLAG = "workspace-root";

type LayoutSource = "flag" | "env" | "local-file" | "fleet-file" | "default";

export interface Layout {
  /** The folder that holds the checkouts, absolute. */
  root: string;
  /** The root as its source wrote it. */
  rootValue: string;
  /** Which of the five places the root came from. */
  source: LayoutSource;
  /** Member name → folder under `root`, merged from the fleet file and the local file. */
  paths: Readonly<Record<string, string>>;
}

/** What a person may say outside the files. */
export interface LayoutInput {
  /** `--workspace-root`. */
  flag?: string | undefined;
  /** The environment `HQ_WORKSPACE_ROOT` is read from. */
  env?: NodeJS.ProcessEnv | undefined;
  /** What a relative flag or variable is relative to. Default: the current folder. */
  cwd?: string | undefined;
}

export type LayoutResolution =
  | { status: "ok"; layout: Layout }
  | { status: "invalid"; errors: string[] };

/** The layout of an HQ that says nothing: its checkouts are the folders next to it. */
export function defaultLayout(hqRoot: string): Layout {
  return {
    root: path.resolve(path.resolve(hqRoot), DEFAULT_WORKSPACE_ROOT),
    rootValue: DEFAULT_WORKSPACE_ROOT,
    source: "default",
    paths: {},
  };
}

interface LocalRead {
  workspace?: ReturnType<typeof LocalWorkspaceSchema.parse> | undefined;
}

/**
 * The person's `hq.local.yml` beside the fleet file. It may carry `workspace`
 * and nothing else: a second place for team settings would let a file nobody
 * reviews change what the team runs. Absent: nothing. An empty file: nothing.
 */
function readLocalFile(
  hqRoot: string,
): { ok: true; value: LocalRead } | { ok: false; errors: string[] } {
  const file = path.join(path.resolve(hqRoot), LOCAL_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: true, value: {} };
  }
  let raw: unknown;
  try {
    raw = yaml.parse(text);
  } catch (e) {
    return {
      ok: false,
      errors: [`${LOCAL_FILE} is not valid YAML: ${(e as Error).message}`],
    };
  }
  if (raw === null || raw === undefined) return { ok: true, value: {} };
  if (typeof raw !== "object" || Array.isArray(raw))
    return {
      ok: false,
      errors: [
        `${LOCAL_FILE} is a mapping with one key, \`workspace\`: ${LOCAL_FILE} is not that`,
      ],
    };
  const other = Object.keys(raw).filter((k) => k !== "workspace");
  if (other.length)
    return {
      ok: false,
      errors: other.map(
        (k) =>
          `${LOCAL_FILE}: \`${k}\` is not allowed here: this file holds one person's folder layout (\`workspace\`) and nothing that changes what the team runs; put \`${k}\` in the fleet file`,
      ),
    };
  const ws = (raw as { workspace?: unknown }).workspace;
  if (ws === undefined || ws === null) return { ok: true, value: {} };
  const parsed = LocalWorkspaceSchema.safeParse(ws);
  if (!parsed.success)
    return {
      ok: false,
      errors: parsed.error.issues
        .map(
          (i) =>
            `${LOCAL_FILE}: workspace${i.path.length ? `.${issuePath(i.path)}` : ""}: ${i.message}`,
        )
        .sort(),
    };
  return { ok: true, value: { workspace: parsed.data } };
}

/**
 * The layout of the HQ whose root is `hqRoot`. `workspace` is the fleet
 * file's block (absent: none); the local file is read from `hqRoot`; `input`
 * is the flag and the environment. A local file that is not allowed, or a
 * flag or variable that is empty after trimming, is a refusal that says which.
 */
export function resolveLayout(
  hqRoot: string,
  workspace: FleetWorkspace | undefined,
  input: LayoutInput = {},
): LayoutResolution {
  const abs = path.resolve(hqRoot);
  const local = readLocalFile(abs);
  if (!local.ok) return { status: "invalid", errors: local.errors };
  const cwd = input.cwd ?? process.cwd();

  const flag = input.flag;
  if (flag !== undefined && flag.trim() === "")
    return {
      status: "invalid",
      errors: [`--${WORKSPACE_ROOT_FLAG} needs a folder`],
    };
  const fromEnv = input.env?.[WORKSPACE_ROOT_ENV];
  const env =
    fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv : undefined;

  let value: string;
  let source: LayoutSource;
  let root: string;
  if (flag !== undefined) {
    value = flag;
    source = "flag";
    root = path.resolve(cwd, flag);
  } else if (env !== undefined) {
    value = env;
    source = "env";
    root = path.resolve(cwd, env);
  } else if (local.value.workspace?.root !== undefined) {
    value = local.value.workspace.root;
    source = "local-file";
    root = path.resolve(abs, value);
  } else if (workspace !== undefined) {
    value = workspace.root;
    source = "fleet-file";
    root = path.resolve(abs, value);
  } else {
    value = DEFAULT_WORKSPACE_ROOT;
    source = "default";
    root = path.resolve(abs, value);
  }

  const paths = { ...workspace?.paths, ...local.value.workspace?.paths };
  return {
    status: "ok",
    layout: { root, rootValue: value, source, paths },
  };
}

/**
 * The folders an agent started in the HQ may read besides the HQ itself: the
 * folder that holds the checkouts, and any checkout whose `paths` entry leaves
 * it. A folder inside the HQ needs no entry (the agent already reads it). Each
 * is relative to the HQ with a trailing slash, in the order root, then paths
 * by member name. Side by side gives `["../"]`.
 */
export function agentDirectories(hqRoot: string, layout: Layout): string[] {
  const hq = path.resolve(hqRoot);
  const inside = (p: string, base: string) =>
    p === base || p.startsWith(base + path.sep);
  const rel = (p: string) => {
    const r = path.relative(hq, p).split(path.sep).join("/");
    return r.endsWith("/") ? r : `${r}/`;
  };
  const out: string[] = [];
  const add = (p: string) => {
    if (inside(p, hq)) return;
    if (out.some((_, i) => inside(p, path.resolve(hq, out[i]!)))) return;
    out.push(rel(p));
  };
  add(layout.root);
  for (const name of Object.keys(layout.paths).sort())
    add(path.resolve(layout.root, layout.paths[name]!));
  return out;
}

/**
 * `p` with its symbolic links resolved as far as it exists (a folder not made yet keeps
 * its tail), so it compares with what git answers, which is always resolved.
 */
export function resolvedPath(p: string): string {
  const tail: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.join(cur, ...tail);
      tail.unshift(path.basename(cur));
      cur = up;
    }
  }
}

/**
 * `target` relative to the git work tree `top`, `/`-separated, or `null` when it is the
 * top itself or outside it. Both are resolved first: git answers resolved paths.
 */
export function relativeInside(top: string, target: string): string | null {
  const rel = path
    .relative(resolvedPath(top), resolvedPath(target))
    .split(path.sep)
    .join("/");
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel)
    ? null
    : rel;
}
