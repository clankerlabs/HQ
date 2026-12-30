// The board backend inside workerd: one Durable Object per board name, holding the board in its
// own SQLite, and one registry object that holds the list of boards.
//
// This file is the wire-up and nothing else. Everything a board does is `backend.js`, over a small
// storage seam; here the seam is `ctx.storage.sql` (synchronous), `transactionSync` (every write of
// one request lands whole or not at all) and the object's alarm (leases and scheduled sends).
//
// Who reaches it: the gateway Worker through its object bindings, and nothing else. A Durable
// Object has no network address, so there is no socket to guard and no second credential: the
// Worker resolves the caller from the gateway token and states it in one header, and what it
// states is the verified caller. A client's own copy of that header is dropped before it gets here.
import { board } from "@vercel/board";
import { board as boardMachine } from "../../lib/board.machine.mjs";
import { step } from "../../lib/machine-kit.mjs";
import { createBoardBackend } from "./backend.js";
import { creatorAdmitted } from "./admission.js";
import { authCall } from "../auth.js";
import { MANAGER_LOGIN, parseManagers } from "../util.js";
import { labelledNews, newsPath, postedNews } from "../push-news.js";

/** The header the Worker states the verified caller in: `{ login }` as base64url JSON. */
export const CALLER_HEADER = "x-gateway-caller";
/** The header that names the board a call to a board object is for. */
export const BOARD_HEADER = "x-gateway-board";
/**
 * The header the Worker states the token a SCHEDULE is made with in (`{ id, exp }` as base64url JSON), on the one request that
 * makes one: the object keeps it beside the schedule, so a send can ask whether that token still stands. Dropped from every client.
 */
export const TOKEN_HEADER = "x-gateway-token-ref";
/** The header the Worker states the gateway's public origin in: what a board's own URL is made of. */
export const ORIGIN_HEADER = "x-gateway-origin";
/** Set by the Worker only when the origin it states is the one the operator configured, never one read from a request. */
export const ORIGIN_PINNED_HEADER = "x-gateway-origin-pinned";
/** What a person may do on a new board. Its creator gets everything; everyone else, this. */
export const MEMBER_CAN = Object.freeze(["read", "post", "react", "label"]);
/** A board's name: lower-case letters, digits and dashes, 1 to 63 characters, starting with a letter or a digit. */
export const BOARD_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Names that would collide with something else: the backend's own default file, and this server's routes. */
const RESERVED_BOARD_NAMES = new Set(["local", "x", "new", "registry"]);

const envelope = (status, code, message) => Response.json({ error: { code, message } }, { status });
/**
 * Who a caller is on a board. A person of this gateway is `gateway:user:<login>`. A person of a PEER is
 * `gateway:peer:<peer>:<login>`, an id of its own: a peer can never be a login of this gateway whatever it claims, and
 * a grant that names a login here does not reach the peer's person of the same name.
 */
const principalId = (login, peer) => (peer ? `gateway:peer:${peer}:${String(login).toLowerCase()}` : `gateway:user:${String(login).toLowerCase()}`);

function fromBase64url(text) {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** The caller the Worker stated, or null: `{ login }` or `{ login, peer }` as base64url JSON. */
export function readCaller(headers) {
  const raw = headers.get(CALLER_HEADER);
  if (!raw) return null;
  try {
    const value = JSON.parse(fromBase64url(raw));
    if (typeof value?.login !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(value.login)) return null;
    if (value.peer !== undefined && (typeof value.peer !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(value.peer))) return null;
    return { login: value.login.toLowerCase(), ...(value.peer ? { peer: value.peer } : {}) };
  } catch {
    return null;
  }
}

/** The storage seam over a Durable Object's SQLite. */
function doSeam(ctx) {
  const sql = ctx.storage.sql;
  const bind = (value) => {
    if (value === undefined) return null;
    if (value instanceof Uint8Array) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    return value;
  };
  return {
    exec: (text, ...params) => sql.exec(text, ...params.map(bind)).toArray(),
    // `transactionSync` rolls back when the function throws, and may not be nested with an alarm call.
    transaction: (work) => ctx.storage.transactionSync(work),
    alarm: {
      // Called outside a transaction: the backend sets the alarm after a write has landed.
      set(at) {
        const done = at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at);
        done.catch((error) => console.warn("[board] could not set the alarm:", error?.message ?? error));
      },
    },
  };
}

