// src/chat/board-reads.ts -- what the screens read of a board: its channels, threads, runs and questions,
// derived from the state (src/chat/chat-store.ts) each time and kept nowhere.

import type { Board, Message, Share } from "../api/answers.ts";
import type {
  AgentRow,
  AgentState,
  AskView,
  ChatState,
  Id,
  PendingPost,
  RunView,
  SidebarLists,
  ThreadRow,
} from "./board-state.ts";
import { at, labelsOf } from "./chat-store.ts";
import {
  actorOf,
  channelAgent,
  guestOf,
  handleOf,
  handleOfActor,
  isAgent,
  ownerOf,
  sameHandle,
} from "./handles.ts";
import {
  type RunCardObservation,
  askCardState,
  runCardState,
} from "./run-card-lifecycle.ts";

/** On a message that asks my agent for a draft of a reply: the channel and the thread the reply goes to. */
export const REPLY_IN = "reply.in";
export const REPLY_TO = "reply.to";
/** On a message that asks my agent to check a change for me: the review and its revision (src/review/agent-check.ts). */
export const CHECK_OF = "review.check";
/** On a message that has my agent run a change, or stop it: the review and its revision, or `stop` (src/review/trial.ts). */
export const TRY_OF = "review.try";
/** Was this conversation begun from a place that shows its answer itself? Then no list shows it too. */
export const isErrand = (m: Pick<Message, "labels"> | undefined): boolean =>
  [REPLY_TO, CHECK_OF, TRY_OF].some((label) => !!m?.labels?.[label]);
/** What a run's message says before the answer has a first word (the runner's own constant). */
export const WORKING = "_working…_";

// A run the board calls working, whose agent is offline, is "not responding" after this long (a blip
// of the agent's connection is not a dead agent); one whose agent is there but silent, after this.
const RUN_GONE_MS = 90 * 1000;
const RUN_QUIET_MS = 30 * 60 * 1000;

/** Was the channel's list read since the feed last began a new baseline? */
export function listCurrent(state: ChatState, channel: string): boolean {
  const l = state.lists[channel];
  return !!l && l.loaded && l.epoch === state.baseline;
}

/** The workspace's row for an agent, by its id or its board handle, or null. */
export function agentOf(
  state: ChatState | null | undefined,
  id: Id,
): AgentRow | null {
  if (!state || !id || !isAgent(id)) return null;
  const direct = state.agents[id];
  if (direct) return direct;
  for (const g of Object.values(state.agents))
    if (sameHandle(g.id, id)) return g;
  return null;
}

// The coding agents a pod answers with, as a person calls them. An agent reports which it is
// (`info.harness`), and a sign-in card says which it is for (`login.provider`), in these words.
const HARNESS_NAMES: Readonly<Record<string, string | undefined>> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};
// The order a pod's agents are listed in, whatever their ids sort to (one pod's agents stay together).
const HARNESS_ORDER = ["claude", "codex", "antigravity"];

/** `claude` -> 'Claude Code'; null for what is not one of the three. */
export const harnessName = (harness: Id): string | null =>
  HARNESS_NAMES[String(harness || "")] || null;

/**
 * What a post that came in from outside is signed with: a hook writes as the profile `hook-<name>` of whoever made
 * it (apps/gateway/src/workspace/hooks.ts), and nothing runs on anybody's computer. `ada/hook-release-checks` -> 'Release checks'.
 */
export function hookNameOf(id: Id): string | null {
  const name = /^hook-(.+)$/
    .exec(handleOf(id).split("/")[1] ?? "")?.[1]
    ?.replaceAll("-", " ");
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : null;
}

/** The open board's other side, when it is a channel of another company's HQ. */
export const remoteOf = (
  state: ChatState | null | undefined,
): Board["from"] | null =>
  state?.boards?.find((b) => b.name === state.board)?.from ?? null;

/** A channel as it is shared with another company, once its link was used. */
export const sharedWith = (
  state: ChatState,
  channel: string,
): Share | undefined =>
  state.shares.find((s) => s.channel === channel && s.state === "accepted");

