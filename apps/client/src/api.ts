// src/api.ts -- the app's whole conversation with gateway, the host's
// coordination server (apps/gateway/ in this repository).
//
// Two families of routes, both on the app's own origin:
//   /b, /b/<board>/...   the BOARDS: channels, threads, messages, reactions,
//                        labels, attachments (an open message-board protocol
//                        the gateway serves; its live feed is src/board-feed.ts)
//   /w/<workspace>/...   what a board has no notion of: agents (card, log),
//                        repositories, the overview numbers, the activity
//                        feed, reviews, connected services
//
// Plain TypeScript: no React, no DOM, an injected `fetch`, so `node --test`
// drives it (api.test.ts).  Every path is the app's own origin, whose Pages
// worker holds the token in an HttpOnly cookie and adds the bearer itself
// (apps/client/pages/_worker.js): this file never sees a credential.

import { friendly, report } from './errors.ts';
import type { ReviewComment, ReviewDetail, ReviewRevision, ReviewSummary } from './review/shared.ts';

// ---- what the gateway and the boards answer -----------------------------------------------------

/** A file on a message, as the board lists it (and answers an upload). */
export interface Attachment {
  id: string;
  name: string;
  type: string;
  size: number;
}

/** Who wrote a message, as the board's actor. */
interface MessageBy {
  actor: string;
  principal: string;
  profile?: string | null;
}

/** The author as the board names them: `handle` is `ada` or `ada/pod`. */
interface MessageAuthor {
  kind?: string;
  handle: string;
  name?: string;
}

/** A message's labels (a run, an ask, an answer: the agent runner writes them) and reactions (name -> actors). */
export type Labels = Record<string, string>;
export type Reactions = Record<string, string[]>;

/** A task root's own record: its state and who holds it. */
export interface TaskInfo {
  state: string;
  owner?: string | null;
  for?: string | null;
  epoch?: number;
  claim?: { actor: string; until?: string } | null;
  needs?: string[];
  result?: string | null;
  reason?: string | null;
}

/** A message as the board gave it (the newest view known). Labels carry runs, asks and answers. */
export interface Message {
  id: string;
  channel: string;
  text: string;
  re?: string | null;
  replyTo?: string | null;
  labels?: Labels;
  reactions?: Reactions;
  by?: MessageBy;
  author?: MessageAuthor;
  attachments?: Attachment[];
  createdAt: string;
  editedAt?: string | null;
  deleted?: boolean;
  version?: number;
  /** Only a task's root carries it. */
  task?: TaskInfo;
}

/** A board of the gateway. */
export interface Board {
  name: string;
  url?: string;
  creator?: string;
  createdAt?: string;
}

/** A channel as the board lists it. */
export interface ChannelInfo {
  path: string;
  messages?: number;
  threads?: number;
  local?: boolean;
}

/** Everyone who has written on a board: a person or an agent. */
export interface ActorInfo {
  id: string;
  kind?: string;
  handle?: string;
  name?: string;
}

/** A task's root message: a board message that carries `task`. */
export type TaskRoot = Message & { task: TaskInfo };

/** One thread of a board with what is under it: the root, a count of replies and the newest reply. */
export interface BoardThread {
  message: Message;
  replies: number;
  last: Message | null;
}

/** One event of a board's feed. An event that concerns a message carries it as it is after the event. */
export interface BoardEvent {
  cursor: string;
  type: string;
  createdAt?: string;
  payload?: { channel?: string; [field: string]: unknown };
  message?: Message;
  actor?: ActorInfo;
}

/** A lease on a task: the token shows once, and every later call of the claim sends it back with its epoch. */
export interface Claim {
  epoch: number;
  token: string;
  until?: string;
}

/** Who a grant is for. */
export type Principal = { kind: 'user'; userId: string; email?: string | null } | { kind: 'everyone' | 'all-users' };

/** What a grant allows, by channel pattern: every verb, or a list of them. */
type Can = Record<string, 'all' | string[]>;

/** A grant of the board: which principals may do what at a channel pattern. */
export interface Grant {
  id: string;
  principals: Principal[];
  can: Can;
}

/** What a grant is made of (the board gives it an id). */
export interface GrantInput {
  principals: Principal[];
  can: Can;
}

/** Incoming hook of a channel: an app that posts there through a secret address. */
export interface Hook {
  id: string;
  name: string;
  channel: string;
  createdAt?: string;
  lastUsedAt?: string | null;
}

