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

/** The header the Worker states the verified caller in: `{ login }` as base64url JSON. */
export const CALLER_HEADER = "x-gateway-caller";
/** The header that names the board a call to a board object is for. */
export const BOARD_HEADER = "x-gateway-board";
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

/**
 * The grants of a board that is being made, each in place or put there, none twice: its creator with
 * everything (first, so narrowing everyone else never leaves the board with nobody to manage it),
 * then the protocol's starting grant for everyone narrowed to the member set. Safe to run again.
 */
async function finishBoard(server, backend, creator) {
  if (creator === null) return;
  const grants = await backend.trust.grants();
  const owns = grants.some((g) => g.principals.some((p) => p.kind === "user" && p.userId === creator));
  if (!owns) await server.createGrants([{ principals: [{ kind: "user", userId: creator }], can: { "*": "all" } }]);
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
export class BoardObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.backend = createBoardBackend(doSeam(ctx));
    this.server = null;
    this.origin = null;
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

  /** Makes the board ready for the creator the registry names: its grants, once; safe to ask again. */
  async finish(request, creator) {
    const name = request.headers.get(BOARD_HEADER);
    const origin = originOf(request);
    if (!this.server) {
      this.setMeta("serving", JSON.stringify({ name, origin }));
      this.serve({ name, origin });
    }
    this.setup ??= finishBoard(this.server, this.backend, creator).finally(() => {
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
        const { creator = null } = (await request.json().catch(() => null)) ?? {};
        await this.finish(request, creator);
        return Response.json({ status: "ready" });
      }
      // A board nobody made is not served, whatever name reaches it.
      if (!this.server || this.meta("ready") !== "1") return envelope(404, "no_board", "there is no board by that name here");
      this.follow(request);
      return await this.server.fetch(request);
    } catch (error) {
      console.error(`[board] ${request.method} ${url.pathname}: ${error?.stack ?? error}`);
      return envelope(500, "internal", "the board failed");
    }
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

  /** Asks a board's object to make itself ready for `creator`. */
  async setupBoard(name, creator, origin) {
    const stub = this.env.BOARD.get(this.env.BOARD.idFromName(name));
    const response = await stub.fetch(new Request(`${origin}/_host/setup`, { method: "POST", headers: { [BOARD_HEADER]: name, "content-type": "application/json" }, body: JSON.stringify({ creator }) }));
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
        await this.setupBoard(row.name, row.creator, origin);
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
   * nobody: it keeps the protocol's own starting grants, under which every person may do everything.
   */
  async ensureDefault(origin) {
    const name = String(this.env.GATEWAY_DEFAULT_WORKSPACE ?? "").toLowerCase();
    if (!name || !BOARD_NAME_RE.test(name) || RESERVED_BOARD_NAMES.has(name) || this.stateOf(name) !== "absent") return;
    this.ctx.storage.sql.exec("insert into boards (name, creator, created_at, state) values (?, null, ?, 'creating')", name, new Date().toISOString());
    await this.setupBoard(name, null, origin);
    this.markReady(name);
  }

  /** What every call starts with: a board whose making was cut short is finished, and the default board is there. */
  async settle(origin) {
    await this.finishPending(origin);
    await this.ensureDefault(origin);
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
