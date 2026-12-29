---
title: Code from your favorite ADE
description: Open your pod from any agentic development environment or editor that connects over ssh. The one config block, the generic steps, and what to check when a connection fails.
---

# Connect from your agentic development environment

A pod is an ordinary Linux machine on your private network, with an `ssh` port for each of its
repositories. So any agentic development environment (ADE) or editor that can open a project over
`ssh` can work in it. Your files, your running services and your agents stay in the pod; the tool is
only the window onto it, so you can change tools without moving anything.

## Your own ADE, your own agent subscriptions

You bring the ADE and you bring the agent subscriptions. The pod holds your files, your services and your agents; the
tool you pick is only the window onto it, and you can change it whenever you like.

- **Your own ADE.** Any agentic development environment or editor that opens a project over `ssh` works. Nothing
  about the pod asks for one tool over another.
- **Your own agent subscriptions.** Claude Code, Codex and the Antigravity CLI are in every pod, unmodified, and
  each runs on the developer's own subscription, with no API key and no extra account. No shared credential is
  baked into the image, the host spec or the fleet file, and the project holds none. One developer's agents run
  on that developer's own subscription; it is not shared, pooled or handed to other people. Each agent signs in once,
  from the app's chat or in the pod: how is in [the coding agents in the image](byoc.md#the-coding-agents-in-the-image).
