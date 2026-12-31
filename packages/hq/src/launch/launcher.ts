// An hq that a person installed is a launcher. In an HQ it hands the whole command line to that HQ's own packages/hq, which
// runs that HQ's own coordinator and engine: a team that changed its copy runs its copy, and nothing has to be published.
// (Turborepo, Nx and the Angular CLI do the same.) That is running the folder's code with this person's environment, so it
// happens only for a folder that this user owns and has trusted (`hq trust`, src/launch/trust.ts; the folders the engine's `init`,
// `setup` and `bootstrap` create are trusted as they are made), and never for --help, version, trust or untrust. Everywhere
// else it runs what it carries. It never asks a question. HQ_HANDOVER=0 keeps it from handing over.
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { upwards } from "./locate.ts";
import { isInstalled, PACKAGE_DIR, type Env } from "./programs.ts";
import { findHq, hqAt, isOwned, isTrusted, trustFolder } from "./trust.ts";

const NEVER_HANDED_OVER: readonly (string | undefined)[] = [
  undefined,
  "--help",
  "-h",
  "version",
  "--version",
  "trust",
  "untrust",
];

/** What the launcher does with the HQ it is in. */
export type Handover =
  | { kind: "run"; root: string; bin: string }
  /** It will not run that HQ's code. */
  | { kind: "refuse"; root: string; why: "owner" | "untrusted" };

/** Null: not a launcher, not in an HQ, told not to, or a verb that is never handed over. */
export function handoverOf(
  env: Env,
  verb: string | undefined,
): Handover | null {
  if (
    env.HQ_HANDOVER === "0" ||
    !isInstalled(env) ||
    NEVER_HANDED_OVER.includes(verb)
  )
    return null;
  const hq = findHq(process.cwd());
  if (!hq || hq.bin === realpathSync.native(ownBin)) return null;
  if (!isOwned(hq.root)) return { kind: "refuse", root: hq.root, why: "owner" };
  if (!isTrusted(hq.root, env))
    return { kind: "refuse", root: hq.root, why: "untrusted" };
  return { kind: "run", ...hq };
}
const ownBin = path.join(PACKAGE_DIR, "bin", "hq.mjs");

/** The engine's verbs that make an HQ's folder. */
const CREATING_VERBS = ["init", "setup", "bootstrap"];

/**
 * The folder such a verb is about to make an HQ of, read before it runs: the nearest one from `--dir` (else the working
 * folder) up that holds an hq of its own. Null when it held `.hq/` already: then it is not the user's own making.
 */
export function folderToMake(argv: readonly string[]): string | null {
  if (!CREATING_VERBS.includes(argv[0] ?? "")) return null;
  const at = argv.findIndex((a) => a === "--dir" || a.startsWith("--dir="));
  const flag = argv[at];
  const given = flag === "--dir" ? argv[at + 1] : flag?.slice("--dir=".length);
  for (const dir of upwards(given ?? "."))
    if (existsSync(path.join(dir, "packages", "hq", "bin", "hq.mjs")))
      return existsSync(path.join(dir, ".hq")) ? null : dir;
  return null;
}

/** Trusts the folder that a verb made an HQ of. A list that cannot be written leaves it untrusted (`hq trust`). */
export function trustMade(folder: string, env: Env): void {
  if (!hqAt(folder)) return;
  try {
    trustFolder(folder, env);
  } catch {
    // The verb did its work: what is left is one `hq trust`, which says why it cannot be saved.
  }
}