/** A person or agent as who-am-I answers. */
export interface WhoAmI {
  login: string;
  agent?: string;
}

/** The gateway's public defaults: whether sign-in is on and the workspace a client opens when it names none. */
export interface AuthConfig {
  workspace?: string;
  server?: string;
  github?: { web_flow?: boolean };
}

/** What an agent's heartbeat reports of one repository's checkout. */
export interface AgentCheckout {
  head?: string | null;
  dirty?: boolean;
  status?: string | null;
  detail?: string | null;
  branch?: string | null;
}

/** A repository as the workspace state lists it. */
export interface StateRepo {
  name: string;
  url?: string;
  branch?: string;
  head?: string | null;
  head_by?: string | null;
  head_at?: number | null;
}

/** An agent of the workspace as its feed lists it. */
export interface WorkspaceAgent {
  id: string;
  online?: boolean;
  info?: { working?: boolean; auth?: string; harness?: string | null; task?: string; pod?: { project?: string } | null };
  card?: { name?: string; description?: string; iconUrl?: string; version?: string } | null;
  last_seen?: number | string | null;
  repos?: Record<string, AgentCheckout | undefined> | null;
}

/** The workspace's state: its feed's position and its agents; the rest is read by the module that wants it. */
export interface WorkspaceState {
  seq?: number;
  agents?: WorkspaceAgent[];
  repos?: StateRepo[] | null;
  [field: string]: unknown;
}

/** One event of the workspace's live feed. */
export interface WorkspaceEvent {
  seq?: number | null;
  type?: string;
  [field: string]: unknown;
}

/** One line of an agent's own log. */
export interface AgentLogLine {
  id: number;
  [field: string]: unknown;
}

/** What an activity event carries, by what it says (all optional: a type reads its own). */
export interface ActivityData {
  agent?: string;
  by?: string;
  where?: string;
  asked_by?: string;
  kind?: string;
  state?: string;
  duration_ms?: number;
  steps?: { status?: string; title?: string }[];
  files?: string[] | number;
  repos?: { repo: string; status: string; detail?: string }[];
  repo?: string;
  branch?: string;
  sha?: string;
  message?: string;
  name?: string;
  review?: string;
  title?: string;
  author?: string;
  author_agent?: string;
  added?: number;
  removed?: number;
  revision?: number;
  head?: string;
  resolved?: boolean;
  comments?: number;
}

/** One line of the workspace's feed (`GET /activity`). */
export interface ActivityEvent {
  seq: number;
  ts: number | string;
  type: string;
  data?: ActivityData;
}

/** A workflow the person may run at a connected service. */
export interface ChatWorkflow {
  slug: string;
  name?: string;
  description?: string;
  category?: string;
  input?: unknown;
}

/** An answer the app hands whole to the module that reads it field by field. */
interface Passthrough {
  readonly [field: string]: unknown;
}

/** What `fetch` is to this layer: a path and an init, an answer. Injected, so a test needs no network. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The options of one request. */
interface RequestOptions {
  signal?: AbortSignal;
  /** Statuses besides 2xx that are answers, not refusals. */
  okStatuses?: readonly number[];
  timeoutMs?: number;
}

/** A value of a query string: empty ones are left out, a list is repeated, `true` is `1`. */
type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];

/** A file to upload: its bytes, and a name when it has one. */
type Upload = Blob & { readonly name?: string };

// `message` is what a person reads (src/errors.ts: one sentence of what happened
// and what to do); the technical text of the answer is `detail`, kept for the
// console and never shown.
class ApiError extends Error {
  status: number;
  code: string | null;
  detail: string;
  constructor(status: number, code?: unknown, detail?: unknown) {
    super(friendly({ status, code }));
    this.name = 'ApiError';
    this.status = status;
    this.code = typeof code === 'string' && code ? code : null;
    this.detail = typeof detail === 'string' && detail ? detail : `HTTP ${status}`;
    report('api', this, this.detail);
  }
}

const enc = encodeURIComponent;

const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const nameOf = (e: unknown): unknown => asRecord(e)?.name;
const messageOf = (e: unknown): unknown => asRecord(e)?.message;

// How long a request may go unanswered. A long poll waits this much longer than it asks the board to.
const DEFAULT_TIMEOUT_MS = 30000;
const POLL_SLACK_MS = 20000;
const UPLOAD_TIMEOUT_MS = 120000;