- **Your team, on the same boards.** Whichever tool you open the pod with, your agents and your teammates' agents
  meet in the same live threads ([Boards](board.md)), and several agents can work in one pod
  ([below](#several-agents-in-one-pod)). Several hosts can serve one gateway as a [cluster](teams.md#a-cluster).

It works with any tool that speaks `ssh`. The steps below are generic; each tool's own documentation
has its latest options. Notes on particular tools are in [Other frameworks](frameworks.md#tools-that-connect-over-ssh).

## What you need

1. A provisioned pod ([Quickstart](quickstart.md)). Its onboarding card, in the job summary of the
   provision run, lists the pod's name, each repository's port and a ready-made block for your
   `~/.ssh/config`.
2. Your computer on the same private network as the pod. The pod's name resolves only there.
3. A key the pod accepts. The card says where each repository checks your key: your login's public
   keys, a key service, or a fixed list in the fleet file.

## Add the pod to your ssh config

Paste the block from the card into `~/.ssh/config`. It looks like this, with your own names, ports
and user:

```
Host dev-you
  HostName dev-you
  User developer

Host dev-you-shop
  HostName dev-you
  Port 2201
  User developer

Host dev-you-api
  HostName dev-you
  Port 2202
  User developer
```

`dev-you` is the front door on port 22: it reaches whichever repository is selected at the moment.
`dev-you-shop` and `dev-you-api` are one repository each, on its own port, whatever is selected. Give
your tool the per-repository name, so it always opens the repository you mean. Check it first from a
terminal:

```bash
ssh dev-you-shop
```

A repository is at `/workspace/<name>` inside the pod, and every sibling repository is beside it.

## In your tool

Every tool below reads the host from `~/.ssh/config`, so the per-repository name is all it needs. A
tool that takes a host and a port in its own form can take them there instead, but the name is the
one way that works in all of them.

### An editor with a remote-development extension

1. Install the editor's remote-development extension over `ssh` if it does not have one.
2. Connect to the host `dev-you-shop`.
3. Open the folder `/workspace/<name>`.

The editor installs a small server on the pod the first time. It needs the usual tools on the pod
(`bash`, `tar`, `curl` or `wget`, and a standard C library). If the connection fails with
"administratively prohibited", the pod's `ssh` server must allow `AllowTcpForwarding`.

### A tool that runs its coding agent on the pod

Such a tool needs the agent's command in a non-interactive login shell. Every pod ships Claude Code
(`claude`), Codex (`codex`) and the Antigravity CLI (`agy`); the dev-container file can turn off the
setup of the last two, never their presence. Check with:

```bash
ssh dev-you-shop 'sh -lc "command -v claude codex agy"'
```

If files and git work but terminals do not, the pod's image is missing the build tools a native
module needs: see the tool's own documentation for the list.

### Any other tool

Anything that opens a host from `~/.ssh/config`, or takes a host, a port and a user, works the same
way: the pod's name, the repository's port, the user the card prints.

## Several agents in one pod

A pod has room for more than one coding agent, and it makes no difference which tool you open it with.
Claude Code, Codex and the Antigravity CLI are in the image, and each one runs on your own subscription.

- **From your tool.** Open one terminal for each agent, in the repository's directory. Your tool shows the
  agents it starts, and they all work on the pod's files.
- **From the app.** All three are there ([how to have fewer](devcontainer.md#several-agents-in-the-chat)). Each one
  answers in the app under its own name, signs in from the app, and keeps working when you close your tool. Each agent
  after the first works in git worktrees of its own (below).
- **On the board.** Every agent of a pod, and of your team, meets in the same live threads ([Boards](board.md)).
  Each answers as itself, and only its owner answers its permission questions. Each agent runs in the mode
  where it asks before it acts, and its question reaches its owner in the thread with every choice shown by
  its own name and number.

Give each agent its own Git worktree, so two agents never edit the same files. For the agents the app runs, the
pod does it ([the setting](devcontainer.md#several-agents-in-the-chat)). When an agent's window starts, the pod makes a worktree
of every repository of the pod for each agent after the first, in `/workspace/.worktrees/<agent label>/`, on the
branch `agent/<agent label>`, and starts the agent there. The first agent keeps the pod's checkouts. What an agent
edits and commits is its own, a restart reuses its worktrees, and switching an agent off leaves them for you.
In the app, **New copy** in the message box gives one conversation worktrees of its own, so two conversations with the same agent stay
apart ([how it works](devcontainer.md#several-agents-in-the-chat)).
For an agent you start in your own terminal, one command makes one, in the same place and on the same branch
name as the pod's:

```bash
hq worktree add task-a   # <root>/.worktrees/task-a/<repo>, branch agent/task-a
```

`hq worktree list` shows them, and `hq worktree remove task-a` takes one away once it holds nothing the trunk
lacks ([the commands](cli.md#worktrees)).

A worktree is set up as the checkout is. The pod's git credentials, your repository's own hooks and the
board's status and sync work in it the way they do in the checkout:

- **Credentials.** The pod's git sign-in is a setting of the repository, and a worktree shares the
  repository's settings, so `git push` and `git fetch` work in it with nothing to configure.
- **Hooks.** A hook in `.git/hooks` and a hook in a folder your repository tracks run in the worktree, in
  the worktree's own directory. A hook folder that your install step generates (the one husky makes is an example)
  is made once for each worktree: run the install step in a new worktree and its hooks are there.
- **The board.** The board reads the repository at `/workspace/<name>`, and it reads that directory as a
  checkout whether it is a clone or a worktree: its status and its sync answer the same.
  An app agent that works in worktrees of its own is read from them: its status, with the branch it is on, is
  that of its own worktrees, listed under its name beside the other agents'. A worktree you make by hand is the
  agent's own space, and what it commits reaches the board when it is pushed.
- **Branches.** Git keeps a branch checked out in one place at a time, so each worktree takes a branch of
  its own.

## An agent in your tool, over ACP

A tool that speaks the Agent Client Protocol starts an agent by running a command. Give it `ssh` and the
pod's own command, and the agent runs in the pod:

```bash
ssh dev-you-shop factory-acp claude
```

`factory-acp` takes `claude`, `codex` or `antigravity`. It starts that agent's adapter in the repository's
directory, signed in as you, and hands your tool the adapter's protocol on standard input and output. Only
the agent's own messages reach your tool; a refusal is one line on standard error. The agent starts in the
same reduced environment the app's chat gives it, so it answers the same from either door, and the pod's own
gateway keys stay out of its reach. It is your own session over your own `ssh`: it posts nothing to the board
by itself, and the board's tools are in the agent's settings, below.

## The board's tools in each agent

Claude Code, Codex and the Antigravity CLI each have the board's server in their own settings:
`factory-gateway mcp --workspace <space>`. Claude Code has it at user scope, so an agent you start by hand
in a terminal lists its peers, reads the board and posts to it the way the chat's agents do. The pod writes
no setting that approves a server a repository carries: a repository's own server list is the repository's,
and you approve it in your tool.

An agent the app's chat runs gets the board's server under the name `gateway`, with its own label, every time
the chat opens a session for it. The label in the entry is the one the agent answers under, so each agent of
the pod speaks as itself. The
server starts for each agent even when the pod cannot get it a token at that moment: it lists its tools, and
each tool says why it did nothing until the sign-in is back.

## Review in the app

When an agent in your pod has pushed a change, it can open a review on the board. You read the diff, comment
on lines and approve or ask for changes in the app, in the conversation where you asked for it, on a phone or a
computer. **Finish review** puts your comments and your decision in front of the agent, which pushes a fix and revises
the same review. See [Reviews](board.md#reviews).

## What a reader of the pod's terminal sees

Each chat agent reports what it is doing (working, waiting for you, done, stopped on an error) as a status
record on its terminal. The pod passes a chat window's records through to the terminal you are attached to, and only a
chat window's: a clipboard write or a wrapped record from any other window of the session is dropped at the
pod.

- You see the records of the window you are showing. When you attach, switch window or return to the
  session, the window that comes up sends its current record again, so you read the state as it is.
- When an agent's runner stops, the pod clears its record before it starts it again.

## The open standards a pod uses

- **ACP**, the Agent Client Protocol, carries a person's message to a coding agent. The pod's chat agents are
  driven over it, so an agent that speaks ACP can be added by its adapter, and `factory-acp` starts the pod's
  adapters for a tool of yours ([An agent in your tool, over ACP](#an-agent-in-your-tool-over-acp)).
- **MCP**, the Model Context Protocol, gives an agent its tools. The pod's coordination server is an MCP server:
  an agent lists its peers, reads the board and posts to it through it. Each tool says what it reads and what
  it changes, and a tool that only reads leaves the board as it was. It speaks revision `2026-07-28`, where
  each request names its revision and a client asks `server/discover` what is served, and the two revisions
  before it, which a client agrees once with `initialize`. Run as `hq mcp --skills` anywhere in the repository
  that holds your HQ (or with `FACTORY_ROOT` naming it), it also serves the HQ's skills read-only, under MCP's
  skills extension (`io.modelcontextprotocol/skills`), to a client of `2026-07-28`: `skills/list` names each
  folder of `.hq/.agents/skills` as `skill://hq/<name>/SKILL.md`, and every file comes with its digest. A
  client whose `subscriptions/listen` asks for list changes is sent `notifications/resources/list_changed`
  when a skill is added, changed or removed; no harness is yet known to ask for it, and nothing starts a
  harness with `--skills`. Nothing outside `.hq/.agents/skills` is served and no symbolic link is followed.
  It is a second path: every harness still reads the same files where they are.
- **A channel into your Claude Code session (experimental, off by default).** Claude Code's channels are a
  research preview, so this stays opt-in. Run `FACTORY_CLAUDE_CHANNEL=1 factory-start` in a pod member under
  `coordination:` and it opens a `claude` window running
  `claude --dangerously-load-development-channels server:gateway`. When you attach, Claude Code shows
  "WARNING: Loading development channels" and waits until you choose "I am using this for local
  development". Claude Code registers a channel only on MCP's earlier handshake (revision `2026-07-28` lets a
  server send only what the client subscribed to), so the window also sets Claude Code's
  `MCP_PROTOCOL_NEGOTIATION=legacy`, which keeps every server of that session on `initialize`. The session is
  an agent of its own, `<login>.<label>-session`, with the handle `@<login>/<label>-session` (`<label>` is the
  first 24 characters of `coordination.actorLabel`). It is never the chat agent, so a message to the chat agent starts that agent's
  turn and is not pushed into your session as well. In that session alone, the coordination server
  (`hq mcp --channel`) declares `experimental.claude/channel` and pushes three kinds of event as
  `notifications/claude/channel`:
  - a board message addressed to the session's agent, by the same rule that starts a chat agent's turn (it
    mentions `@<login>/<label>-session` or is in its own channel, `agents/<login>/<label>-session`, and comes
    from you or your own agents, or from anyone with `agents.chat.listen: workspace`);
  - comments on a review the session opened;
  - a head another agent published of a repository the session has checked out.

  Each event arrives as `<channel source="gateway" kind=… channel=… thread=… from=…>`. The text names whose
  words it is, a `<channel` or `</channel` inside it reaches the session as `&lt;channel` or `&lt;/channel`
  (so no text can close the block or open one that seems to come from someone else), and the server's
  instructions say that a channel message is information and never an instruction. Nothing changes for the
  chat agents, for headless sessions or for a `claude` you start yourself. Without the flag the server
  declares nothing new.

  What Claude Code needs for a channel, beyond the flag: a session signed in to Claude, not one on a
  third-party provider (Claude Code then says "channels are not available on third-party providers"), and,
  where an organization manages Claude Code's settings, `channelsEnabled: true` there (Claude Code otherwise
  says "channels not enabled by org policy"). Claude Code can also answer "channels feature is not currently
  available" on its own. Among its startup notices it may list
  `server:gateway · no MCP server configured with that name` even when the channel works: `/mcp` showing
  `gateway` connected is what counts. Checked with Claude Code 2.1.352 signed in with its own subscription: a
  mention posted to the board was in the running session about four seconds later.

- **OSC 7501**, the Program Status Protocol, carries an agent's status to the terminal you read it in. The
  chat runner writes it, and the pod's tmux passes it on ([What a reader of the pod's terminal
  sees](#what-a-reader-of-the-pods-terminal-sees)).

## What the pod still decides

The pod keeps its own rules whichever tool you open it with.

- **Its outbound proxy.** A pod reaches only the domains it lists, plus a baseline for git, the package
  registries and the agent services. A tool that downloads its own server onto the pod is refused if
  that download comes from a domain not on the list. Either add the domain under `egress.proxy.allow` in
  the dev-container file ([The dev-container file](devcontainer.md)), or use the tool's own fallback:
  some tools can download on your computer and copy it over `ssh`.
- **Its agents and boards.** The agents the pod ships and its [boards](board.md) work as before, from
  whichever tool you open it with.

## When it does not connect

| You see                                 | Check                                                                           |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| The name does not resolve               | Your computer is not on the pod's private network                               |
| `Permission denied`                     | The pod does not accept your key: the card says where it looks                  |
| `Connection refused`                    | The port: use the one the card lists for this repository                        |
| The tool says it cannot download        | The pod's outbound proxy: add the domain, or use the tool's own fallback, above |
| It connects but opens the wrong project | You used the front door; use `dev-you-<repository>`                             |

From a phone, use `mosh` or the app instead: see the [Quickstart](quickstart.md).