/** A person, and the company they are of when it is not mine. In another company's channel its own people have the plain logins. */
export function personOf(
  state: ChatState | null | undefined,
  id: Id,
): { login: string; company: string | null } {
  const guest = guestOf(id);
  const from = remoteOf(state);
  const login = guest?.login ?? String(id || "");
  if (from) return { login, company: guest ? null : from.hq };
  const partner = state?.shares.find((s) => s.peer === guest?.peer)?.partner;
  return { login, company: guest ? (partner ?? guest.peer) : null };
}

/**
 * What someone is called on screen. A person is their login; an agent is the
 * name in its description (apps/gateway/src/workspace/card.ts: its `name` field), else
 * the coding agent it says it is (a pod can answer with several, each its own agent), else
 * its label. The id itself stays the identity -- in @mentions -- and never changes.
 */
export function nameOf(state: ChatState | null | undefined, id: Id): string {
  if (!isAgent(id)) {
    const { login, company } = personOf(state, id);
    return company ? `${login} (${company})` : login;
  }
  const g = agentOf(state, id);
  return (
    (g && g.card && g.card.name) ||
    (g && harnessName(g.harness)) ||
    hookNameOf(id) ||
    handleOf(id).split("/")[1] ||
    String(id)
  );
}

/** Whose an agent is, from where I stand: 'your computer' or "ada's computer" (where it runs). `me` is my login. */
export function whoseOf(id: Id, me: Id): string {
  const owner = ownerOf(id);
  return owner.toLowerCase() === String(me || "").toLowerCase()
    ? "your computer"
    : `${owner}'s computer`;
}

/** The address an agent's work can be seen at, when its computer has one. */
export function previewOf(state: ChatState, id: Id): string | null {
  const pod: { project?: string; hostname?: unknown } | null | undefined =
    agentOf(state, id)?.pod;
  return pod && typeof pod.hostname === "string" && pod.hostname
    ? pod.hostname
    : null;
}

/** An agent's card summary ({name, description, iconUrl, version}), or null. */
export function cardOf(
  state: ChatState | null | undefined,
  id: Id,
): AgentRow["card"] {
  const g = agentOf(state, id);
  return (g && g.card) || null;
}

export function agentState(
  state: ChatState | null | undefined,
  id: Id,
): AgentState {
  const g = agentOf(state, id);
  return g ? g.state : "offline";
}

/** Whether a pod's agent is signed in to its harness: ok | needed | signing-in | unknown. */
export function agentAuth(state: ChatState | null | undefined, id: Id): string {
  const g = agentOf(state, id);
  return (g && g.auth) || "unknown";
}

const loginOfMe = (state: ChatState): string | null =>
  state.me ? state.me.login : null;

/** Who wrote a message, as a handle: `ada`, or `ada/pod` for an agent. */
export function authorOf(m: Message | null | undefined): string {
  if (m && m.author && m.author.handle) return m.author.handle;
  return m && m.by ? handleOfActor(m.by.actor) : "";
}

/** Did I write it, in person (never one of my agents)? */
export const isMine = (
  state: ChatState,
  m: Message | null | undefined,
): boolean => !!(state.me && m && m.by && m.by.actor === state.me.actor);
/**
 * Is it by an agent the workspace lists (of anyone's pod)? A profile is not enough: a board's own
 * frontend writes under its person's principal with a profile too, and what it writes is a stranger's.
 */
export function isKnownAgent(
  state: ChatState,
  m: Message | null | undefined,
): boolean {
  return !!(m && m.by && m.by.profile && agentOf(state, authorOf(m)));
}
/** Is it by one of MY agents: my principal, and an agent my pod lists under that profile? */
export const isMyAgents = (
  state: ChatState,
  m: Message | null | undefined,
): boolean =>
  !!(
    state.me &&
    m &&
    m.by &&
    m.by.principal === state.me.principal &&
    isKnownAgent(state, m)
  );

