// A board and a gateway in memory, for the agent runner's failure cases (test/agent-runner.test.ts):
// what a real server cannot be made to do on demand -- lose a response, refuse a write twice, answer
// 401, die between two writes. It speaks the part of the board protocol the runner uses (messages,
// replies, labels, edits, the event feed, threads, posts by client id) and the few gateway routes the
// runner calls (heartbeat, card, changes, activity, the sign-in secret).
//
// A `client()` is what AgentRunner takes as `client`. `crash(client: { dead: boolean })` makes every later call of it fail
// like a process that is gone: the board keeps what was written, the runner learns nothing.
import { GatewayError } from "@clankerlabs/coordinator/client/http";
import type { Json } from "@clankerlabs/common/testing";

const principalOf = (login: string) => `gateway:user:${login}`;

/** What is posted: `re` for a reply, `channel` for a post, `who` the one who writes. */
interface Post {
  channel?: string;
  re?: unknown;
  text?: string;
  labels?: Record<string, string>;
  id?: string;
  who?: string;
  at?: number;
  handle?: string;
}

export class FakeBoard {
  owner: string;
  profile: string;
  me: string;
  home: string;
  messages: Json[];
  events: Json[];
  next: number;
  byClientId: Map<string, Json>;
  rules: Json[];
  calls: Json[];
  heartbeats: Json[];
  activities: Json[];
  secrets: Map<string, Json>;
  logins: Json[];
  heartbeatStatus: number;
  eventsStatus: number;
  statusRepos: Json;
  onPost: ((message: Json, board: FakeBoard) => unknown) | null;
  postDelayMs: (body: Json) => number;
  constructor({
    owner = "alice",
    profile = "pod",
    home = `agents/${owner}/${profile}`,
  }: { owner?: string; profile?: string; home?: string } = {}) {
    this.owner = owner;
    this.profile = profile;
    this.me = `${owner}.${profile}`;
    this.home = home;
    this.messages = [];
    this.events = [];
    this.next = 2;
    this.byClientId = new Map();
    this.rules = [];
    this.calls = [];
    this.heartbeats = [];
    this.activities = [];
    this.secrets = new Map();
    this.logins = [];
    this.heartbeatStatus = 200;
    this.eventsStatus = 200;
    this.statusRepos = {};
    /** Called with each message right after it is stored, before the post answers: a fast reader. */
    this.onPost = null;
    this.postDelayMs = () => 0;
  }

  // ---- who writes ----------------------------------------------------------------------------

  as(who: string) {
    if (who === "agent")
      return {
        actor: `${principalOf(this.owner)}+${this.profile}`,
        principal: principalOf(this.owner),
        profile: this.profile,
      };
    if (who === "owner")
      return {
        actor: principalOf(this.owner),
        principal: principalOf(this.owner),
        profile: null,
      };
    if (who === "sibling")
      return {
        actor: `${principalOf(this.owner)}+other`,
        principal: principalOf(this.owner),
        profile: "other",
      };
    return {
      actor: principalOf(who),
      principal: principalOf(who),
      profile: null,
    };
  }

  // ---- failures -------------------------------------------------------------------------------

  /** `match`: {method?, path: RegExp, when?(body)}. `times`: how often it fires (default once). `after`: apply the write, then fail. */
  failing(
    match: {
      method?: string;
      path: RegExp;
      when?: (body: Json) => unknown;
    },
    { status = 503, times = 1, after = false, network = false } = {},
  ) {
    const rule = { ...match, status, left: times, after, network, fired: 0 };
    this.rules.push(rule);
    return rule;
  }
  ruleFor(method: string, p: string, body?: Json) {
    return this.rules.find(
      (r) =>
        r.left > 0 &&
        (!r.method || r.method === method) &&
        r.path.test(p) &&
        (!r.when || r.when(body)),
    );
  }
  crash(client: { dead: boolean }) {
    client.dead = true;
  }

  // ---- messages ---------------------------------------------------------------------------------

