// `hq trust` and `hq untrust`: the list of HQ folders the installed hq hands over to (src/launch/launcher.ts).
import { messageOf } from "../../../coordinator/src/client/errors.ts";
import { Failure, UsageError } from "../shared/errors.ts";
import type { Env } from "../launch/programs.ts";
import { printable } from "../shared/text.ts";
import {
  canonical,
  findHq,
  hqAt,
  isOwned,
  trustedFolders,
  trustFolder,
  untrustFolder,
} from "../launch/trust.ts";
import { print, type OwnVerb } from "./context.ts";

const usage =
  "usage: hq trust [<folder>]   hq trust --list   hq untrust [<folder>]\n  the installed hq runs the hq of an HQ only for a folder you trust (it runs that folder's code with your environment)\n  trust: put the HQ at <folder> (default: the HQ this folder is in) on the list; --list prints the list\n  untrust: take it off\n";

const NOT_AN_HQ =
  "it needs a `.hq` folder and its own packages/hq/bin/hq.mjs" as const;

/** The one folder given, or null. */
function givenFolder(
  verb: "trust" | "untrust",
  args: readonly string[],
): string | null {
  const [folder, ...more] = args;
  if (more.length || folder?.startsWith("-"))
    throw new UsageError(
      `hq ${verb} takes one folder${verb === "trust" ? " or --list" : ""}, not \`${printable(args.join(" "))}\``,
      usage,
    );
  return folder ?? null;
}

function currentHq(): string {
  const hq = findHq(process.cwd());
  if (!hq) throw new Failure(`not in an HQ (${NOT_AN_HQ}); name the folder`);
  return hq.root;
}

function saving<T>(change: () => T): T {
  try {
    return change();
  } catch (e) {
    throw new Failure(`cannot save the list: ${printable(messageOf(e))}`);
  }
}

function printTrusted(env: Env): number {
  const folders = trustedFolders(env);
  if (folders.length) print(folders);
  else process.stderr.write("hq: no folder is trusted\n");
  return 0;
}

export const trust: OwnVerb = {
  usage,
  run(args, env) {
    if (args.length === 1 && args[0] === "--list") return printTrusted(env);
    const given = givenFolder("trust", args);
    const root = given === null ? currentHq() : hqAt(given)?.root;
    if (!root)
      throw new Failure(`${printable(given ?? "")} is not an HQ: ${NOT_AN_HQ}`);
    const shown = printable(root);
    if (!isOwned(root))
      throw new Failure(
        `${shown} is owned by another user: hq will not run code from it`,
      );
    saving(() => trustFolder(root, env));
    print([`trusted ${shown}`, `this lets hq run code from ${shown}`]);
    return 0;
  },
};

export const untrust: OwnVerb = {
  usage,
  run(args, env) {
    const given = givenFolder("untrust", args);
    // A folder that is gone, or no HQ any more, can still be taken off.
    const root = given === null ? currentHq() : canonical(given);
    const removed = saving(() => untrustFolder(root, env));
    print([
      removed
        ? `untrusted ${printable(root)}`
        : `${printable(root)} was not trusted`,
    ]);
    return 0;
  },
};