/** The starting grant of everyone, exactly as the protocol writes it: what `g1` is until somebody edits it. */
const STARTING_G1 = Object.freeze({ principals: [{ kind: "all-users" }], can: { "*": "all" } });
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Whether a stored `can` lets its principals manage everything (`*`). */
const managesAll = (can) => can?.["*"] === "all" || (Array.isArray(can?.["*"]) && can["*"].includes("manage"));

/** The grants of `managers`: each one `manage` everywhere, written once (a grant that names them already is left as it is). */
async function grantManagers(server, backend, managers) {
  const grants = await backend.trust.grants();
  const missing = managers.filter((login) => !grants.some((g) => managesAll(g.can) && g.principals.some((p) => p.kind === "user" && p.userId === login)));
  if (missing.length) await server.createGrants(missing.map((login) => ({ principals: [{ kind: "user", userId: login }], can: { "*": ["manage"] } })));
}

/**
 * The grants of a board that is being made, each in place or put there, none twice: its creator with
 * everything (first, so narrowing everyone else never leaves the board with nobody to manage it),
 * then the protocol's starting grant for everyone narrowed to the member set. Safe to run again.
 *
 * The default board has no creator (`creator` is null) and is made with `managers`, the logins the operator names
 * (`GATEWAY_DEFAULT_MANAGERS`): they manage it, and the starting grant is narrowed in the same way. With no managers
 * nobody manages the board and its grants stay as they are made: the operator names managers to change that.
 */
async function finishBoard(server, backend, creator, managers = null) {
  if (creator === null && managers === null) return;
  const grants = await backend.trust.grants();
  if (creator !== null) {
    const owns = grants.some((g) => g.principals.some((p) => p.kind === "user" && p.userId === creator));
    if (!owns) await server.createGrants([{ principals: [{ kind: "user", userId: creator }], can: { "*": "all" } }]);
  }
  if (managers?.length) await grantManagers(server, backend, managers);
  const start = grants.find((g) => g.id === "g1");
  if (start && JSON.stringify(start.can) !== JSON.stringify({ "*": [...MEMBER_CAN] })) await server.updateGrant("g1", { can: { "*": [...MEMBER_CAN] } });
}

/** The public origin the Worker stated, else the address the call came to. */
const originOf = (request) => request.headers.get(ORIGIN_HEADER) ?? new URL(request.url).origin;

const verify = async (request) => {
  const who = readCaller(request.headers);
  return who ? { id: principalId(who.login, who.peer), kind: "person", handle: who.peer ? `${who.login}@${who.peer}` : who.login } : null;
};

/** One board: its log and tables in the object's SQLite, its timers on the object's alarm. */
const PERSON = /^gateway:user:([A-Za-z0-9][A-Za-z0-9-]{0,38})$/;

/**
 * Whose agent a new message is for, when its own person (or another agent or hook of theirs) wrote it: the login, or null.
 * The rule a pod's runner starts a turn by (packages/coordinator/src/agent.mjs, `addressedTo`), without the agent's
 * name: a pod may hold several. A board frontend signed in as the person (`web-<host>`) sets no agent off, so it wakes none.
 */
function agentAskedBy({ channel, text, by }) {
  const login = PERSON.exec(String(by?.principal ?? ""))?.[1].toLowerCase();
  if (!login || (typeof by.profile === "string" && by.profile.startsWith("web-"))) return null;
  const said = String(text ?? "").toLowerCase();
  const named = String(channel).toLowerCase().startsWith(`agents/${login}/`) || said.includes(`@${login}/`) || said.includes(`@[gateway:user:${login}+`);
  return named ? login : null;
}

