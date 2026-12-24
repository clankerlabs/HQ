---
title: hq beside your agent framework
description: hq is files and commands, so it works beside whatever agent framework you already use. What was checked with four setups, and what to know in each.
---

# hq beside your agent framework

hq asks nothing of the agent framework you use. It is files and a command, and the
checks below ran the same commands in four different setups.

What hq does, in every one of them:

- It is a repository of its own, your copy of `hq`, cloned next to your projects. It is never added to a repository you
  already have, so a framework's repository, a team's rules repository or an existing project stays as it is.
- It writes only inside that copy (the HQ), and inside a sibling checkout when you run `pnpm hq fleet clone`. It writes
  nothing in your home folder, in your agent's folders, in a workspace around it or in a project of the fleet.
- It adds two skills to what an agent can read, `setup` and `write-skill`, and one rules file,
  `.hq/AGENTS.md`. That is all an agent reads from hq before it chooses a
  task. A skill you add yourself, or install from elsewhere, sits beside them.
- It finds its siblings by a layout: by default the repositories of `.hq/factory.yml` are the folders next to
  your HQ, as `../<name>` from its root, and it does not matter which folder that is in. A team or a person can
  say another place, so a layout that is not side by side works too
  ([where the checkouts are](fleet.md#where-the-checkouts-are-workspace)).
- It does not install, update or configure the framework, and does not need it.

Three commands show that it works wherever it is. Run them from the root of your HQ:

```sh
pnpm --silent hq fleet list --json          # the repositories and where their checkouts are
pnpm hq fleet status --offline     # the same, with what the fleet file says about each
pnpm hq standard check --strict    # 0 to fix: the rules file and the skills are in place
```

`fleet exec -- <command>` runs one command in every sibling, which is how an agent in any framework
looks at all of them at once.

The setups below were checked, with the versions named, on a Linux machine, each in a scratch home folder, with
an HQ made from a public copy and two sibling repositories. For each, the three commands above
passed, `fleet exec` ran in both siblings, and the list of files in the home folder, with their
sizes, was the same before and after the commands. The versions are named so that a later release of
any of them can be checked again the same way.

## A personal workspace that keeps checkouts in `projects/`

This kind of workspace is one repository that holds your scripts and skills, with every project
checked out under a git-ignored `projects/` folder. Clone your HQ there like any other project:

```text
devroot/
  projects/
    hq/        your HQ, your own copy of the public hq
    api/       a repository of .hq/factory.yml
    web/       another
```

What to know:

- The workspace checks projects out as a fork: `origin` is your fork and `upstream` is the
  repository the fleet file names. hq counts both remotes when it asks which fleet entry is the HQ,
  so a checkout of a fork is still the HQ.
- The workspace links its own skills into `.agents/skills` and `.claude/skills` of its own root.
  Those are not the HQ's folders, so no name can clash. None of the skill names the workspace
  installs is `setup` or `write-skill`.
- Your HQ is one of the projects inside `projects/`, so its commits go to its
  own remote, not to the workspace's.

What hq does not do: it does not read the workspace's own skills or notes, and does not link
anything into the workspace.

## A global skill pack with hooks

Checked with `gstack` 1.109.0.0, installed for Claude Code with its own setup
script.

This kind of pack installs into your home folder (`~/.claude/skills`) and registers hooks in
`~/.claude/settings.json`, so it applies to every project you open, including the HQ.

What to know:

- The pack's core skills (10 here, among them `review`, `qa` and `autoplan`) and the HQ's two skills
  are different names. The HQ ships no skill called `review`, `spec` or `implement`, so none of the
  pack's names is taken.
- The pack's hooks watch the agent's own commands; they are not part of hq. hq's commands ran
  unchanged from a shell in the same home folder.
- hq writes no settings file for the agent, in the project or in your home folder, so the pack's
  settings and hooks are the only ones in play.

What hq does not do: it registers no hook, and does not install or update the pack.

## The skills installer

Checked with `skills` 1.10.1 (`npx skills add <repository>`), adding 11 skills to
the HQ for Claude Code and Codex.

The installer puts each skill under `.agents/skills/<name>` of the project it runs in, links the
agent folders to them and records the sources in `skills-lock.json`. In the HQ that is the same
folder hq's own two skills live in.

What to know:

- The installed skills carry `license` and `metadata` in their front matter. `standard check`
  allows `license`, `compatibility` and `metadata`, which only say who wrote a skill and under
  what terms, and still flags a key that changes what a tool does (for example `allowed-tools`).
  With the 11 skills added, the check passed, `standard sync --write` left them where they were,
  and `skills-lock.json` is yours to commit.
- A skill you install is yours, not the engine's: a release of hq never refreshes or removes it. Only
  the two default skills are refreshed.

What hq does not do: it does not read the lock file and does not install a skill for you.

## A repository that already has its own rules

A repository that holds a team's shared rules and skills, with the code repositories checked out
under it, keeps its own `AGENTS.md`, `CLAUDE.md` and `.claude/skills`. hq is never added to it: no
`.hq/` folder goes into that repository. Your HQ is its own repository, cloned next to it, and the
rules repository is one more project of the fleet. If the team wants the checkouts under an ignored
folder, the fleet file of the HQ says so:

```yaml
# .hq/factory.yml
workspace:
  root: ../repos
```

Checked in a scratch home folder, with the engine from a checkout, an HQ made from a public copy, and a
rules repository and two code repositories beside it:

- `fleet list --json`, `fleet clone`, `fleet exec` and `fleet status --offline` all ran from the
  HQ's root, and `fleet clone` put the checkouts in `repos/`.
- `standard sync --write` wrote `.hq/AGENTS.md` and the engine's skills in the HQ, and nothing else:
  the rules repository's own `AGENTS.md`, `CLAUDE.md` and real `.claude/skills` folder were not
  touched, and it stayed clean.
- An agent that starts in the rules repository reads that repository's own files, as before. One
  that starts in the HQ reads `.hq/AGENTS.md`. Neither needs the other to change.

## An environment that gives each task its own folder

Some agent environments make one folder per task, with a worktree of every repository in it. The HQ is
one of the repositories, so its worktree sits beside the others, and the default layout finds them with
no setting. What was checked is the shape those tools make, built with plain `git worktree`; the tools
themselves were not run here, so a setting of theirs that this page does not know is not covered.

- From the HQ's worktree, `fleet list --json` marked each checkout present and the worktrees as
  `"worktree": true`, and `fleet clone` and `fleet exec` acted on the task folder's checkouts.
- In a task folder that holds two of the three repositories, `fleet exec` named the missing one
  and exited 1, and `fleet exec --allow-absent` skipped it, said so and exited 0. Nothing fell back to
  the main checkout of the missing repository.
- A tool whose folders are not side by side can set `HQ_WORKSPACE_ROOT` in its setup script, and copy
  the git-ignored `hq.local.yml` into the worktree the way it copies other ignored files.
- `fleet workspace --write <file>.code-workspace` wrote a multi-root file with one folder for each
  of the three repositories, paths relative to the file, for a tool that imports one.

## No framework at all

An agent that reads only a rules file needs nothing else: the HQ's own rules file is `.hq/AGENTS.md`,
and the `AGENTS.md` at the root of the HQ names it. That file says what the HQ is, which command lists the repositories and which skill to read first
(`setup` when there is no host yet). The two skills are plain Markdown with a name and a
description in their front matter; an agent reads the description to choose and the rest when it
needs it. This was the first of the four checks, and the others add to it, never replace it.

## Review of an agent's work

Whatever agent you use, review here is shared. An agent opens a review of what it pushed, the team reads it
on the board, and people comment and decide. The agent cannot approve its own work. It revises the same
review when you send it the comments ([Reviews](board.md#reviews)).

## Tools that connect over ssh

A pod opens from any tool that speaks `ssh` ([Connect from your agentic development
environment](ade.md)). Per-tool notes worth keeping:

- **T3 Code.** Add an SSH environment with the per-repository host name. It installs its own runtime in
  `~/.t3/runtime` on the pod and forwards ports for you. It runs the coding agent on the pod, so the
  agent's command must be found in a non-interactive login shell.
- **Orca.** Add an SSH target and open the repository as an SSH worktree. It installs its own relay over
  the connection and lists the ports your service listens on. Its terminals need a native module built
  on the pod.
- **Zed.** Open `ssh://<host>/workspace/<name>`. It uses your `ssh` command and `~/.ssh/config`, and
  downloads its server to `~/.zed_server`; the setting `upload_binary_over_ssh` uploads it from your
  computer when the pod's outbound proxy refuses the download.
- **Cursor and Visual Studio Code.** Use the Remote SSH extension: connect to the host, then open
  `/workspace/<name>`. Both can download their server on your computer and copy it over `ssh`.
- **herdr and Rex.** Anything that opens a host from `~/.ssh/config` works the same way.

## If your framework is not here

Anything that can start a command in a folder, or read `AGENTS.md`, works the same way. Run the
three commands above from the root of your HQ; if one of them fails in your layout, it is a bug in hq,
not something to work around, and the check that failed says what it needs.