/** A channel's title: `#team`, or for an agent's own channel who it is ("Claude Code · your computer"). */
export function titleOf(state: ChatState, path: string): string {
  const agent = channelAgent(path);
  if (agent)
    return `${nameOf(state, agent)} · ${whoseOf(agent, loginOfMe(state))}`;
  return `#${path}`;
}

/** How many messages a channel got since I last looked (0 when the board does not count them). */
export function unreadOf(state: ChatState, path: string): number {
  const c = state.channels[path];
  if (!c || typeof c.messages !== "number" || state.seen === null) return 0;
  return Math.max(0, c.messages - (state.seen[path] || 0));
}

// The pod an agent reports it runs in (`info.pod.project`, its compose project), '' when it reports none.
const podName = (g: AgentRow): string => String((g.pod && g.pod.project) || "");
const harnessRank = (g: AgentRow): number => {
  const i = g.harness === null ? -1 : HARNESS_ORDER.indexOf(g.harness);
  return i < 0 ? HARNESS_ORDER.length : i;
};

/** The order agents of one person are listed in, whatever they do at the moment. */
export const byHarness = (a: AgentRow, b: AgentRow): number =>
  harnessRank(a) - harnessRank(b) || a.id.localeCompare(b.id);

// The channel list: my agents (each opens its own channel), the channels, and
// other people's agents' channels apart.
export function sidebar(state: ChatState): SidebarLists {
  const me = loginOfMe(state);
  const mine = (id: string): boolean =>
    !!me && ownerOf(id).toLowerCase() === me.toLowerCase();
  // None of them answers in another company's channel.
  const agents = remoteOf(state) ? [] : Object.values(state.agents);
  const myAgents = agents
    .filter((g) => isAgent(g.id) && mine(g.id))
    .sort((a, b) => podName(a).localeCompare(podName(b)) || byHarness(a, b));
  const all = Object.values(state.channels).sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const channels = all.filter((c) => !c.path.startsWith("agents/"));
  const agentChannels = all.filter((c) => {
    const agent = channelAgent(c.path);
    return !!agent && !mine(agent);
  });
  return { myAgents, channels, agentChannels };
}

/** May this person use the board: on one for a GitHub team, only who is in the team; in another company's channel, who has written there. */
export function isHere(state: ChatState, login: string): boolean {
  const key = login.toLowerCase();
  if (remoteOf(state))
    return Object.values(state.actors).some(
      (x) => x.handle?.toLowerCase() === key,
    );
  return !state.people || state.people.some((p) => p.toLowerCase() === key);
}

/**
 * Everyone I can @mention, as handles: people first, then agents. Whoever has
 * written on this board, the agents of mine and every agent's owner. A teammate's agent answers only them, so it is not offered.
 */
export function mentionable(state: ChatState): string[] {
  const me = state.me ? state.me.handle.toLowerCase() : "";
  const set = new Map<string, string>();
  const mine = (id: Id): boolean => !!me && ownerOf(id).toLowerCase() === me;
  const add = (h: Id): void => {
    const handle = String(h || "");
    if (
      handle &&
      handle.toLowerCase() !== me &&
      !set.has(handle.toLowerCase()) &&
      isHere(state, ownerOf(handle))
    )
      set.set(handle.toLowerCase(), handle);
  };
  for (const login of state.people ?? []) add(login.toLowerCase());
  for (const x of Object.values(state.actors))
    if (
      x.handle &&
      (x.kind === "person" || (x.kind === "agent" && mine(x.handle)))
    )
      add(x.handle);
  for (const g of Object.values(state.agents)) {
    add(ownerOf(g.id).toLowerCase());
    if (isAgent(g.id) && mine(g.id)) add(handleOf(g.id));
  }
  return [...set.values()].sort(
    (a, b) => Number(isAgent(a)) - Number(isAgent(b)) || a.localeCompare(b),
  );
}