export class BoardObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // A scheduled send asks the object whether its creator is still admitted (src/board/admission.js): the same
    // admission the Worker applies to a live request, which the alarm never passes.
    this.backend = createBoardBackend(doSeam(ctx), { admit: (principal, token) => this.admit(principal, token), posted: (message) => {
        this.asked(message);
        this.tell(postedNews(message));
      }, labelled: (message, set) => this.tell(labelledNews(message, set, Date.now())) });
    this.server = null;
    this.origin = null;
    this.name = null;
    this.setup = null;
    // A fresh object (after an eviction, or a restart of workerd) serves again the board it was, and
    // arms its timers and matches what landed meanwhile before it answers anything.
    ctx.blockConcurrencyWhile(async () => {
      const kept = this.meta("serving");
      if (kept) {
        this.serve(JSON.parse(kept));
        this.backend.rearm();
        void this.backend.resume();
      }
    });
  }

  meta(key) {
    return this.ctx.storage.sql.exec("select value from board_meta where key = ?", key).toArray()[0]?.value;
  }
  setMeta(key, value) {
    this.ctx.storage.sql.exec("insert into board_meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", key, value);
  }

  serve({ name, origin }) {
    if (this.server) this.backend.release();
    this.origin = origin;
    this.name = name;
    this.server = board({ backend: this.backend, name, url: `${origin}/b/${name}`, basePath: `/b/${name}`, authenticate: verify });
  }

  /**
   * A board's URL is made of the gateway's public origin, which the Worker states on every call it
   * makes for a client. When it differs from the one the board was served at (the gateway moved, or
   * its public address was set later), the board is served at the new one and keeps it. Only an
   * origin the operator configured is followed: with none configured the Worker states the address a
   * request came to, which the caller chose (the Host header), and no caller may move a board.
   */
  follow(request) {
    const stated = request.headers.get(ORIGIN_HEADER);
    if (!stated || !this.server || stated === this.origin) return;
    if (request.headers.get(ORIGIN_PINNED_HEADER) !== "1") return;
    const name = request.headers.get(BOARD_HEADER);
    this.setMeta("serving", JSON.stringify({ name, origin: stated }));
    this.serve({ name, origin: stated });
  }

  /**
   * Is the creator of a scheduled send still admitted to this board, as the Worker would judge a live request of theirs?
   * `{ ok: true }`, `{ ok: false, reason }` on a definite no, and a throw when it cannot be decided (the send waits).
   */
  admit(principal, token) {
    if (!this.name) throw new Error("this object does not know its board's name yet");
    return creatorAdmitted(this.env, this.name, principal, token);
  }

  /** A person wrote to their own agent: kept for a pod that sleeps (`GET /broker/asked`). Best effort, never the post's to wait for. */
  asked(message) {
    const login = agentAskedBy(message);
    if (login) void authCall(this.env, { op: "asked_put", login }).catch((error) => console.warn("[board] a message to an agent was not noted:", error?.message ?? error));
  }

  /**
   * Sends what is news to the devices of the people it is news to (src/push.js). Each is asked about first, as a live
   * request of theirs would be: still admitted to this board, and able to read the channel. Best effort, never the
   * post's to wait for.
   */
  tell(items) {
    for (const item of items) {
      this.ctx.waitUntil(
        this.tellOne(item).catch((error) => console.warn("[board] an alert was not sent:", error?.message ?? error)),
      );
    }
  }

  async tellOne({ login, kind, channel, root, title, body }) {
    if (!(await authCall(this.env, { op: "push_any", login })).any) return;
    const person = { id: principalId(login), kind: "person", handle: login };
    if (!(await this.admit(person, null)).ok) return;
    const access = await this.backend.accessNow(person);
    if (!access?.readable(channel)) return;
    await authCall(this.env, { op: "push_send", login, note: { title, body, path: newsPath(this.name, { channel, root }), tag: `${kind}:${this.name}:${root}` } });
  }

  /** Makes the board ready for the creator the registry names: its grants, once; safe to ask again. */
  async finish(request, creator, managers = null) {
    const name = request.headers.get(BOARD_HEADER);
    const origin = originOf(request);
    if (!this.server) {
      this.setMeta("serving", JSON.stringify({ name, origin }));
      this.serve({ name, origin });
    }
    this.setup ??= finishBoard(this.server, this.backend, creator, managers).finally(() => {
      this.setup = null;
    });
    await this.setup;
    this.setMeta("ready", "1");
  }

  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/_host/health") return Response.json({ status: "ok" });
      if (url.pathname === "/_host/setup") {
        if (request.method !== "POST") return envelope(405, "method_not_allowed", "POST");
        const { creator = null, managers = null } = (await request.json().catch(() => null)) ?? {};
        await this.finish(request, creator, Array.isArray(managers) ? managers.filter((m) => typeof m === "string" && MANAGER_LOGIN.test(m)) : null);
        return Response.json({ status: "ready" });
      }
      if (url.pathname === "/_host/narrow") {
        if (request.method !== "POST") return envelope(405, "method_not_allowed", "POST");
        if (!this.server || this.meta("ready") !== "1") return envelope(404, "no_board", "there is no board by that name here");
        const { managers = [] } = (await request.json().catch(() => null)) ?? {};
        return Response.json(await this.narrowStart(Array.isArray(managers) ? managers.filter((m) => typeof m === "string" && MANAGER_LOGIN.test(m)) : []));
      }
      // A board nobody made is not served, whatever name reaches it.
      if (!this.server || this.meta("ready") !== "1") return envelope(404, "no_board", "there is no board by that name here");
      if (url.pathname.startsWith("/_host/automations")) return await this.automations(request, url);
      this.follow(request);
      const response = await this.server.fetch(request);
      this.keepScheduleToken(request, url, response);
      return response;
    } catch (error) {
      console.error(`[board] ${request.method} ${url.pathname}: ${error?.stack ?? error}`);
      return envelope(500, "internal", "the board failed");
    }
  }

  /** `/_host/automations[/<id>]`: a person's own automations, for the caller the Worker stated (src/board/automations.js). */
  async automations(request, url) {
    const who = readCaller(request.headers);
    if (!who || who.peer) return envelope(403, "person_only", "a person's own automations");
    const identity = await this.backend.personIdentity({ id: principalId(who.login), kind: "person", handle: who.login });
    if (!identity) return envelope(403, "not_allowed", "you may not write on this board");
    const { automations } = this.backend;
    const id = url.pathname.slice("/_host/automations/".length);
    const body = ["POST", "PATCH"].includes(request.method) ? ((await request.json().catch(() => null)) ?? {}) : {};
    try {
      if (!id && request.method === "GET") return Response.json(automations.list(identity));
      if (!id && request.method === "POST") return Response.json(automations.add(identity, body), { status: 201 });
      if (id && request.method === "PATCH") return Response.json(automations.set(identity, id, body));
      if (id && request.method === "DELETE") {
        automations.remove(identity, id);
        return new Response(null, { status: 204 });
      }
      return envelope(405, "method_not_allowed", "GET, POST, PATCH or DELETE");
    } catch (error) {
      const status = error?.refusal?.status ?? error?.status;
      if (!(status >= 400 && status < 500)) throw error;
      return envelope(status, error.refusal?.code ?? error.code ?? "not_allowed", error.message);
    }
  }

  /**
   * Narrows the starting grant of a board made before its creator was a rule, once: only when `g1` is still exactly what the
   * protocol wrote (everyone may do everything, nobody has edited it), then to the member set, and `managers` may manage.
   * `{ status }` is `narrowed`, `already` (an earlier run did it) or `refused` (somebody edited `g1`, so it is not touched:
   * the board's people already decided who may do what). The answer is kept, so it is never done twice and never undone.
   */
  async narrowStart(managers) {
    const kept = this.meta("start_narrowed");
    if (kept) return { status: kept.startsWith("refused") ? "refused" : "already", ...(kept.startsWith("refused") ? { reason: kept.slice(8) } : {}) };
    const [row] = this.ctx.storage.sql.exec("select principals, can, by_actor, at from board_grants where id = 1").toArray();
    const untouched = row && row.by_actor === null && row.at === null && sameJson(JSON.parse(String(row.principals)), STARTING_G1.principals) && sameJson(JSON.parse(String(row.can)), STARTING_G1.can);
    if (!untouched) {
      const reason = row ? "the starting grant g1 was edited" : "the starting grant g1 is gone";
      this.setMeta("start_narrowed", `refused ${reason}`);
      return { status: "refused", reason };
    }
    await finishBoard(this.server, this.backend, null, managers);
    this.setMeta("start_narrowed", "1");
    return { status: "narrowed", managers };
  }

  /**
   * A schedule that has just been made keeps the token it was made with (the Worker states it on that one request), so a send can
   * ask whether the token still stands. Best effort: a schedule without one is judged by its creator's admission alone.
   */
  keepScheduleToken(request, url, response) {
    const raw = request.headers.get(TOKEN_HEADER);
    if (!raw || request.method !== "POST" || response.status !== 201 || !/^\/b\/[^/]+\/schedules\/?$/.test(url.pathname)) return;
    void response
      .clone()
      .json()
      .then((body) => {
        const id = /^s{0,2}(\d{1,15})$/.exec(String(body?.schedule?.id ?? ""))?.[1];
        const ref = JSON.parse(fromBase64url(raw));
        if (!id || typeof ref?.id !== "string" || !Number.isFinite(ref?.exp)) return;
        const [row] = this.ctx.storage.sql.exec("select data from board_schedules where id = ?", Number(id)).toArray();
        if (!row) return;
        const schedule = JSON.parse(String(row.data));
        this.ctx.storage.sql.exec("update board_schedules set data = ? where id = ?", JSON.stringify({ ...schedule, token: { id: ref.id, exp: ref.exp } }), Number(id));
      })
      .catch((error) => console.warn("[board] a schedule's token was not kept:", error?.message ?? error));
  }

  /** The object's alarm: claims whose lease ran out, scheduled sends that are due, watchers' matches. */
  async alarm() {
    await this.backend.alarm();
  }
}

