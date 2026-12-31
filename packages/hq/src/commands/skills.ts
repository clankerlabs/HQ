// `hq skills sync`: the siblings' skills as links in the HQ's skills folder (src/agents/skills.ts).
import { Failure, UsageError } from "../shared/errors.ts";
import { readHere } from "../fleet/fleet.ts";
import { syncLines, syncLinks } from "../agents/skills.ts";
import { printable } from "../shared/text.ts";
import { flagsOf, print, printJson, type OwnVerb } from "./context.ts";

const usage =
  "usage: hq skills sync [--json] [--dry-run]\n  link every sibling's skills into the HQ's skills folder as <repo>--<skill>, and remove the links whose skill is gone; exit 3 when a folder of that name is not a link\n";

export const skills: OwnVerb = {
  usage,
  run([verb, ...args], env) {
    if (verb !== "sync")
      throw new UsageError(
        `hq skills takes \`sync\`${verb ? `, not \`${printable(verb)}\`` : ""}`,
        usage,
      );
    const flags = flagsOf("skills sync", args, ["--json", "--dry-run"], usage);
    const here = readHere(env);
    if (here.kind === "no-engine")
      throw new Failure(
        "the engine is not here; run `pnpm hq skills sync` from your HQ (your copy of the HQ repository)",
        2,
      );
    if (here.kind !== "found") throw new Failure(here.note);
    const result = syncLinks(here.fleet, { write: !flags.has("--dry-run") });
    if (flags.has("--json")) printJson({ version: 1, ...result });
    else print(syncLines(result));
    return result.clashes.length ? 3 : 0;
  },
};