/** Does this text mention me (or, with `agents`, one of my agents), outside what a handle merely starts? */
export function mentionsMe(
  state: ChatState,
  text: Id,
  { agents = false }: { agents?: boolean } = {},
): boolean {
  if (!state.me || !text) return false;
  const esc = (s: string): string =>
    String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const who: [string, string][] = [[state.me.handle, state.me.actor]];
  if (agents)
    for (const g of Object.values(state.agents))
      if (isAgent(g.id) && sameHandle(ownerOf(g.id), state.me.handle))
        who.push([handleOf(g.id), actorOf(g.id)]);
  return who.some(([handle, actor]) =>
    new RegExp(
      `(^|[^A-Za-z0-9_@/.-])(?:@${esc(handle)}(?![A-Za-z0-9_/-])|@\\[${esc(actor)}\\])`,
      "i",
    ).test(String(text)),
  );
}

// ---- runs and asks, derived from labels -------------------------------------------

export const isRun = (m: Message | null | undefined): boolean =>
  labelsOf(m).run !== undefined;
export const isAsk = (m: Message | null | undefined): boolean =>
  labelsOf(m).ask !== undefined;
const isPart = (m: Message | null | undefined): boolean =>
  labelsOf(m)["run.part"] !== undefined;

/** The replies of a thread, as messages, oldest first. */
function repliesOf(state: ChatState, root: Id): Message[] {
  const t = root ? state.replies[root] : undefined;
  return t
    ? t.ids.map((id) => state.messages[id]).filter((m): m is Message => !!m)
    : [];
}

/** The first link in a text (an agent's sign-in page), or null. */
export function firstLink(text: unknown): string | null {
  const m = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/.exec(String(text || ""));
  return m ? m[0] : null;
}

// What the run's own card observes (src/chat/run-card-lifecycle.ts folds it into a state). Two cards read
// each other -- a run's questions are expired when the run is not working, a run is waiting on me
// when a question is -- so what a question needs of its run is only this, never its questions' cards.
/** What a run card observes of its thread, with the pieces it was read from. */
interface RunObs extends RunCardObservation {
  all: Message[];
  parts: Message[];
  asks: Message[];
  label: string | undefined;
  quiet: boolean;
  stopping: boolean;
  gap: boolean;
}

function runObs(state: ChatState, m: Message, now: number): RunObs {
  const all = repliesOf(state, m.re);
  const mine = (r: Message): boolean => r.replyTo === m.id && !r.deleted;
  const parts = all.filter((r) => isPart(r) && mine(r));
  const asks = all.filter((r) => isAsk(r) && mine(r));
  const label = labelsOf(m).run;
  const g = agentOf(state, authorOf(m));
  const offline = !!g && g.state === "offline";
  const stamp = (x: Message): number =>
    Math.max(at(x), x && x.editedAt ? Date.parse(x.editedAt) || 0 : 0);
  const lastActivity = Math.max(
    stamp(m),
    ...parts.map(stamp),
    ...asks.map(stamp),
  );
  // A question that waits for its owner is the agent waiting, not the agent gone.
  const waiting = asks.some((a) => labelsOf(a).answer === undefined);
  const quiet =
    label === "running" &&
    ((offline && now - lastActivity > RUN_GONE_MS) ||
      (!waiting && now - lastActivity > RUN_QUIET_MS));
  const stopping = all.some(
    (r) => mine(r) && isMine(state, r) && labelsOf(r).answer === "cancel",
  );
  // The run is the answer's first part, and the others are numbered from 2: a number missing below the highest is part of the answer not here.
  const numbers = new Set(
    parts.map((p) => Number(labelsOf(p)["run.part"])).filter(Number.isInteger),
  );
  const top = Math.max(0, ...numbers);
  let gap = false;
  for (let n = 2; n <= top; n += 1) if (!numbers.has(n)) gap = true;
  return { all, parts, asks, label, quiet, stopping, gap };
}

/**
 * A question as its card reads it: what it asks, where it stands (`card`: pending, answering,
 * answered, expired or foreign: src/chat/run-card-lifecycle.ts), and whether I am the one who may answer.
 * Only the agent's owner in person answers: `mine` is "this is an agent of MY pod".
 */
