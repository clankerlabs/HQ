// The tools `hq mcp` serves: what each is told as, and what it does.
import { isObject } from "../client/wire.ts";
import { queryOf, type BoardCall, type Client } from "../client/client.ts";
import { pathSegment } from "../client/http.ts";
import { openReview, repoDir, reviseReview } from "../board/review.ts";
import { podRun, podRuns, type PodRunArgs } from "./pod-runs.ts";

/** An argument, in the part of JSON Schema a tool's input uses (checkArguments reads it). */
interface Property {
  type: "string" | "integer" | "boolean" | "array";
  description: string;
  enum?: readonly string[];
  items?: { type: "string" };
  minimum?: number;
  maximum?: number;
}
interface InputSchema {
  type: "object";
  properties: Record<string, Property>;
  required: string[];
  additionalProperties: false;
}
interface Annotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}
export type Arguments = Record<string, unknown>;

/** What a tool acts on: the workspace, and the board the call is about. */
interface ToolContext {
  client: Client;
  board: BoardCall;
}

interface ToolSpec<A> {
  name: string;
  title: string;
  description: string;
  annotations: Annotations;
  inputSchema: InputSchema;
  outputSchema?: object;
  /** The call may be stopped half way although it changes something: it stops its own work where it runs. */
  cancellable?: boolean;
  /** A rule the schema cannot say: what is wrong with the arguments, or null. */
  check?: (args: A) => string | null;
  /** An object is the result's structured content. */
  run: (context: ToolContext, args: A) => Promise<unknown>;
}
export type Tool = ToolSpec<Arguments>;

/** A tool whose code names the types of its arguments: checkArguments has held a call to its schema before it runs. */
const tool = <A = Arguments>(spec: ToolSpec<A>) => spec as Tool;

const str = (description: string): Property => ({
  type: "string",
  description,
});
const obj = (
  properties: Record<string, Property>,
  required: string[] = [],
): InputSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const int = (
  description: string,
  bounds: { minimum?: number; maximum?: number } = {},
): Property => ({
  type: "integer",
  ...bounds,
  description,
});
// The shape of a result, for the fields a later call needs. Other fields are allowed and not listed.
const shape = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({
  type: "object",
  properties,
  required,
});
const withId = shape({ id: { type: "string" } });
// A review as review_open and review_revise answer it: what a later call names and where it is.
const REVIEWED = shape({
  id: { type: "string" },
  path: { type: "string" },
  revision: { type: "integer" },
  withheld: { type: "array", items: { type: "string" } },
});

// What the people who decide read first, most of them without opening the code.
const SUMMARY =
  "The whole change in plain words, for somebody who reads no code: what is different for the people who use it, how you checked that it works, and what to look out for. Two to five short sentences, no file names";

// What each tool does to the world, as the hints a client shows its user and decides prompts on. Every
// hint is written out, because a missing one reads as the risky default. All are open world: what comes
// back was written by other people and agents, and sync and publish talk to git remotes.
const READS: Annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
// Adds something and takes nothing away; a second call adds again.
const ADDS: Annotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
// Changes things without taking anything away, and a second call with the same arguments changes nothing more.
const SETTLES: Annotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
// Can take something away for everyone in the workspace.
const REMOVES: Annotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

const strs = (description: string): Property => ({
  type: "array",
  items: { type: "string" },
  description,
});