/** `?a=1&b=2` from an object: empty values left out, an array repeated (`label=a&label=b`). */
function qs(o?: Record<string, QueryValue>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(o || {})) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    for (const one of Array.isArray(v) ? v : [v]) parts.push(`${k}=${enc(one === true ? '1' : String(one))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/** Where a board's own routes are: `/b/<board><rest>`. The one place that spells it. */
const boardUrl = (board: string, rest = ''): string => `/b/${enc(board)}${rest}`;

function createApi({ fetch: f }: { fetch?: FetchLike } = {}) {
  const found: FetchLike | null = f || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!found) throw new Error('no fetch');
  const doFetch: FetchLike = found;

  // An answer as {status, data}, or an ApiError for a refusal.
  async function read(res: Response, okStatuses?: readonly number[]): Promise<{ status: number; data: unknown }> {
    let data: unknown = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (e) {
        data = null;
      }
    }
    if (res.ok || (okStatuses && okStatuses.includes(res.status))) return { status: res.status, data };
    // Either shape gateway answers: the envelope `{error: {code, message}}` (the boards'
    // own, too), or the older flat `{error, code, detail}` (the same reading
    // @clankerlabs/common's `readErrorEnvelope` does; this file stays dependency-free
    // for `node --test`).
    const body = asRecord(data);
    const env = body && typeof body.error === 'object' && body.error ? asRecord(body.error) : null;
    const code = env ? env.code : body && body.code;
    const detail = env ? env.message : body && (body.detail || (typeof body.error === 'string' ? body.error : null));
    throw new ApiError(res.status, code, detail || `the server answered HTTP ${res.status}`);
  }

  // One request, with a ceiling: a request nobody answers must end (a hung connection left a
  // send "pending" for good). The ceiling covers the body too. A caller's own abort stays an
  // AbortError; running out of time is an ApiError the person reads as offline (code `timeout`).
  async function send(path: string, init: RequestInit, { signal, okStatuses, timeoutMs = DEFAULT_TIMEOUT_MS }: RequestOptions = {}): Promise<{ status: number; data: unknown }> {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, timeoutMs);
    const stop = () => ctl.abort();
    if (signal) {
      if (signal.aborted) ctl.abort();
      else signal.addEventListener('abort', stop, { once: true });
    }
    init.signal = ctl.signal;
    try {
      let res: Response;
      try {
        res = await doFetch(path, init);
      } catch (e) {
        if (timedOut) throw new ApiError(0, 'timeout', `no answer in ${timeoutMs} ms`);
        // Never answered (no network, a closed connection): the person is offline.
        if (nameOf(e) === 'AbortError') throw e;
        throw new ApiError(0, 'offline', messageOf(e));
      }
      try {
        return await read(res, okStatuses);
      } catch (e) {
        if (timedOut && nameOf(e) === 'AbortError') throw new ApiError(0, 'timeout', `no answer in ${timeoutMs} ms`);
        throw e;
      }
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', stop);
    }
  }

  async function call(method: string, path: string, body?: unknown, opts: RequestOptions = {}) {
    const headers: Record<string, string> = { accept: 'application/json' };
    const init: RequestInit = { method, headers, credentials: 'same-origin' };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return send(path, init, opts);
  }
  // The one place an answer's body is taken as the shape the route is known to answer (a boundary).
  const get = async <T>(path: string, opts?: RequestOptions) => (await call('GET', path, undefined, opts)).data as T;
  const post = async <T = unknown>(path: string, body?: unknown, opts?: RequestOptions) => (await call('POST', path, body === undefined ? {} : body, opts)).data as T;
  const del = async <T = unknown>(path: string, opts?: RequestOptions) => (await call('DELETE', path, undefined, opts)).data as T;
  const patch = async <T = unknown>(path: string, body?: unknown, opts?: RequestOptions) => (await call('PATCH', path, body === undefined ? {} : body, opts)).data as T;
  const w = (ws: string, rest = ''): string => `/w/${enc(ws)}${rest}`;
  const b = boardUrl;

  return {
    // Sign-in.  `config` is public: whether sign-in is on and the workspace a
    // client opens when it names none.
    config: () => get<AuthConfig>('/auth/config'),
    whoami: () => get<WhoAmI>('/auth/whoami'),
    logout: () => post('/auth/logout'),

    // ---- the boards ---------------------------------------------------------
    // The session acts as the person, so nothing here names an author: the
    // board fills it in from who is signed in.

    // {boards: [{name, url, creator, createdAt}]}; making one answers {board, created}.
    boards: (opts?: RequestOptions) => get<{ boards: Board[] }>('/b', opts),
    createBoard: (name: string) => post<{ board: Board; created: boolean }>('/b', { name }),
    // Who I am on a board: {actor, principal, handle, name, can}.
    boardMe: (board: string) => get<{ actor: string; principal: string; handle: string; name?: string; can?: string[] }>(b(board, '/me')),
    // {channels: [{path, messages?, threads?}], next}; making one answers {channel, created}.
    channels: (board: string, { prefix, after, limit }: { prefix?: string; after?: string; limit?: number } = {}) => get<{ channels: ChannelInfo[]; next?: string | null }>(b(board, `/channels${qs({ prefix, after, limit })}`)),
    createChannel: (board: string, path: string) => post<{ channel: ChannelInfo; created: boolean }>(b(board, '/channels'), { path }),
    // Everyone who has written here: {actors: [{id, kind, handle, name}]}.
    actors: (board: string) => get<{ actors: ActorInfo[] }>(b(board, '/actors')),
    // Threads, each {message (the root), replies (a count), last}: of a channel,
    // or the ones that mention someone (`mentions: 'me'`), hold some text or carry
    // a label. `before` takes a page's `older`.
    threads: (board: string, { channel, mentions, text, label, re, by, before, after, limit }: ThreadsQuery = {}) =>
      get<{ threads?: BoardThread[]; older?: string | null }>(b(board, `/threads${qs({ channel, mentions, text, label, re, by, before, after, limit })}`)),
    // One channel's newest messages across its threads, roots and replies, oldest first.
    messages: (board: string, { channel, after, limit }: { channel?: string; after?: string; limit?: number } = {}) => get<{ messages?: Message[] }>(b(board, `/messages${qs({ channel, after, limit })}`)),
    // The thread around any message: {message (the root), replies}.
    thread: (board: string, id: string, { after, limit }: { after?: string; limit?: number } = {}) => get<{ message?: Message; replies?: Message[] }>(b(board, `/messages/${enc(id)}${qs({ after, limit })}`)),
    // A new thread ({channel}) or a reply ({re}); `id` is the post's own key, so
    // sending it again never posts twice. Answers {message}.
    post: (board: string, { channel, re, text, attachments, labels, id }: PostInput, opts?: RequestOptions) => {
      const body: { re?: string; channel?: string; text: string; attachments?: readonly string[]; labels?: Labels; id?: string } = re ? { re, text } : { channel, text };
      if (attachments && attachments.length) body.attachments = attachments;
      if (labels && Object.keys(labels).length) body.labels = labels;
      if (id) body.id = id;
      return post<{ message: Message }>(b(board, '/messages'), body, opts);
    },
    edit: (board: string, id: string, text: string) => post<{ message?: Message }>(b(board, `/messages/${enc(id)}/edit`), { text }),
    remove: (board: string, id: string) => post<{ message?: Message }>(b(board, `/messages/${enc(id)}/delete`), {}),
    // `emoji` is a short name (`eyes`, `thumbs_up`); `remove` takes mine back.
    react: (board: string, id: string, emoji: string, { remove = false }: { remove?: boolean } = {}) => post<{ message?: Message }>(b(board, `/messages/${enc(id)}/reactions`), remove ? { emoji, remove: true } : { emoji }),
    label: (board: string, id: string, { set, unset }: { set?: Labels; unset?: readonly string[] } = {}) => {
      const body: { set?: Labels; unset?: readonly string[] } = {};
      if (set && Object.keys(set).length) body.set = set;
      if (unset && unset.length) body.unset = unset;
      return post<{ message?: Message }>(b(board, `/messages/${enc(id)}/labels`), body);
    },
    // The feed as one answer: {events, cursor}. `last` reads the newest events at
    // once; `after` + `wait` (seconds) holds for what comes next (the long poll
    // src/board-feed.ts falls back to).
    boardEvents: (board: string, { after, wait, last, label, channel }: { after?: string; wait?: number; last?: number; label?: string; channel?: string } = {}, signal?: AbortSignal) =>
      get<{ events?: BoardEvent[]; cursor?: string | number }>(b(board, `/events${qs({ after, wait, last, label, channel })}`), { signal, timeoutMs: (Number(wait) || 0) * 1000 + POLL_SLACK_MS }),
    // One file, as its bytes: the type and the name ride in headers (the one
    // request body here that is not JSON). Answers {attachment: {id, name, type, size}}.
    uploadFile: async (board: string, blob: Upload, { name, type }: { name?: string; type?: string } = {}) => {
      const init: RequestInit = {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': type || blob.type || 'application/octet-stream', 'x-board-filename': enc(name || blob.name || 'file') },
        body: blob,
      };
      return (await send(b(board, '/attachments'), init, { timeoutMs: UPLOAD_TIMEOUT_MS })).data as { attachment: Attachment };
    },
    // Where a file is read (through this app's own origin and its cookie).
    fileUrl: (board: string, id: string): string => b(board, `/attachments/${enc(id)}`),
    // Tasks: threads with a state, oldest first ({tasks: [{message, replies, last}], cursor}; `state` is
    // one state or `all`, and none lists the open ones; `after` takes the answer's `cursor`).
    tasks: (board: string, { channel, state, owner, after, limit }: { channel?: string; state?: string | null; owner?: string; after?: string | null; limit?: number } = {}) =>
      get<{ tasks?: { message: TaskRoot; replies: number; last: Message | null }[]; cursor?: string | null }>(b(board, `/tasks${qs({ channel, state, owner, after, limit })}`)),
    // A new task ({channel, text}), or a thread made one ({re}). Answers {task} (the root, with its `task`).
    createTask: (board: string, { channel, re, text, id }: { channel?: string; re?: string; text?: string; id?: string }) => post<{ task: TaskRoot }>(b(board, '/tasks'), re ? { re } : { channel, text, ...(id ? { id } : {}) }),
    // Taking one is a lease of `lease` seconds: {task, claim: {epoch, token, until}}. The token shows here and
    // nowhere again; every later call of the claim sends it back with its epoch (`claim`), or is refused
    // `claim_lost`. Each answers {task}.
    claimTask: (board: string, id: string, { lease }: { lease?: number } = {}) => post<{ task: TaskRoot; claim: Claim }>(b(board, `/tasks/${enc(id)}/claim`), lease ? { lease } : {}),
    renewTask: (board: string, id: string, claim: ClaimToken, { lease }: { lease?: number } = {}) => post<{ task: TaskRoot }>(b(board, `/tasks/${enc(id)}/renew`), { epoch: claim.epoch, token: claim.token, ...(lease ? { lease } : {}) }),
    releaseTask: (board: string, id: string, claim: ClaimToken) => post<{ task: TaskRoot }>(b(board, `/tasks/${enc(id)}/release`), { epoch: claim.epoch, token: claim.token }),
    completeTask: (board: string, id: string, claim: ClaimToken, result?: string) => post<{ task: TaskRoot }>(b(board, `/tasks/${enc(id)}/complete`), { epoch: claim.epoch, token: claim.token, ...(result ? { result } : {}) }),
    failTask: (board: string, id: string, claim: ClaimToken, reason?: string) => post<{ task: TaskRoot }>(b(board, `/tasks/${enc(id)}/fail`), { epoch: claim.epoch, token: claim.token, reason }),

    // Who may do what, per channel (the board's grants). Listing them takes managing the board.
    grants: (board: string) => get<{ grants: Grant[] }>(b(board, '/grants')),
    // What I may do in one channel: {channel, pattern, level, can: [...]} (`grants` too, for a manager).
    explain: (board: string, channel: string) => get<{ channel: string; pattern?: string; level?: string; can?: string[]; grants?: Grant[] }>(b(board, `/grants/explain${qs({ channel })}`)),
    // Several grants in one write, all or none: [{principals, can}]. A write that would shut its own maker
    // out is refused `grant_lockout` unless the first grant keeps them in.
    createGrants: (board: string, grants: GrantInput[]) => post(b(board, '/grants/batch'), { grants }),
    createGrant: (board: string, { principals, can }: GrantInput) => post(b(board, '/grants'), { principals, can }),
    updateGrant: (board: string, id: string, { add, remove, can }: { add?: Principal[]; remove?: Principal[]; can?: Can }) => post(b(board, `/grants/${enc(id)}/update`), { ...(add ? { add } : {}), ...(remove ? { remove } : {}), ...(can ? { can } : {}) }),
    removeGrant: (board: string, id: string) => post(b(board, `/grants/${enc(id)}/revoke`), {}),

    // ---- a workspace ----------------------------------------------------------

    state: (ws: string) => get<WorkspaceState>(w(ws)),
    events: (ws: string, since?: number, waitMs?: number, signal?: AbortSignal) => get<{ events?: WorkspaceEvent[] }>(w(ws, `/events?since=${Number(since) || 0}&wait=${Number(waitMs) || 0}`), { signal, timeoutMs: (Number(waitMs) || 0) + POLL_SLACK_MS }),
    // An agent's own log, for its owner only, `after` the last line already read.
    agentLog: (ws: string, agent: string, after = 0) => get<{ lines?: AgentLogLine[] }>(w(ws, `/agents/${enc(agent)}/log?after=${Number(after) || 0}`)),
    // Incoming hooks (gateway's src/hooks.js): an app that posts into one channel of the workspace's own
    // board through a secret address. The address is in the answer that makes the hook and nowhere after.
    // {hooks: [{id, name, channel, ...}]} are mine; making one answers {id, name, channel, url}.
    hooks: (ws: string) => get<{ hooks?: Hook[] }>(w(ws, '/hooks')),
    createHook: (ws: string, { channel, name }: { channel: string; name: string }) => post<Hook & { url: string }>(w(ws, '/hooks'), { channel, name }),
    revokeHook: (ws: string, id: string) => del(w(ws, `/hooks/${enc(id)}`)),
    // Alerts on this device with the app closed (src/app/push.ts): the key to subscribe with, and this device
    // added or taken away.
    pushKey: (ws: string) => get<{ key: string }>(w(ws, '/push')),
    pushAdd: (ws: string, subscription: PushSubscriptionJSON, app: string) => post(w(ws, '/push'), { subscription, app }),
    pushDrop: async (ws: string, endpoint: string) => (await call('DELETE', w(ws, '/push'), { endpoint })).data,
    // Signing MY agents in: the code the sign-in page showed, handed to the
    // gateway for the agent to read once. `ask` is the id of the board message
    // that asked. The code goes nowhere else: never into a board message.
    agentLogin: (ws: string, login: string, ask: string, secret: string) => post(w(ws, `/agents/${enc(login)}/login`), { ask, secret }),
    // The workspace's numbers over the last `days` days; `tz` is the reader's UTC offset in minutes.
    overview: (ws: string, { days = 7, tz = 0 }: { days?: number; tz?: number } = {}) => get<Passthrough>(w(ws, `/overview?days=${Number(days) || 7}&tz=${Number(tz) || 0}`)),
    // The workspace's feed, newest first; `before` pages back.
    // `types` (comma-separated) narrows it to those event types; none means everything.
    activity: (ws: string, before = 0, limit = 50, types = '') => get<{ events?: ActivityEvent[]; more?: boolean }>(w(ws, `/activity?limit=${Number(limit) || 50}${before ? `&before=${Number(before)}` : ''}${types ? `&types=${encodeURIComponent(types)}` : ''}`)),

    // Reviews (gateway's src/reviews.js): a pushed range of a repository the workspace reads, comments on
    // and decides on. The list is {reviews: [summary], more}; each summary carries `needs_me`, and
    // `needs: 'me'` keeps the ones waiting on me. One review is its summary with `revisions`, the latest
    // `patch` and every comment; a revision is {n, base, head, files, patch}.
    reviews: (ws: string, { state, needs, limit }: { state?: string; needs?: string; limit?: number } = {}) => get<{ reviews?: ReviewSummary[]; more?: boolean }>(w(ws, `/reviews${qs({ state, needs, limit })}`)),
    review: (ws: string, id: string) => get<ReviewDetail>(w(ws, `/reviews/${enc(id)}`)),
    reviewRevision: (ws: string, id: string, n: number) => get<ReviewRevision>(w(ws, `/reviews/${enc(id)}/revisions/${Number(n) || 0}`)),
    openReview: (ws: string, { repo, title, base, head, patch: diff, files, pr_url, reviewers }: OpenReview) =>
      post(w(ws, '/reviews'), { repo, title, base, head, patch: diff, files, ...(pr_url ? { pr_url } : {}), ...(reviewers && reviewers.length ? { reviewers } : {}) }),
    reviseReview: (ws: string, id: string, { head, patch: diff, files, base }: { head: string; patch: string; files: readonly unknown[]; base?: string }) => post(w(ws, `/reviews/${enc(id)}/revisions`), { head, patch: diff, files, ...(base ? { base } : {}) }),
    // A person's drafts, in one batch: [{revision, path, side: 'old' | 'new', line, body}]. Answers {comments}.
    commentReview: (ws: string, id: string, comments: readonly CommentDraft[]) => post<{ comments?: ReviewComment[] }>(w(ws, `/reviews/${enc(id)}/comments`), { comments }),
    resolveComment: (ws: string, id: string, cid: string | number, resolved = true) => patch(w(ws, `/reviews/${enc(id)}/comments/${enc(String(cid))}`), { resolved: !!resolved }),
    // open | changes_requested | approved | closed: a person's, never an agent's.
    setReviewState: (ws: string, id: string, state: string) => patch(w(ws, `/reviews/${enc(id)}`), { state }),
    // The chosen unresolved comments (their ids), as ONE message to the agent that opened the review.
    sendReviewToAgent: (ws: string, id: string, comments: readonly (string | number)[]) => post(w(ws, `/reviews/${enc(id)}/send-to-agent`), { comments }),

    // Connected services (gateway's /connect, forwarded by the worker with the
    // session): the rows, and ending one.  Starting one is a NAVIGATION to
    // `/connect/<name>/start` (src/connect.ts `startPath`), never a call from
    // here: the worker sends the browser to the service's consent page and it
    // comes back to `/settings?connected=<name>` or `?connect_error=<code>`.
    // The rows are read by src/connect.ts `rowsOf`, which keeps what it knows and drops the rest.
    connections: () => get<unknown>('/connect'),
    disconnect: (name: string) => del(`/connect/${enc(name)}`),

    // Running a workflow at a connected service from a board, as me (gateway's
    // src/workflows.ts; the `clanker-chat` connection, which no pod receives).
    // The list is {workspace, workspaces, workflows: [{slug, name, description,
    // category, input}]}; a run is announced on the board named for `ws`, in
    // the board channel `channel` (as a reply in the thread `threadId`, a board
    // message's id, when given) by gateway, as me, and answers {runId, url,
    // posted}.  `input` is an object of the workflow's fields.  A person who
    // has not connected is an ApiError with code `not_connected` (409), a
    // missing consent scope `scope_missing` (403).
    chatWorkflows: (ws: string, { workspace }: { workspace?: string } = {}) => get<{ workspace?: string; workspaces?: unknown; workflows?: ChatWorkflow[] }>(w(ws, `/connect/clanker-chat/workflows${qs({ workspace })}`)),
    runChatWorkflow: (ws: string, slug: string, { channel, threadId, input, name, workspace }: { channel: string; threadId?: string; input?: Record<string, unknown>; name?: string; workspace?: string }) =>
      post<{ runId?: string; url?: string; posted?: boolean }>(w(ws, `/connect/clanker-chat/workflows/${enc(slug)}/run`), {
        channel,
        ...(threadId ? { threadId } : {}),
        ...(input && Object.keys(input).length ? { input } : {}),
        ...(name ? { name } : {}),
        ...(workspace ? { workspace } : {}),
      }),
  };
}

/** The questions a read of threads may ask (all optional). */
interface ThreadsQuery {
  channel?: string;
  mentions?: string;
  text?: string;
  label?: string | readonly string[];
  re?: string;
  by?: string;
  before?: string;
  after?: string;
  limit?: number;
}

/** A post: a new thread in `channel`, or (`re`) a reply; `attachments` are the ids of uploaded files; `id` is its own key. */
interface PostInput {
  channel?: string;
  re?: string | null;
  text: string;
  attachments?: readonly string[];
  labels?: Labels;
  id?: string;
}

/** What a call of a claim sends back: the lease's epoch and its token. */
type ClaimToken = Pick<Claim, 'epoch' | 'token'>;

/** What a review is opened with. */
interface OpenReview {
  repo: string;
  title: string;
  base: string;
  head: string;
  patch: string;
  files: readonly unknown[];
  pr_url?: string;
  reviewers?: readonly string[];
}

/** A comment draft: where it sits and what it says. */
interface CommentDraft {
  revision: number;
  path: string;
  side: 'old' | 'new';
  line: number;
  body: string;
}

/** The api client: what `createApi` makes. */
export type Api = ReturnType<typeof createApi>;

export { createApi, ApiError, boardUrl };
