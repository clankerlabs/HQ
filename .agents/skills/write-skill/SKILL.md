---
name: write-skill
description: Use to add a skill to the HQ or to change one of its own. The layout every agent tool reads, what belongs in a skill and what does not, and the check that holds it.
---

# Write a skill

A skill is a procedure an agent follows: numbered steps that name real commands. Anything
done twice the same way belongs in one.

## Layout

```
.agents/skills/<name>/SKILL.md      the procedure
.agents/skills/<name>/scripts/      what a step can run instead of interpret
.agents/skills/<name>/references/   detail a step links to
```

`SKILL.md` starts with a frontmatter block holding only `name` (lowercase words joined by
dashes, the same as the folder) and `description` (when to use it: an agent chooses by this
line). The file is at most 200 lines.

## Steps

1. Look for a skill that already covers it. Extend your own; do not write a second one.
2. A default skill (one the engine ships, refreshed on every upgrade) is never edited: the
   next refresh would undo it. Put a need of your own in a new, small skill that names the
   default one and adds what differs.
3. Write the procedure as numbered steps. Each step is something to run or to decide, with
   the command spelled out. Run every command once before you write it down.
4. Do not explain what a docs page explains: link the page by relative path. Do not repeat
   another skill's steps: name the skill. One command is explained in one place.
5. Anything deterministic is a script under `scripts/`: no dependency, an exit code that
   means something, `--help`, and `--json` when another program reads it. The step then
   says to run it by its path from the repository root.
6. Say what is the person's to decide (a grant, a deploy, anything that cannot be undone)
   and that the step waits for a clear yes.
7. Write no name of this repository, its owner or its siblings in a skill: say "the HQ"
   and use relative paths (`../<name>`), so the skill works in a renamed copy.
8. Check the skills of the HQ, then commit the change by the HQ's own rules (`AGENTS.md`).

   ```sh
   pnpm hq standard check
   ```
