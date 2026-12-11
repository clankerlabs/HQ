// src/api.js -- the app's whole conversation with gateway, the host's
// coordination server (apps/gateway/ in this repository).
//
// Two families of routes, both on the app's own origin:
//   /b, /b/<board>/...   the BOARDS: channels, threads, messages, reactions,
//                        labels, attachments (an open message-board protocol
//                        the gateway serves; its live feed is src/board-feed.js)
//   /w/<workspace>/...   what a board has no notion of: agents (card, log),
//                        repositories, the overview numbers, the activity
//                        feed, reviews, connected services
//
// Plain JavaScript: no React, no DOM, an injected `fetch`, so `node --test`
// drives it (api.test.js).  Every path is the app's own origin, whose Pages
// worker holds the token in an HttpOnly cookie and adds the bearer itself
// (apps/client/pages/_worker.js): this file never sees a credential.

import { friendly, report } from './errors.js';

// `message` is what a person reads (src/errors.js: one sentence of what happened
// and what to do); the technical text of the answer is `detail`, kept for the
// console and never shown.
class ApiError extends Error {
  constructor(status, code, detail) {
    super(friendly({ status, code }));
    this.name = 'ApiError';
    this.status = status;
    this.code = code || null;
    this.detail = detail || `HTTP ${status}`;
    report('api', this, this.detail);
  }
}

const enc = encodeURIComponent;

// How long a request may go unanswered. A long poll waits this much longer than it asks the board to.
const DEFAULT_TIMEOUT_MS = 30000;
const POLL_SLACK_MS = 20000;
const UPLOAD_TIMEOUT_MS = 120000;