export function askOf(
  state: ChatState,
  m: Message,
  now: number = Date.now(),
): AskView {
  const labels = labelsOf(m);
  const mine = isMyAgents(state, m);
  const known = isKnownAgent(state, m);
  // My answer on its way: posted, and the agent has not marked the question yet.
  const posted =
    mine &&
    repliesOf(state, m.re).some(
      (r) =>
        r.replyTo === m.id &&
        isMine(state, r) &&
        labelsOf(r).answer !== undefined &&
        !r.deleted,
    );
  const handed = !!state.handed[m.id];
  // Its run is over without marking it (the agent was stopped, or is gone).
  const run = m.replyTo ? state.messages[m.replyTo] : null;
  const runState =
    run && isRun(run) ? runCardState(runObs(state, run, now)) : "running";
  const stale = runState !== "running" && runState !== "stopping";
  const card = askCardState({
    mine,
    answer: labels.answer === undefined ? null : labels.answer,
    posted: posted || handed,
    stale,
  });
  return {
    id: m.id,
    message: m,
    kind: labels.ask === "login" ? "login" : "permission",
    card,
    answer: labels.answer || null,
    pending: labels.answer === undefined,
    sent: posted || handed,
    mine,
    known,
    owner: ownerOf(authorOf(m)),
    agent: authorOf(m),
    // a sign-in: what a stranger's question says is never offered as a link or a field
    provider: labels["login.provider"] || null,
    providerName: harnessName(labels["login.provider"]),
    secretWanted: mine && labels["login.secret"] === "wanted",
    url: mine && labels.ask === "login" ? firstLink(m.text) : null,
  };
}

/**
 * A run as its card reads it: where it stands (`state`: running, stopping, stale, done, failed,
 * canceled, interrupted or truncated: src/chat/run-card-lifecycle.ts; `label` is what the board says), the
 * answer so far (its own text and the parts a long answer continues in), and what it asked.
 */
const askedOf = (state: ChatState, m: Message): Message | null => {
  const id = m.replyTo || m.re;
  return (id ? state.messages[id] : undefined) || null;
};

export function runOf(
  state: ChatState,
  m: Message,
  now: number = Date.now(),
): RunView {
  const o = runObs(state, m, now);
  const parts = o.parts
    .slice()
    .sort(
      (a, b) =>
        Number(labelsOf(a)["run.part"]) - Number(labelsOf(b)["run.part"]),
    );
  const own = m.text === WORKING ? "" : String(m.text || "");
  const card = runCardState(o);
  return {
    id: m.id,
    message: m,
    label: o.label,
    state: card,
    running: card === "running",
    stopping: card === "stopping",
    partsMissing: o.gap,
    text: own + parts.map((p) => p.text).join(""),
    files: [m, ...parts].flatMap((p) => p.attachments ?? []),
    asks: o.asks.map((r) => askOf(state, r, now)),
    mine: isMyAgents(state, m),
    known: isKnownAgent(state, m),
    owner: ownerOf(authorOf(m)),
    agent: authorOf(m),
    // The message it answers: the one it was posted in reply to.
    asked: askedOf(state, m),
  };
}

// A reply that is a run's own bookkeeping and is drawn inside its card, not as
// a row of its own: a further part of the answer, a question hanging under a
// run that is here, and the reply that answers a question or stops a run.
function isBookkeeping(state: ChatState, m: Message): boolean {
  if (isPart(m)) return true;
  const target = m.replyTo ? state.messages[m.replyTo] : null;
  if (isAsk(m)) return !!(target && isRun(target));
  return (
    labelsOf(m).answer !== undefined &&
    !!target &&
    (isAsk(target) || isRun(target))
  );
}

/** A thread as its rows: the root, then every reply a person reads, oldest first. */
export function thread(state: ChatState, root: string): Message[] {
  const r = state.messages[root];
  const list = repliesOf(state, root).filter((m) => !isBookkeeping(state, m));
  return r ? [r].concat(list) : list;
}

/** The newest run in a thread, or null. */
export function latestRun(state: ChatState, root: string): Message | null {
  return (
    repliesOf(state, root)
      .filter((m) => isRun(m) && !m.deleted)
      .at(-1) || null
  );
}