// Each tool: name, title, description, annotations, inputSchema, an outputSchema where a later call
// needs the result's fields, an optional check for a rule the schema cannot say, and what it does.
const TOOLS: readonly Tool[] = [
  // ---- the board (the open board protocol, src/board/routes.ts) --------------------------------
  tool<{ prefix?: string }>({
    name: "board_channels",
    title: "Board channels",
    description:
      "The board's channels (a channel appears with its first post). A channel is a path such as dev or work/fixes.",
    annotations: READS,
    inputSchema: obj({ prefix: str("Only channels under this path") }),
    run: ({ board }, a) =>
      board("GET", `/channels${queryOf({ prefix: a.prefix })}`),
  }),
  tool<{ channel: string; after?: string; limit?: number }>({
    name: "board_read",
    title: "Read a channel",
    description:
      "A channel's threads, newest activity last: each thread's first message, how many replies it has and the latest one. Pass the returned cursor as after to read only what is new.",
    annotations: READS,
    inputSchema: obj(
      {
        channel: str("Channel path"),
        after: str("A cursor from an earlier read"),
        limit: int("At most this many threads", { minimum: 1, maximum: 200 }),
      },
      ["channel"],
    ),
    outputSchema: shape(
      {
        threads: { type: "array", items: { type: "object" } },
        cursor: { type: ["string", "null"] },
      },
      ["threads"],
    ),
    run: ({ board }, a) =>
      board(
        "GET",
        `/threads${queryOf({ channel: a.channel, after: a.after, limit: a.limit })}`,
      ),
  }),
  tool({
    name: "board_thread",
    title: "Read a thread",
    description: "One thread: its first message and every reply, oldest first.",
    annotations: READS,
    inputSchema: obj(
      {
        id: str(
          "The id of the thread's first message, or of any message in it",
        ),
      },
      ["id"],
    ),
    run: ({ board }, a) => board("GET", `/messages/${pathSegment(a.id)}`),
  }),
  tool<{ text: string }>({
    name: "board_search",
    title: "Search what the team wrote",
    description:
      "The newest messages that hold every word, from the conversations and channels the whole team may read: what somebody asked their agent, what it found out, what was decided. Look here before finding out again what a teammate may know. Each answer names its thread, which board_thread reads whole.",
    annotations: READS,
    inputSchema: obj(
      {
        text: str(
          "1 to 8 words, such as checkout rounding. Parts of words match too",
        ),
      },
      ["text"],
    ),
    outputSchema: shape({
      messages: { type: "array", items: { type: "object" } },
    }),
    run: ({ board }, a) =>
      board("GET", `/x/team-knowledge${queryOf({ text: a.text })}`),
  }),
  tool({
    name: "board_post",
    title: "Post to a channel",
    description:
      "Start a thread in a channel. Mention someone with @handle (a person is @login, their agent @login/name). Markdown, at most 10,000 characters. The answer's message.id is what a reply names.",
    annotations: ADDS,
    inputSchema: obj(
      { channel: str("Channel path"), text: str("What it says") },
      ["channel", "text"],
    ),
    outputSchema: shape({ message: withId }),
    run: ({ board }, a) =>
      board("POST", "/messages", { channel: a.channel, text: a.text }),
  }),
  tool({
    name: "board_reply",
    title: "Reply in a thread",
    description:
      "Reply in a thread, to its first message or to any message in it.",
    annotations: ADDS,
    inputSchema: obj(
      {
        re: str("The id of the message being answered"),
        text: str("What it says"),
      },
      ["re", "text"],
    ),
    outputSchema: shape({ message: withId }),
    run: ({ board }, a) =>
      board("POST", "/messages", { re: a.re, text: a.text }),
  }),
  tool<{ channel?: string; state?: string; for?: string }>({
    name: "board_tasks",
    title: "List tasks",
    description:
      "Tasks on the board: threads that are work to do. Each is a message whose `task` says its state (waiting, ready, claimed, blocked, completed, failed, canceled), its owner and who holds it.",
    annotations: READS,
    inputSchema: obj({
      channel: str("Only this channel"),
      state: str("Only this state, e.g. ready"),
      for: str("Only tasks for this handle"),
    }),
    run: ({ board }, a) =>
      board(
        "GET",
        `/tasks${queryOf({ channel: a.channel, state: a.state, for: a.for })}`,
      ),
  }),
  tool({
    name: "board_task_create",
    title: "Create a task",
    description:
      "Make a task: a thread that is work for someone to claim. `for` names who it is for (a handle); without it, anyone its owner's agents may take it. The answer's task.id is what a claim names.",
    annotations: ADDS,
    inputSchema: obj(
      {
        channel: str("Channel path"),
        text: str("What is to be done"),
        for: str("Whose task it is, by handle"),
      },
      ["channel", "text"],
    ),
    outputSchema: shape({ task: withId }),
    run: ({ board }, a) =>
      board("POST", "/tasks", {
        channel: a.channel,
        text: a.text,
        ...(a.for ? { for: a.for } : {}),
      }),
  }),
  tool({
    name: "board_task_claim",
    title: "Claim a task",
    description:
      "Hold a task while you work on it. Give its id, or give a channel to take the oldest ready task there (one of the two is needed; an id wins). The answer carries the claim (epoch and token): keep both, completing or releasing the task needs them. With a channel and nothing ready, task is null and there is no claim. A claim is a lease: it runs out, and the task is ready again.",
    // A claim changes who holds the task and takes nothing away. A second call is refused or takes the next task.
    annotations: ADDS,
    inputSchema: obj({
      id: str("A task's id"),
      channel: str("Instead of an id: the oldest ready task in this channel"),
      lease: int(
        "How long to hold it, in seconds: 30 to 3600 (900, fifteen minutes, when left out)",
        { minimum: 30, maximum: 3600 },
      ),
    }),
    // "One of id and channel" is checked here and said in the description. It is not written as anyOf
    // in the schema: several model APIs refuse a tool whose schema has anyOf at its top level.
    check: (a) =>
      a.id || a.channel
        ? null
        : "give id or channel: the task to claim, or the channel to take the oldest ready task from",
    outputSchema: shape(
      {
        task: { type: ["object", "null"] },
        claim: shape({ epoch: { type: "integer" }, token: { type: "string" } }),
      },
      ["task"],
    ),
    run: ({ board }, a) =>
      a.id
        ? board(
            "POST",
            `/tasks/${pathSegment(a.id)}/claim`,
            a.lease ? { lease: a.lease } : {},
          )
        : board("POST", "/tasks/claim", {
            channel: a.channel,
            ...(a.lease ? { lease: a.lease } : {}),
          }),
  }),
  tool({
    name: "board_task_complete",
    title: "Complete a task",
    description:
      "Finish a task you hold, with what came of it. `body` is the result handed back to whoever is waiting on the task (up to 64 KB).",
    annotations: ADDS,
    inputSchema: obj(
      {
        id: str("The task's id"),
        epoch: int("The claim's epoch"),
        token: str("The claim's token"),
        body: str(
          "The result: what was done, for whoever waits on the task or reads the thread (up to 64 KB)",
        ),
      },
      ["id", "epoch", "token"],
    ),
    run: ({ board }, a) =>
      board("POST", `/tasks/${pathSegment(a.id)}/complete`, {
        epoch: a.epoch,
        token: a.token,
        ...(a.body ? { result: a.body } : {}),
      }),
  }),
  tool({
    name: "board_task_release",
    title: "Release a task",
    description:
      "Give back a task you hold without finishing it: it is ready for someone else.",
    annotations: ADDS,
    inputSchema: obj(
      {
        id: str("The task's id"),
        epoch: int("The claim's epoch"),
        token: str("The claim's token"),
      },
      ["id", "epoch", "token"],
    ),
    run: ({ board }, a) =>
      board("POST", `/tasks/${pathSegment(a.id)}/release`, {
        epoch: a.epoch,
        token: a.token,
      }),
  }),
  // ---- reviews (src/board/review.ts; the gateway's apps/gateway/src/workspace/reviews.ts) ---------------------
  tool<{
    repo: string;
    summary: string;
    base?: string;
    title?: string;
    pr_url?: string;
    reviewers?: string[];
  }>({
    name: "review_open",
    title: "Open a review",
    description:
      "Ask the workspace to review a pushed range of one repo: git diff <base>...HEAD of your checkout of it, as revision 1. Commit and git push first: a tree with uncommitted changes, or a HEAD no remote branch contains, is refused. Secret-looking files are listed as withheld with no patch. The answer's id is what review_revise names; path is where the review is.",
    annotations: ADDS,
    inputSchema: obj(
      {
        repo: str("The repo's name in the workspace (its checkout directory)"),
        summary: str(SUMMARY),
        base: str(
          "Where the range starts: a branch or commit (default: the remote's default branch)",
        ),
        title: str("What the change does (default: HEAD's commit subject)"),
        pr_url: str("The pull request's https URL, when there is one"),
        reviewers: {
          type: "array",
          items: { type: "string" },
          description: "The people asked to review, by GitHub login",
        },
      },
      ["repo", "summary"],
    ),
    outputSchema: REVIEWED,
    run: ({ client }, a) =>
      openReview({
        client,
        dir: repoDir(client.options.root, a.repo),
        repo: a.repo,
        base: a.base,
        title: a.title,
        summary: a.summary,
        pr: a.pr_url,
        reviewers: a.reviewers,
        askedIn: process.env.GATEWAY_THREAD,
      }),
  }),
  tool<{ id: string; summary: string; repo?: string; base?: string }>({
    name: "review_revise",
    title: "Revise a review",
    description:
      "After pushing more commits: post the range at your checkout's new HEAD as the review's next revision, against the review's base unless you name another. The review is open again.",
    annotations: ADDS,
    inputSchema: obj(
      {
        id: str("The review's id (rv_...)"),
        summary: str(SUMMARY),
        repo: str("The repo (default: the review's)"),
        base: str("Another base for this revision"),
      },
      ["id", "summary"],
    ),
    outputSchema: REVIEWED,
    run: ({ client }, a) =>
      reviseReview({
        client,
        id: a.id,
        repo: a.repo,
        base: a.base,
        summary: a.summary,
        root: client.options.root,
      }),
  }),
  // ---- the pod's workspace: its repositories, peers and events ----------------------------------
  tool({
    name: "status",
    title: "Workspace status",
    description:
      "Workspace summary: repos and their heads, agents and their per-repo state (synced, ahead, diverged, dirty). Call this first.",
    annotations: READS,
    inputSchema: obj({
      format: {
        type: "string",
        enum: ["text", "json"],
        description: "text (default) for reading, json for the full state",
      },
    }),
    run: ({ client }, a) =>
      a.format === "json" ? client.state() : client.summary(),
  }),
  tool({
    name: "sync",
    title: "Sync repositories",
    description:
      "Clone missing repos, fetch, and fast-forward every repo under the workspace root to the newest known head. Publishes heads the server does not know yet. Returns each repo's status: synced, ahead, diverged, blocked, off-branch or error. Never discards local work.",
    annotations: SETTLES,
    inputSchema: obj({}),
    run: ({ client }) => client.syncOnce(),
  }),
  tool<{ repos?: string[] }>({
    name: "publish",
    title: "Publish pushed heads",
    description:
      "After git push: fetch and record the new remote head of each repo, so other agents fast-forward to it. Returns `published`, one entry per repo.",
    annotations: SETTLES,
    inputSchema: obj({
      repos: {
        type: "array",
        items: { type: "string" },
        description: "Repo names; all repos when omitted",
      },
    }),
    run: async ({ client }, a) => ({
      published: await client.publish(a.repos),
    }),
  }),
  tool<{ name: string; url: string; branch?: string }>({
    name: "repo_add",
    title: "Add or change a repository",
    description:
      "Register a repo in the workspace, or change its url or tracked branch. Changing the tracked branch of a repo forgets its recorded head and what every agent reported for it.",
    // Destructive because of the changed branch: the head and every agent's status of that repo go.
    annotations: REMOVES,
    inputSchema: obj(
      {
        name: str("Short name; also the checkout directory"),
        url: str("git clone url"),
        branch: str("Tracked branch, default main"),
      },
      ["name", "url"],
    ),
    run: ({ client }, a) => client.addRepo(a.name, a.url, a.branch || "main"),
  }),
  tool<{ name: string }>({
    name: "repo_remove",
    title: "Remove a repository",
    description:
      "Remove a repo from the workspace. Local checkouts are not touched.",
    annotations: REMOVES,
    inputSchema: obj({ name: str("Repo name") }, ["name"]),
    run: ({ client }, a) => client.removeRepo(a.name),
  }),
  tool<{ repo?: string }>({
    name: "peers",
    title: "Agents online",
    description:
      "Agents online right now, other than you, with their task and per-repo state.",
    annotations: READS,
    inputSchema: obj({ repo: str("Only agents with this repo") }),
    run: ({ client }, a) => client.peers(a.repo ?? ""),
  }),
  tool<{ since?: number; wait_ms?: number; types?: string[] }>({
    name: "events",
    title: "Workspace events",
    description:
      "The workspace event log after seq `since` (heads, repositories, agents joining and leaving). With wait_ms, waits up to that long for the next event; pass the returned seq as since next time.",
    annotations: READS,
    inputSchema: obj({
      since: int(
        "Only events after this seq; 0 (the default) for all that are kept",
        { minimum: 0 },
      ),
      wait_ms: int("Wait up to this many milliseconds for the next event", {
        minimum: 0,
        maximum: 25000,
      }),
      types: {
        type: "array",
        items: { type: "string" },
        description: "Only these event types, e.g. head",
      },
    }),
    outputSchema: shape({
      events: {
        type: "array",
        items: shape({ seq: { type: "integer" }, type: { type: "string" } }),
      },
      seq: { type: "integer" },
    }),
    run: ({ client }, a) =>
      client.events({ since: a.since, wait: a.wait_ms, types: a.types }),
  }),
  // ---- a pod run: this machine's work tree in your pod (the engine's `pod run`) ----------------
  tool<PodRunArgs>({
    name: "pod_run",
    title: "Run in your pod",
    description:
      "Try an uncommitted change in your pod: the work tree at dir (what git lists, uncommitted and untracked files too) goes into a folder of its own in the pod, the command runs there as the repo's user, and the answer is its exitCode, the last of its output and the run's record (id, files, junit counts). The pod's own clone is never touched. Runs only where your HQ and its engine are. A variable reaches the command by NAME (env); never put a value in the command. download and junit bring files back to .hq/runs/<id>/ on this machine; JUnit is counted here and the XML never leaves. post (a channel) or re (a message id) puts the run's summary on the board. The folder holds only what git lists (no node_modules): install runs the member's updateContentCommand there first. Cancelling the call stops the run in the pod too.",
    annotations: ADDS,
    inputSchema: obj(
      {
        host: str("The host id (.hq/hosts/<id>.yml)"),
        user: str("Whose pod: their GitHub login"),
        command: strs(
          'The command and its arguments, e.g. ["pnpm", "test"]; shell syntax needs ["bash", "-c", "…"]',
        ),
        repo: str(
          "The fleet file (default .hq/factory.yml) or a devcontainer.json",
        ),
        entry: str("The pod's member, owner/name (default: the selected one)"),
        dir: str(
          "A folder in the work tree to send (default: where this server runs)",
        ),
        env: strs(
          "Variable names to pass from here, or prefixes written PREFIX_*; CI and NODE_OPTIONS pass when set",
        ),
        download: strs(
          "Paths or globs in the run folder to bring back to .hq/runs/<id>/",
        ),
        junit: strs(
          "JUnit XML paths or globs in the run folder: brought back and counted",
        ),
        keep: {
          type: "boolean",
          description: "Leave the run folder in the pod (removed by default)",
        },
        install: {
          type: "boolean",
          description:
            "Run the member's updateContentCommand in the run folder first: the folder holds only what git lists, so no node_modules",
        },
        post: str("A board channel to post the run's summary to"),
        re: str("A message id to reply to with the run's summary"),
      },
      ["host", "user", "command"],
    ),
    check: (a) =>
      a.command.length
        ? a.post && a.re
          ? "give post or re, not both"
          : null
        : "command must name a program",
    outputSchema: shape({
      id: { type: "string" },
      exitCode: { type: "integer" },
    }),
    // A cancel reaches it, though it changes something: stopping a run stops it in the pod too.
    cancellable: true,
    run: ({ board }, a) => podRun(board, a),
  }),
  tool<{ run?: string }>({
    name: "pod_status",
    title: "Pod runs",
    description:
      "The runs pod_run made from this machine, newest first: each one's id, member, command, exit code, JUnit counts and the files it brought back. One run with its id.",
    annotations: READS,
    inputSchema: obj({
      run: str("A run's id; the last 20 runs when left out"),
    }),
    outputSchema: shape({ runs: { type: "array", items: { type: "object" } } }),
    run: (_, a) => podRuns(a.run),
  }),
];