  get(id: unknown) {
    return this.messages.find((m) => m.id === String(id)) ?? null;
  }
  post({
    channel,
    re,
    text = "",
    labels = {},
    id,
    who = "owner",
    at,
    handle,
  }: Post) {
    if (id && this.byClientId.has(id)) {
      const prior = this.byClientId.get(id);
      if (prior.by.actor !== this.as(who).actor)
        throw new GatewayError(409, { error: { code: "id_taken" } });
      return prior;
    }
    let root = null;
    let replyTo = null;
    if (re !== undefined) {
      const target = this.get(re);
      if (!target)
        throw new GatewayError(404, {
          error: { code: "message_not_found", message: `no message ${re}` },
        });
      root = target.re ?? target.id;
      replyTo = target.re ? target.id : null;
      channel = target.channel;
    }
    const by = this.as(who);
    const m = {
      id: String(this.next),
      channel,
      re: root,
      replyTo,
      text,
      labels: { ...labels },
      by,
      author: {
        kind: by.profile ? "agent" : "person",
        handle:
          handle ??
          (by.profile
            ? `${this.owner}/${by.profile}`
            : who === "owner"
              ? this.owner
              : who),
      },
      createdAt: new Date(at ?? Date.now()).toISOString(),
      editedAt: null,
      deleted: false,
      attachments: [],
      version: this.next,
    };
    this.next += 2;
    this.messages.push(m);
    this.events.push({
      cursor: m.id,
      type: "message.posted",
      createdAt: m.createdAt,
      message: structuredClone(m),
    });
    if (id) this.byClientId.set(id, m);
    this.onPost?.(m, this);
    return m;
  }
  /** What the owner types: a post in a channel, or a reply to a message. */
  say(
    text: string,
    { channel = this.home, re, labels, who = "owner", at }: Post = {},
  ) {
    return this.post({
      channel: re === undefined ? channel : undefined,
      re,
      text,
      labels,
      who,
      at,
    });
  }
  /** `n` messages the agent answered with a run it never ended: what a runner that died leaves behind. */
  leaveRunning(n: number) {
    const asked = [];
    for (let i = 0; i < n; i++) {
      const m = this.say(`left ${i}`, { labels: { done: "yes" } });
      this.post({
        re: m.id,
        text: "working",
        labels: { run: "running", "run.of": m.id },
        who: "agent",
      });
      asked.push(m);
    }
    return asked;
  }
  thread(id: unknown) {
    const root = this.get(id);
    const top = root.re ?? root.id;
    return [this.get(top), ...this.messages.filter((m) => m.re === top)];
  }
  /** The agent's own replies under a message, optionally of one label. */
  runs(under: unknown) {
    return this.thread(under).filter(
      (m) => m.labels.run !== undefined && m.by.profile === this.profile,
    );
  }
  asks(under: unknown, kind = "permission") {
    return this.thread(under).filter((m) => m.labels.ask === kind);
  }
  byAgent() {
    return this.messages.filter((m) => m.by.profile === this.profile);
  }

  // ---- the board's routes -----------------------------------------------------------------------

  async route(method: string, p: string, body?: Json) {
    const url = new URL(p, "http://board.test");
    const path = url.pathname;
    const q = url.searchParams;
    if (method === "GET" && path === "/me")
      return {
        actor: this.as("agent").actor,
        principal: principalOf(this.owner),
        kind: "agent",
        handle: `${this.owner}/${this.profile}`,
        profile: this.profile,
      };
    if (method === "GET" && path === "/events") {
      if (this.eventsStatus !== 200)
        throw new GatewayError(this.eventsStatus, {
          error: { code: "refused", message: `events ${this.eventsStatus}` },
        });
      if (q.get("last"))
        return { events: [], cursor: this.events.at(-1)?.cursor ?? "0" };
      const after = Number(q.get("after") ?? 0);
      const wait = Math.min(Number(q.get("wait") ?? 0) * 1000, 40);
      const until = Date.now() + wait;
      for (;;) {
        const events = this.events.filter((e) => Number(e.cursor) > after);
        if (events.length || Date.now() >= until)
          return {
            events: structuredClone(events),
            cursor: events.at(-1)?.cursor ?? String(after),
          };
        await new Promise((r) => setTimeout(r, 5));
      }
    }
    if (method === "POST" && path === "/messages") {
      const delay = this.postDelayMs(body);
      const m = this.post({
        channel: body.channel,
        re: body.re,
        text: body.text,
        labels: body.labels,
        id: body.id,
        who: "agent",
      });
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return { message: structuredClone(m) };
    }
    let hit;
    if ((hit = /^\/messages\/([^/]+)\/edit$/.exec(path)) && method === "POST") {
      const m = this.get(decodeURIComponent(hit[1]!));
      if (!m)
        throw new GatewayError(404, { error: { code: "message_not_found" } });
      m.text = body.text;
      m.editedAt = new Date().toISOString();
      return { ok: true };
    }
    if (
      (hit = /^\/messages\/([^/]+)\/labels$/.exec(path)) &&
      method === "POST"
    ) {
      const m = this.get(decodeURIComponent(hit[1]!));
      if (!m)
        throw new GatewayError(404, { error: { code: "message_not_found" } });
      Object.assign(m.labels, body.set ?? {});
      for (const k of body.unset ?? []) delete m.labels[k];
      return { ok: true };
    }
    if ((hit = /^\/messages\/([^/]+)$/.exec(path)) && method === "GET") {
      const m = this.get(decodeURIComponent(hit[1]!));
      if (!m)
        throw new GatewayError(404, { error: { code: "message_not_found" } });
      const [root, ...replies] = this.thread(m.id);
      return structuredClone({
        message: root,
        replies,
        cursor: this.events.at(-1)?.cursor ?? "0",
        schedules: [],
      });
    }
    if ((hit = /^\/posts\/(.+)$/.exec(path)) && method === "GET") {
      const m = this.byClientId.get(decodeURIComponent(hit[1]!));
      if (!m || m.by.actor !== this.as("agent").actor)
        throw new GatewayError(404, { error: { code: "post_not_found" } });
      return { message: structuredClone(m) };
    }
    if (method === "GET" && path === "/threads") {
      const label = q.get("label") ?? "";
      const [key = "", want] = label.split("=");
      const by = q.get("by");
      const hasLabel = (m: Json) =>
        m.labels[key] !== undefined &&
        (want === undefined || m.labels[key] === want);
      const roots = new Map();
      for (const m of this.messages)
        if (hasLabel(m) && (!by || m.by.actor === by))
          roots.set(m.re ?? m.id, true);
      // Newest last, `limit` of them, and `older` (the id to pass as `before`) while more remain, as the board pages.
      const limit = Number(q.get("limit") ?? 50);
      const before = q.get("before");
      const ids = [...roots.keys()].filter(
        (id) => before === null || Number(id) < Number(before),
      );
      const shown = ids.slice(-limit);
      const older = ids.length > shown.length ? shown[0] : null;
      return structuredClone({
        threads: shown.map((id) => ({
          message: this.get(id),
          replies: this.messages.filter((x) => x.re === id).length,
          last: null,
        })),
        cursor: "0",
        older,
      });
    }
    throw new GatewayError(404, {
      error: { code: "not_found", message: `${method} ${p}` },
    });
  }