/** The list of boards: one object, one table, and the making of a board as its machine says. */
export class BoardRegistry {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    ctx.storage.sql.exec("create table if not exists boards (name text primary key, creator text, created_at text not null, state text not null)");
    // What the registry itself has done once (the default board's narrowing), apart from the boards it lists.
    ctx.storage.sql.exec("create table if not exists registry_meta (key text primary key, value text not null)");
    /** The operator's own start of the default board has been looked at in this run. */
    this.narrowAsked = false;
  }

  meta(key) {
    return this.ctx.storage.sql.exec("select value from registry_meta where key = ?", key).toArray()[0]?.value;
  }
  setMeta(key, value) {
    this.ctx.storage.sql.exec("insert into registry_meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", key, value);
  }

  /** The default board's name: `GATEWAY_DEFAULT_WORKSPACE`, lower case, or "" when it is none a board can be called. */
  defaultName() {
    const name = String(this.env.GATEWAY_DEFAULT_WORKSPACE ?? "").toLowerCase();
    return name && BOARD_NAME_RE.test(name) && !RESERVED_BOARD_NAMES.has(name) ? name : "";
  }

  /** The logins that manage the default board (`GATEWAY_DEFAULT_MANAGERS`); what is not a login is named in the log. */
  defaultManagers() {
    const { logins, problems } = parseManagers(this.env.GATEWAY_DEFAULT_MANAGERS);
    if (problems.length) console.warn(`[board] GATEWAY_DEFAULT_MANAGERS names ${problems.join(", ")}, which ${problems.length === 1 ? "is" : "are"} not a GitHub login: left out`);
    return logins;
  }

  rows() {
    return this.ctx.storage.sql.exec("select name, creator, created_at, state from boards order by name").toArray();
  }
  row(name) {
    return this.ctx.storage.sql.exec("select name, creator, created_at, state from boards where name = ?", name).toArray()[0] ?? null;
  }
  /** Where a name is in its making: absent, creating or ready. */
  stateOf(name) {
    return this.row(name)?.state ?? "absent";
  }
  view(row, origin) {
    return { name: row.name, url: `${origin}/b/${row.name}`, creator: row.creator, createdAt: row.created_at };
  }

  /** Asks a board's object to make itself ready for `creator` (the default board has none: it is made for `managers`). */
  async setupBoard(name, creator, origin, managers = null) {
    const stub = this.env.BOARD.get(this.env.BOARD.idFromName(name));
    const response = await stub.fetch(new Request(`${origin}/_host/setup`, { method: "POST", headers: { [BOARD_HEADER]: name, "content-type": "application/json" }, body: JSON.stringify({ creator, ...(managers === null ? {} : { managers }) }) }));
    if (!response.ok) throw new Error(`the board's object answered ${response.status}`);
  }
  markReady(name) {
    const moved = step(boardMachine, this.stateOf(name), "finish");
    if (moved.ok) this.ctx.storage.sql.exec("update boards set state = 'ready' where name = ?", name);
  }

  /** What a start of the registry finishes: a board whose making was cut short, for the creator it names. */
  async finishPending(origin) {
    for (const row of this.rows()) {
      if (row.state !== "creating") continue;
      try {
        await this.setupBoard(row.name, row.creator, origin, row.creator === null ? this.defaultManagers() : null);
        this.markReady(row.name);
      } catch (error) {
        console.warn(`[board] ${row.name} is not finished: ${error?.message ?? error}`);
      }
    }
  }

  /** Makes a board: registered first (its creator named, `creating`), then its grants, then `ready`. */
  async create(name, creator, origin) {
    if (!BOARD_NAME_RE.test(name) || RESERVED_BOARD_NAMES.has(name)) {
      return envelope(400, "invalid_board_name", "a board's name is 1 to 63 lower-case letters, digits and dashes, and starts with a letter or a digit");
    }
    const moved = step(boardMachine, this.stateOf(name), "create");
    const made = moved.ok && moved.effects.includes("register");
    if (made) this.ctx.storage.sql.exec("insert into boards (name, creator, created_at, state) values (?, ?, ?, 'creating')", name, creator, new Date().toISOString());
    if (moved.ok) {
      try {
        await this.setupBoard(name, this.row(name).creator, origin);
        this.markReady(name);
      } catch (error) {
        // Stays `creating`: the next ask for the name finishes it. Nothing half-made is served.
        console.warn(`[board] ${name} is not finished: ${error?.message ?? error}`);
        return envelope(500, "board_unfinished", "the board is registered but its access is not set up yet; ask again");
      }
    }
    return Response.json({ board: this.view(this.row(name), origin), created: made }, made ? { status: 201 } : undefined);
  }

  /**
   * The board that exists from the first start (`GATEWAY_DEFAULT_WORKSPACE`, the workspace a fleet
   * coordinates in), so an agent's token, which can make no board, has one to write on. It belongs to
   * nobody, so it starts with what a member may do (read, post, react, label) for every person, and
   * with `manage` for the logins in `GATEWAY_DEFAULT_MANAGERS`. With none named nobody manages it and
   * its grants are fixed until the operator names some: an open grant of everything let any person
   * add a grant for themselves, revoke the others and lock everyone else out of the fleet's board.
   * A board that was made earlier is not changed here (`narrowDefault`).
   */
  async ensureDefault(origin) {
    const name = this.defaultName();
    if (!name || this.stateOf(name) !== "absent") return;
    const managers = this.defaultManagers();
    if (!managers.length) console.warn(`[board] the default board ${name} is made with nobody to manage it: name logins in GATEWAY_DEFAULT_MANAGERS (gateway.defaultManagers) to change who may change its grants`);
    this.ctx.storage.sql.exec("insert into boards (name, creator, created_at, state) values (?, null, ?, 'creating')", name, new Date().toISOString());
    await this.setupBoard(name, null, origin, managers);
    this.markReady(name);
    // Made narrowed: there is nothing for the opt-in narrowing to do to it.
    this.setMeta("default_start", "new");
  }

  /**
   * `GATEWAY_NARROW_DEFAULT_BOARD=1`, an opt-in and never on by default: a default board made before it started narrowed keeps
   * the starting grant of everyone doing everything, so, once, a `g1` nobody ever edited is narrowed to the member set and the
   * managers are named (the same as a board made now). A `g1` that was edited is left as it is. Every answer is kept.
   */
  async narrowDefault(origin) {
    if (this.narrowAsked) return;
    const on = ["1", "true"].includes(String(this.env.GATEWAY_NARROW_DEFAULT_BOARD ?? "").trim().toLowerCase());
    const name = this.defaultName();
    if (!on || !name || this.stateOf(name) !== "ready") return;
    if (this.meta("default_start")) {
      this.narrowAsked = true;
      return;
    }
    const managers = this.defaultManagers();
    const stub = this.env.BOARD.get(this.env.BOARD.idFromName(name));
    const response = await stub.fetch(new Request(`${origin}/_host/narrow`, { method: "POST", headers: { [BOARD_HEADER]: name, "content-type": "application/json" }, body: JSON.stringify({ managers }) }));
    if (!response.ok) throw new Error(`the board's object answered ${response.status}`);
    const done = await response.json();
    this.setMeta("default_start", done.status);
    this.narrowAsked = true;
    console.warn(`[board] GATEWAY_NARROW_DEFAULT_BOARD: the default board ${name}: ${done.status}${done.reason ? ` (${done.reason})` : ""}${done.status === "narrowed" && !managers.length ? "; nobody is named in GATEWAY_DEFAULT_MANAGERS, so nobody manages it now" : ""}`);
  }

  /** What every call starts with: a board whose making was cut short is finished, and the default board is there. */
  async settle(origin) {
    await this.finishPending(origin);
    await this.ensureDefault(origin);
    // An opt-in that can fail without the list of boards being any less settled: its failure is told and tried again next time.
    await this.narrowDefault(origin).catch((error) => console.warn(`[board] the default board's start was not narrowed: ${error?.message ?? error}`));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const origin = originOf(request);
    try {
      if (url.pathname === "/_host/health") {
        // Green once the list of boards is settled: nothing half-made, the default board in place.
        try {
          await this.settle(origin);
          return Response.json({ status: "ok" });
        } catch (error) {
          return Response.json({ status: "unavailable", message: String(error?.message ?? error) }, { status: 503 });
        }
      }
      // Whether one board is made is asked on every call to it: answered from the table as it is.
      if (!/^\/boards\/[^/]+$/.test(url.pathname)) await this.settle(origin);
      if (url.pathname === "/boards") {
        if (request.method === "GET") return Response.json({ boards: this.rows().filter((row) => row.state === "ready").map((row) => this.view(row, origin)) });
        if (request.method === "POST") {
          const body = await request.json().catch(() => null);
          const who = readCaller(request.headers);
          if (!who) return envelope(401, "unauthorized", "a board is made by someone");
          if (who.peer) return envelope(403, "person_only", "a board is made by a person of this gateway");
          return await this.create(String(body?.name ?? ""), who.login, origin);
        }
        return envelope(405, "method_not_allowed", "GET or POST");
      }
      const named = /^\/boards\/([^/]+)$/.exec(url.pathname);
      if (named) {
        const row = this.row(named[1]);
        if (request.method !== "GET") return envelope(405, "method_not_allowed", "GET");
        if (!row || row.state !== "ready") return envelope(404, "no_board", `there is no board named ${named[1]} here`);
        return Response.json({ board: this.view(row, origin) });
      }
      return envelope(404, "not_found", "no such route");
    } catch (error) {
      console.error(`[board registry] ${request.method} ${url.pathname}: ${error?.stack ?? error}`);
      return envelope(500, "internal", "the board registry failed");
    }
  }
}