// Every board tool may name the board it is about. Left out, it is this server's board as before. A board
// on another gateway is written `name@https://host` (or the address `hq board url` prints) and is
// reached with the login saved for that gateway, as an agent; this server's own token never goes there.
const BOARD_ARG = str(
  "The board, when it is not this server's own: a name, name@https://host, or https://host/b/name",
);
for (const t of TOOLS)
  if (t.name.startsWith("board_")) t.inputSchema.properties.board = BOARD_ARG;

export const toolsByName: ReadonlyMap<string, Tool> = new Map(
  TOOLS.map((t) => [t.name, t]),
);
// What tools/list says of a tool: everything but the code behind it.
export const LISTED_TOOLS = TOOLS.map(
  ({ name, title, description, annotations, inputSchema, outputSchema }) => ({
    name,
    title,
    description,
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
    annotations,
  }),
);

function isOfType(type: Property["type"], v: unknown): boolean {
  switch (type) {
    case "integer":
      return Number.isInteger(v);
    case "array":
      return Array.isArray(v) && v.every((x) => typeof x === "string");
    default:
      return typeof v === type;
  }
}

// The check of a call's arguments against the tool's own schema: required arguments, no unknown ones,
// their JSON types, enums and number bounds, then the tool's own rule if it has one.
export function checkArguments(tool: Tool, args: unknown): string | null {
  if (!isObject(args)) return "arguments must be an object";
  const { properties, required } = tool.inputSchema;
  for (const k of required)
    if (args[k] === undefined || args[k] === "")
      return `missing required argument: ${k}`;
  for (const [k, v] of Object.entries(args)) {
    // Own names only: `__proto__`, `constructor` and the like are not arguments of any tool.
    if (!Object.hasOwn(properties, k)) return `unknown argument: ${k}`;
    const p = properties[k]!;
    if (!isOfType(p.type, v))
      return `argument ${k} must be ${p.type === "array" ? "an array of strings" : `a ${p.type}`}`;
    if (p.enum && !p.enum.includes(v as string))
      return `argument ${k} must be one of ${p.enum.join(", ")}`;
    if (p.minimum !== undefined && (v as number) < p.minimum)
      return `argument ${k} must be at least ${p.minimum}`;
    if (p.maximum !== undefined && (v as number) > p.maximum)
      return `argument ${k} must be at most ${p.maximum}`;
  }
  return tool.check?.(args) ?? null;
}