/** `?a=1&b=2` from an object: empty values left out, an array repeated (`label=a&label=b`). */
function qs(o) {
  const parts = [];
  for (const [k, v] of Object.entries(o || {})) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    for (const one of Array.isArray(v) ? v : [v]) parts.push(`${k}=${enc(one === true ? '1' : one)}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/** Where a board's own routes are: `/b/<board><rest>`. The one place that spells it. */
const boardUrl = (board, rest = '') => `/b/${enc(board)}${rest}`;

function createApi({ fetch: f } = {}) {
  const doFetch = f || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!doFetch) throw new Error('no fetch');

  // An answer as {status, data}, or an ApiError for a refusal.
  async function read(res, okStatuses) {
    let data = null;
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
    const env = data && typeof data.error === 'object' && data.error ? data.error : null;
    const code = env ? env.code : data && data.code;
    const detail = env
      ? env.message
      : data && (data.detail || (typeof data.error === 'string' ? data.error : null));
    throw new ApiError(res.status, code, detail || `the server answered HTTP ${res.status}`);
  }

  // One request, with a ceiling: a request nobody answers must end (a hung connection left a
  // send "pending" for good). The ceiling covers the body too. A caller's own abort stays an
  // AbortError; running out of time is an ApiError the person reads as offline (code `timeout`).
  async function send(path, init, { signal, okStatuses, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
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
      let res;
      try {
        res = await doFetch(path, init);
      } catch (e) {
        if (timedOut) throw new ApiError(0, 'timeout', `no answer in ${timeoutMs} ms`);
        // Never answered (no network, a closed connection): the person is offline.
        if (e && e.name === 'AbortError') throw e;
        throw new ApiError(0, 'offline', e && e.message);
      }
      try {
        return await read(res, okStatuses);
      } catch (e) {
        if (timedOut && e && e.name === 'AbortError') throw new ApiError(0, 'timeout', `no answer in ${timeoutMs} ms`);
        throw e;
      }
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', stop);
    }
  }

  async function call(method, path, body, opts = {}) {
    const headers = { accept: 'application/json' };
    const init = { method, headers, credentials: 'same-origin' };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return send(path, init, opts);
  }
  const get = async (path, opts) => (await call('GET', path, undefined, opts)).data;
  const post = async (path, body, opts) => (await call('POST', path, body === undefined ? {} : body, opts)).data;
  const del = async (path, opts) => (await call('DELETE', path, undefined, opts)).data;
  const patch = async (path, body, opts) => (await call('PATCH', path, body === undefined ? {} : body, opts)).data;
  const w = (ws, rest = '') => `/w/${enc(ws)}${rest}`;
  const b = boardUrl;

  return {
    // Sign-in.  `config` is public: whether sign-in is on and the workspace a
    // client opens when it names none.
    config: () => get('/auth/config'),
    whoami: () => get('/auth/whoami'),
    logout: () => post('/auth/logout'),

    // ---- the boards ---------------------------------------------------------
    // The session acts as the person, so nothing here names an author: the
    // board fills it in from who is signed in.

    // {boards: [{name, url, creator, createdAt}]}; making one answers {board, created}.
    boards: (opts) => get('/b', opts),
    createBoard: (name) => post('/b', { name }),
    // Who I am on a board: {actor, principal, handle, name, can}.
    boardMe: (board) => get(b(board, '/me')),
    // {channels: [{path, messages?, threads?}], next}; making one answers {channel, created}.
    channels: (board, { prefix, after, limit } = {}) => get(b(board, `/channels${qs({ prefix, after, limit })}`)),
    createChannel: (board, path) => post(b(board, '/channels'), { path }),
    // Everyone who has written here: {actors: [{id, kind, handle, name}]}.
    actors: (board) => get(b(board, '/actors')),
    // Threads, each {message (the root), replies (a count), last}: of a channel,
    // or the ones that mention someone (`mentions: 'me'`), hold some text or carry
    // a label. `before` takes a page's `older`.
    threads: (board, { channel, mentions, text, label, re, by, before, after, limit } = {}) =>
      get(b(board, `/threads${qs({ channel, mentions, text, label, re, by, before, after, limit })}`)),
    // One channel's newest messages across its threads, roots and replies, oldest first.
    messages: (board, { channel, after, limit } = {}) => get(b(board, `/messages${qs({ channel, after, limit })}`)),
    // The thread around any message: {message (the root), replies}.
    thread: (board, id, { after, limit } = {}) => get(b(board, `/messages/${enc(id)}${qs({ after, limit })}`)),
    // A new thread ({channel}) or a reply ({re}); `id` is the post's own key, so
    // sending it again never posts twice. Answers {message}.
    post: (board, { channel, re, text, attachments, labels, id }, opts) => {
      const body = re ? { re, text } : { channel, text };
      if (attachments && attachments.length) body.attachments = attachments;
      if (labels && Object.keys(labels).length) body.labels = labels;
      if (id) body.id = id;
      return post(b(board, '/messages'), body, opts);
    },
    edit: (board, id, text) => post(b(board, `/messages/${enc(id)}/edit`), { text }),
    remove: (board, id) => post(b(board, `/messages/${enc(id)}/delete`), {}),
    // `emoji` is a short name (`eyes`, `thumbs_up`); `remove` takes mine back.
    react: (board, id, emoji, { remove = false } = {}) => post(b(board, `/messages/${enc(id)}/reactions`), remove ? { emoji, remove: true } : { emoji }),
    label: (board, id, { set, unset } = {}) => {
      const body = {};
      if (set && Object.keys(set).length) body.set = set;
      if (unset && unset.length) body.unset = unset;
      return post(b(board, `/messages/${enc(id)}/labels`), body);
    },
    // The feed as one answer: {events, cursor}. `last` reads the newest events at
    // once; `after` + `wait` (seconds) holds for what comes next (the long poll
    // src/board-feed.js falls back to).
    boardEvents: (board, { after, wait, last, label, channel } = {}, signal) => get(b(board, `/events${qs({ after, wait, last, label, channel })}`), { signal, timeoutMs: (Number(wait) || 0) * 1000 + POLL_SLACK_MS }),
    // One file, as its bytes: the type and the name ride in headers (the one
    // request body here that is not JSON). Answers {attachment: {id, name, type, size}}.
    uploadFile: async (board, blob, { name, type } = {}) => {
      const init = {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': type || blob.type || 'application/octet-stream', 'x-board-filename': enc(name || blob.name || 'file') },
        body: blob,
      };
      return (await send(b(board, '/attachments'), init, { timeoutMs: UPLOAD_TIMEOUT_MS })).data;
    },
    // Where a file is read (through this app's own origin and its cookie).
    fileUrl: (board, id) => b(board, `/attachments/${enc(id)}`),
    // Tasks: threads with a state, oldest first ({tasks: [{message, replies, last}], cursor}; `state` is
    // one state or `all`, and none lists the open ones; `after` takes the answer's `cursor`).
    tasks: (board, { channel, state, owner, after, limit } = {}) => get(b(board, `/tasks${qs({ channel, state, owner, after, limit })}`)),
    // A new task ({channel, text}), or a thread made one ({re}). Answers {task} (the root, with its `task`).
    createTask: (board, { channel, re, text, id }) => post(b(board, '/tasks'), re ? { re } : { channel, text, ...(id ? { id } : {}) }),
    // Taking one is a lease of `lease` seconds: {task, claim: {epoch, token, until}}. The token shows here and
    // nowhere again; every later call of the claim sends it back with its epoch (`claim`), or is refused
    // `claim_lost`. Each answers {task}.
    claimTask: (board, id, { lease } = {}) => post(b(board, `/tasks/${enc(id)}/claim`), lease ? { lease } : {}),
    renewTask: (board, id, claim, { lease } = {}) => post(b(board, `/tasks/${enc(id)}/renew`), { epoch: claim.epoch, token: claim.token, ...(lease ? { lease } : {}) }),
    releaseTask: (board, id, claim) => post(b(board, `/tasks/${enc(id)}/release`), { epoch: claim.epoch, token: claim.token }),
    completeTask: (board, id, claim, result) => post(b(board, `/tasks/${enc(id)}/complete`), { epoch: claim.epoch, token: claim.token, ...(result ? { result } : {}) }),
    failTask: (board, id, claim, reason) => post(b(board, `/tasks/${enc(id)}/fail`), { epoch: claim.epoch, token: claim.token, reason }),

    // Who may do what, per channel (the board's grants). Listing them takes managing the board.
    grants: (board) => get(b(board, '/grants')),
    // What I may do in one channel: {channel, pattern, level, can: [...]} (`grants` too, for a manager).
    explain: (board, channel) => get(b(board, `/grants/explain${qs({ channel })}`)),
    // Several grants in one write, all or none: [{principals, can}]. A write that would shut its own maker
    // out is refused `grant_lockout` unless the first grant keeps them in.
    createGrants: (board, grants) => post(b(board, '/grants/batch'), { grants }),
    createGrant: (board, { principals, can }) => post(b(board, '/grants'), { principals, can }),
    updateGrant: (board, id, { add, remove, can }) => post(b(board, `/grants/${enc(id)}/update`), { ...(add ? { add } : {}), ...(remove ? { remove } : {}), ...(can ? { can } : {}) }),
    removeGrant: (board, id) => post(b(board, `/grants/${enc(id)}/revoke`), {}),

    // ---- a workspace ----------------------------------------------------------

    state: (ws) => get(w(ws)),
    events: (ws, since, waitMs, signal) => get(w(ws, `/events?since=${Number(since) || 0}&wait=${Number(waitMs) || 0}`), { signal, timeoutMs: (Number(waitMs) || 0) + POLL_SLACK_MS }),
    // An agent's own log, for its owner only, `after` the last line already read.
    agentLog: (ws, agent, after = 0) => get(w(ws, `/agents/${enc(agent)}/log?after=${Number(after) || 0}`)),
    // Incoming hooks (gateway's src/hooks.js): an app that posts into one channel of the workspace's own
    // board through a secret address. The address is in the answer that makes the hook and nowhere after.
    // {hooks: [{id, name, channel, ...}]} are mine; making one answers {id, name, channel, url}.
    hooks: (ws) => get(w(ws, '/hooks')),
    createHook: (ws, { channel, name }) => post(w(ws, '/hooks'), { channel, name }),
    revokeHook: (ws, id) => del(w(ws, `/hooks/${enc(id)}`)),
    // Signing MY agents in: the code the sign-in page showed, handed to the
    // gateway for the agent to read once. `ask` is the id of the board message
    // that asked. The code goes nowhere else: never into a board message.
    agentLogin: (ws, login, ask, secret) => post(w(ws, `/agents/${enc(login)}/login`), { ask, secret }),
    // The workspace's numbers over the last `days` days; `tz` is the reader's UTC offset in minutes.
    overview: (ws, { days = 7, tz = 0 } = {}) => get(w(ws, `/overview?days=${Number(days) || 7}&tz=${Number(tz) || 0}`)),
    // The workspace's feed, newest first; `before` pages back.
    // `types` (comma-separated) narrows it to those event types; none means everything.
    activity: (ws, before = 0, limit = 50, types = '') => get(w(ws, `/activity?limit=${Number(limit) || 50}${before ? `&before=${Number(before)}` : ''}${types ? `&types=${encodeURIComponent(types)}` : ''}`)),

    // Reviews (gateway's src/reviews.js): a pushed range of a repository the workspace reads, comments on
    // and decides on. The list is {reviews: [summary], more}; each summary carries `needs_me`, and
    // `needs: 'me'` keeps the ones waiting on me. One review is its summary with `revisions`, the latest
    // `patch` and every comment; a revision is {n, base, head, files, patch}.
    reviews: (ws, { state, needs, limit } = {}) => get(w(ws, `/reviews${qs({ state, needs, limit })}`)),
    review: (ws, id) => get(w(ws, `/reviews/${enc(id)}`)),
    reviewRevision: (ws, id, n) => get(w(ws, `/reviews/${enc(id)}/revisions/${Number(n) || 0}`)),
    openReview: (ws, { repo, title, base, head, patch: diff, files, pr_url, reviewers } = {}) =>
      post(w(ws, '/reviews'), { repo, title, base, head, patch: diff, files, ...(pr_url ? { pr_url } : {}), ...(reviewers && reviewers.length ? { reviewers } : {}) }),
    reviseReview: (ws, id, { head, patch: diff, files, base } = {}) => post(w(ws, `/reviews/${enc(id)}/revisions`), { head, patch: diff, files, ...(base ? { base } : {}) }),
    // A person's drafts, in one batch: [{revision, path, side: 'old' | 'new', line, body}]. Answers {comments}.
    commentReview: (ws, id, comments) => post(w(ws, `/reviews/${enc(id)}/comments`), { comments }),
    resolveComment: (ws, id, cid, resolved = true) => patch(w(ws, `/reviews/${enc(id)}/comments/${enc(cid)}`), { resolved: !!resolved }),
    // open | changes_requested | approved | closed: a person's, never an agent's.
    setReviewState: (ws, id, state) => patch(w(ws, `/reviews/${enc(id)}`), { state }),
    // The chosen unresolved comments (their ids), as ONE message to the agent that opened the review.
    sendReviewToAgent: (ws, id, comments) => post(w(ws, `/reviews/${enc(id)}/send-to-agent`), { comments }),

    // Connected services (gateway's /connect, forwarded by the worker with the
    // session): the rows, and ending one.  Starting one is a NAVIGATION to
    // `/connect/<name>/start` (src/connect.js `startPath`), never a call from
    // here: the worker sends the browser to the service's consent page and it
    // comes back to `/settings?connected=<name>` or `?connect_error=<code>`.
    connections: () => get('/connect'),
    disconnect: (name) => del(`/connect/${enc(name)}`),

    // Running a workflow at a connected service from a board, as me (gateway's
    // src/workflows.js; the `clanker-chat` connection, which no pod receives).
    // The list is {workspace, workspaces, workflows: [{slug, name, description,
    // category, input}]}; a run is announced on the board named for `ws`, in
    // the board channel `channel` (as a reply in the thread `threadId`, a board
    // message's id, when given) by gateway, as me, and answers {runId, url,
    // posted}.  `input` is an object of the workflow's fields.  A person who
    // has not connected is an ApiError with code `not_connected` (409), a
    // missing consent scope `scope_missing` (403).
    chatWorkflows: (ws, { workspace } = {}) => get(w(ws, `/connect/clanker-chat/workflows${qs({ workspace })}`)),
    runChatWorkflow: (ws, slug, { channel, threadId, input, name, workspace }) =>
      post(w(ws, `/connect/clanker-chat/workflows/${enc(slug)}/run`), {
        channel,
        ...(threadId ? { threadId } : {}),
        ...(input && Object.keys(input).length ? { input } : {}),
        ...(name ? { name } : {}),
        ...(workspace ? { workspace } : {}),
      }),
  };
}

export { createApi, ApiError, boardUrl,  };