  async gateway(method: string, p: string, body?: Json) {
    let hit;
    if ((hit = /^\/agents\/([^/]+)\/heartbeat$/.exec(p)) && method === "POST") {
      this.heartbeats.push(structuredClone(body));
      return this.heartbeatStatus === 200
        ? { ok: true, status: 200, data: { ok: true } }
        : {
            ok: false,
            status: this.heartbeatStatus,
            data: { error: "refused" },
          };
    }
    if (/^\/agents\/[^/]+\/activity$/.test(p) && method === "POST") {
      this.activities.push(structuredClone(body));
      return { ok: true, status: 200, data: { ok: true } };
    }
    if (
      (hit = /^\/agents\/([^/]+)\/login\/([^/?]+)/.exec(p)) &&
      method === "GET"
    ) {
      this.logins.push(decodeURIComponent(hit[2]!));
      const s = this.secrets.get(decodeURIComponent(hit[2]!));
      return s
        ? { ok: true, status: 200, data: { secret: s } }
        : { ok: false, status: 404, data: { error: "not found" } };
    }
    return { ok: true, status: 200, data: {} };
  }

  // ---- the client a runner takes ----------------------------------------------------------------

  client() {
    const gone = () =>
      Promise.reject(
        Object.assign(new Error("fetch failed: connection reset"), {
          cause: { code: "ECONNRESET" },
        }),
      );
    const c = {
      dead: false,
      options: { token: "test-token", root: ".", workspace: "default" },
      agentId: async () => (c.dead ? gone() : this.me),
      boardName: () => "test",
      board: async (method: string, p: string, body?: Json) => {
        if (c.dead) return gone();
        this.calls.push({ method, path: p, body });
        const rule = this.ruleFor(method, p, body);
        if (rule) {
          rule.left -= 1;
          rule.fired += 1;
          if (rule.network)
            throw Object.assign(new Error("fetch failed"), {
              cause: { code: "ECONNRESET" },
            });
          if (!rule.after)
            throw new GatewayError(rule.status, {
              error: { code: "refused", message: `injected ${rule.status}` },
            });
          await this.route(method, p, body).catch(() => {});
          throw new GatewayError(rule.status, {
            error: { code: "lost", message: "the answer was lost" },
          });
        }
        const out = await this.route(method, p, body);
        if (c.dead) return gone();
        return out;
      },
      boardBytes: async () => ({
        ok: false,
        status: 404,
        type: "",
        bytes: Buffer.alloc(0),
      }),
      uploadFile: async () => {
        throw new GatewayError(404, { error: { code: "not_found" } });
      },
      api: async (method: string, p: string, body?: Json) => {
        if (c.dead) return gone();
        return this.gateway(method, p, body);
      },
      repoStatus: async () => this.statusRepos,
    };
    return c;
  }
}
