// `hq worktree add|list|remove|prune` (src/repositories/worktree.ts), and what a Claude Code worktree hook asks of them.
import { readFileSync } from "node:fs";
import { UsageError, textOption, textOptions } from "./table.ts";
import * as worktrees from "../repositories/worktree.ts";
import { CommandError, type Command, type Handler } from "./context.ts";
import { print, printAll } from "./console.ts";

/** What a Claude Code worktree hook is given on stdin (JSON). */
interface HookInput {
  name?: string;
  cwd?: string;
  worktree_path?: string;
}
function hookInput({ flags }: Command): HookInput {
  if (!flags.claude) return {};
  try {
    return JSON.parse(readFileSync(0, "utf8").trim() || "{}");
  } catch {
    throw new CommandError("--claude: stdin is not the hook's JSON");
  }
}

export const addWorktree: Handler = async (command) => {
  const { flags, args, verb, log } = command;
  const { name, cwd } = hookInput(command);
  const [given] = args;
  const label = flags.claude ? worktrees.labelFrom(name ?? given ?? "") : given;
  if (!label)
    throw new UsageError("a label is needed: hq worktree add <label>", verb);
  const made = worktrees.add({
    cwd: cwd || process.cwd(),
    label,
    repos: textOptions(flags, "repo"),
    all: !!flags.all,
    from: textOption(flags, "from"),
    detach: !!flags.detach,
  });
  // A Claude Code hook reads the folder to work in from the last line of stdout.
  if (flags.claude) return console.log(made[0]!.path);
  if (!flags.json)
    for (const m of made)
      log(
        `${m.created ? "made" : "found"} ${m.path}${m.branch ? ` on ${m.branch}` : ""}`,
      );
  printAll(made);
};

export const listWorktrees: Handler = async ({ flags }) => {
  const rows = worktrees.list({ cwd: process.cwd() });
  if (flags.json) console.log(JSON.stringify(rows, null, 2));
  else printAll(rows);
};

export const removeWorktree: Handler = async (command) => {
  const target = hookInput(command).worktree_path ?? command.args[0];
  if (!target)
    throw new UsageError(
      "a label or a path is needed: hq worktree remove <label|path>",
      command.verb,
    );
  const removals = worktrees.remove({ cwd: process.cwd(), target });
  removals.forEach(print);
  if (removals.some((r) => !r.removed)) return 1;
};

export const pruneWorktrees: Handler = async ({ flags, verb }) => {
  const hours = Number(textOption(flags, "hours") ?? 24);
  if (!Number.isFinite(hours) || hours < 0)
    throw new UsageError("--hours is a number of hours", verb);
  printAll(
    worktrees.prune({ cwd: process.cwd(), write: !!flags.write, hours }),
  );
};