/** How many replies a thread has: the board's count, or the thread's own once it is read in full. */
export function replyCount(state: ChatState, root: string): number {
  const t = state.replies[root];
  const s = state.summaries[root];
  if (t && t.loaded) {
    const own = t.ids.filter(
      (id) => state.messages[id] && !state.messages[id].deleted,
    ).length;
    // A thread with older replies unread has more than it holds: the board's count stands.
    return t.more && s ? Math.max(own, s.replies) : own;
  }
  return s ? s.replies : 0;
}

/** Are there replies older than the ones held, not yet read (a thread longer than one read)? */
export function hasOlderReplies(state: ChatState, root: string): boolean {
  const t = state.replies[root];
  return !!(t && t.loaded && t.more);
}

/** The oldest reply held of a thread, or null: where a read of the older ones must reach. */
export function oldestReply(state: ChatState, root: string): string | null {
  const t = state.replies[root];
  const id = t ? t.ids.find((x) => state.messages[x]) : null;
  return id || null;
}

/** When a thread was last written in. */
export function activityOf(state: ChatState, root: string): number {
  const s = state.summaries[root];
  const last = s && s.last ? state.messages[s.last] : null;
  return Math.max(
    at(state.messages[root]),
    at(last),
    ...repliesOf(state, root).slice(-1).map(at),
  );
}

/**
 * A channel's threads, the one written in last at the bottom:
 * [{root, replies, last, run, at}]. A deleted root with nothing under it is gone.
 */
export function threadsOf(state: ChatState, channel: string): ThreadRow[] {
  const l = state.lists[channel];
  if (!l) return [];
  const out: ThreadRow[] = [];
  for (const id of l.ids) {
    const root = state.messages[id];
    if (!root || root.re) continue;
    const replies = replyCount(state, id);
    if (root.deleted && !replies) continue;
    const s = state.summaries[id];
    const known =
      repliesOf(state, id)
        .filter((m) => !m.deleted && !isBookkeeping(state, m))
        .at(-1) || null;
    out.push({
      root,
      replies,
      last: known || (s && s.last ? state.messages[s.last] : null) || null,
      run: latestRun(state, id),
      at: activityOf(state, id),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Has a thread something I have not read: written after I last read it, and after this browser first looked? */
export function threadUnread(state: ChatState, root: string): boolean {
  if (state.since === null) return false;
  return (
    activityOf(state, root) >
    Math.max(state.since, state.threadsSeen[root] || 0)
  );
}

/** My posts on their way in one place: a channel's new threads (`re` null) or a thread's replies. */
export function pendingIn(
  state: ChatState,
  channel: string,
  re: string | null = null,
): PendingPost[] {
  return state.pending.filter(
    (p) => p.channel === channel && (p.re || null) === (re || null),
  );
}

/** What a person last said in the thread `root` when it tags me and I have not answered it: what my agent can draft a reply to. */
export function tagOf(state: ChatState, root: string): Message | null {
  if (!state.mentions.ids.includes(root)) return null;
  const said = thread(state, root).filter(
    (m) =>
      !m.deleted &&
      !isRun(m) &&
      !isPart(m) &&
      !isAsk(m) &&
      !isAgent(authorOf(m)),
  );
  const last = said.at(-1);
  return last && !isMine(state, last) && !last.labels?.review ? last : null;
}

/** The questions my agents asked that still wait for me, newest first. */
export function waitingAsks(
  state: ChatState,
  now: number = Date.now(),
): AskView[] {
  const out: AskView[] = [];
  for (const m of Object.values(state.messages)) {
    if (!isAsk(m) || m.deleted) continue;
    const a = askOf(state, m, now);
    // Pending only: not answered, not mine to answer, its run over or its agent gone.
    if (a.card !== "pending") continue;
    const g = agentOf(state, authorOf(m));
    if (g && g.state === "offline") continue; // a stopped agent cannot act on an answer
    out.push(a);
  }
  return out.sort((a, b) => at(b.message) - at(a.message));
}
