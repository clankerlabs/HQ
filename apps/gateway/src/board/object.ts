// The board backend inside workerd: one Durable Object per board name, holding the board in its own SQLite.
//
// This file is the wire-up and nothing else. Everything a board does is `backend.ts`, over a small storage seam; here the
// seam is `ctx.storage.sql` (synchronous), `transactionSync` (every write of one request lands whole or not at all) and
// the object's alarm (leases and scheduled sends).
//
// Who reaches it: the gateway Worker and the registry through their bindings, and nothing else. A Durable Object has no
// network address, so there is no socket to guard and no second credential: the Worker resolves the caller from the
// gateway token and states it in one header (src/board/caller.ts), and what it states is the verified caller.
import { isObject, messageOf } from "@clankerlabs/common/core/values";
import { DurableObject } from "cloudflare:workers";
import { type Board, board, HttpError } from "@vercel/board";
import type { Can, Known, Permission } from "@vercel/board/access";
import { authStore } from "../auth/client.ts";
import type { Env } from "../shared/env.ts";
import {
  labelledNews,
  type News,
  newsPath,
  postedNews,
  type Told,
} from "../push/news.ts";
import { envelope, json, noContent, Refused } from "../shared/http.ts";
import {
  at,
  type JsonObject,
  parseJson,
  readJson,
  string,
} from "../shared/json.ts";
import { rows } from "../shared/sql.ts";
import { creatorAdmitted } from "./admission.ts";
import { type BoardBackend, createBoardBackend } from "./backend.ts";
import {
  BOARD_HEADER,
  loginOf,
  ORIGIN_HEADER,
  ORIGIN_PINNED_HEADER,
  principalId,
  readCaller,
  readTokenReference,
  type TokenReference,
} from "./caller.ts";
import type { StorageSeam } from "./store.ts";

/** What a person may do on a new board. Its creator gets everything; everyone else, this. */
export const MEMBER_CAN = [
  "read",
  "post",
  "react",
  "label",
] as const satisfies readonly Permission[];
/** The starting grant of everyone, exactly as the protocol writes it: what `g1` is until somebody edits it. */
const STARTING_GRANT = "g1";
const STARTING_PRINCIPALS = JSON.stringify([{ kind: "all-users" }]);
const STARTING_CAN = JSON.stringify({ "*": "all" });

/** Which board an object is, and the public origin it is served at. */
export interface BoardAddress {
  readonly name: string;
  readonly origin: string;
}
/** Who gets to manage a board that is being made: the person who made it, or the logins the operator names. */
export type BoardKeepers =
  | { readonly creator: string }
  | { readonly managers: readonly string[] };
export interface Narrowed {
  readonly status: "narrowed" | "already" | "refused";
  readonly reason?: string;
}

/** The storage seam over a Durable Object's SQLite. */
function storageSeam({ storage }: DurableObjectState): StorageSeam {
  const bind = (value: unknown): SqlStorageValue => {
    if (value === undefined) return null;
    if (value instanceof Uint8Array) return value.slice().buffer;
    return value as SqlStorageValue;
  };
  return {
    exec: (statement, ...values) =>
      storage.sql.exec(statement, ...values.map(bind)).toArray(),
    // Rolls back when the function throws, and may not be nested with an alarm call.
    transaction: (work) => storage.transactionSync(work),
    alarm: {
      // Called outside a transaction: the backend sets the alarm after a write has landed.
      set(time) {
        const done =
          time === null ? storage.deleteAlarm() : storage.setAlarm(time);
        done.catch((e: unknown) =>
          console.warn(`[board] could not set the alarm: ${messageOf(e)}`),
        );
      },
    },
  };
}

/**
 * Whose agent a new message is for, when its own person (or another agent or hook of theirs) wrote it: the login, or null.
 * The rule a pod's runner starts a turn by (packages/coordinator/src/agent/addressing.ts, `addressedTo`), without the agent's
 * name: a pod may hold several. A board's page signed in as the person (`web-<host>`) sets no agent off, so it wakes none.
 */
function agentAskedBy({ channel, text, by }: Told): string | null {
  const login = loginOf(by.principal);
  if (!login || by.profile?.startsWith("web-")) return null;
  const said = text.toLowerCase();
  const named =
    channel.toLowerCase().startsWith(`agents/${login}/`) ||
    said.includes(`@${login}/`) ||
    said.includes(`@[gateway:user:${login}+`);
  return named ? login : null;
}

const personOf = (login: string): Known => ({
  id: principalId(login),
  kind: "person",
  handle: login,
});

/** Any member at all: somebody no grant names. */
const MEMBER = personOf("");

/** The caller a request states, as the board's own notion of one. */
function authenticate({
  headers,
}: {
  readonly headers: Headers;
}): Known | null {
  const caller = readCaller(headers);
  if (!caller) return null;
  return caller.peer
    ? {
        id: principalId(caller.login, caller.peer),
        kind: "person",
        handle: `${caller.login}--${caller.peer}`,
      }
    : personOf(caller.login);
}

/** One board: its log and tables in the object's SQLite, its timers on the object's alarm. */
export class BoardObject extends DurableObject<Env> {
  readonly #backend: BoardBackend;
  /** The board as it is served: its address and the protocol's server over it. None until somebody makes the board. */
  #served: (BoardAddress & { readonly server: Board }) | null = null;
  /** The setting up that is under way, so two asks for it at once are one. */
  #settingUp: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#backend = createBoardBackend(storageSeam(ctx), {
      admit: (principal, token) => this.#admit(principal, token),
      posted: (message) => {
        this.#noteAsked(message);
        this.#tell(postedNews(message));
      },
      labelled: (message, set) =>
        this.#tell(labelledNews(message, set, Date.now())),
    });
    // A fresh object (after an eviction, or a restart of workerd) serves again the board it was, and arms its timers and
    // matches what landed meanwhile before it answers anything.
    ctx.blockConcurrencyWhile(async () => {
      const kept = parseJson(this.#kept("serving") ?? "");
      if (!isObject(kept)) return;
      this.#serve({ name: string(kept.name), origin: string(kept.origin) });
      this.#backend.rearm();
      ctx.waitUntil(this.#backend.resume());
    });
  }

  /** Makes the board ready for the ones who keep it; safe to ask again. */
  async setup(address: BoardAddress, keepers: BoardKeepers): Promise<void> {
    const { server } = this.#served ?? this.#move(address);
    this.#settingUp ??= this.#grant(server, keepers).finally(() => {
      this.#settingUp = null;
    });
    await this.#settingUp;
    this.#keep("ready", "1");
  }

  /**
   * Narrows the starting grant of a board made before boards started narrowed, once: only when it is still exactly what the
   * protocol wrote (everyone may do everything, nobody has edited it), then to the member set, and `managers` may manage.
   * One that somebody edited is not touched: the board's people already decided who may do what. The answer is kept.
   */
  async narrowStart(
    address: BoardAddress,
    managers: readonly string[],
  ): Promise<Narrowed> {
    const kept = this.#kept("start_narrowed");
    if (kept)
      return kept.startsWith("refused ")
        ? { status: "refused", reason: kept.slice("refused ".length) }
        : { status: "already" };
    const [start] = rows<{
      principals: string;
      can: string;
      by_actor: string | null;
      at: string | number | null;
    }>(
      this.ctx.storage.sql,
      "SELECT principals, can, by_actor, at FROM board_grants WHERE id = 1",
    );
    const untouched =
      start &&
      start.by_actor === null &&
      start.at === null &&
      start.principals === STARTING_PRINCIPALS &&
      start.can === STARTING_CAN;
    if (!untouched) {
      const reason = start
        ? "the starting grant g1 was edited"
        : "the starting grant g1 is gone";
      this.#keep("start_narrowed", `refused ${reason}`);
      return { status: "refused", reason };
    }
    await this.setup(address, { managers });
    this.#keep("start_narrowed", "1");
    return { status: "narrowed" };
  }

  /** A person's own automations (src/board/automations.ts): `id` names one, or is null for the list of them. */
  async automations(
    login: string,
    method: string,
    id: string | null,
    body: JsonObject,
  ): Promise<Response> {
    if (!this.#ready) return noBoard();
    const identity = await this.#backend.personIdentity(personOf(login));
    if (!identity)
      return envelope(403, "not_allowed", "you may not write on this board");
    const { automations } = this.#backend;
    try {
      if (id === null && method === "GET")
        return json(automations.list(identity));
      if (id === null && method === "POST")
        return json(automations.add(identity, body), 201);
      if (id !== null && method === "PATCH")
        return json(automations.set(identity, id, body));
      if (id !== null && method === "DELETE") {
        automations.remove(identity, id);
        return noContent();
      }
      return envelope(405, "method_not_allowed", "GET, POST, PATCH or DELETE");
    } catch (e) {
      if ((e instanceof Refused || e instanceof HttpError) && e.status < 500)
        return envelope(e.status, e.code, e.message);
      throw e;
    }
  }

  /** What `login`'s agent is told of the team, or, with `text`, finds in what the team wrote (src/board/team-knowledge.ts). */
  async team(login: string, text: string | null): Promise<Response> {
    if (!this.#ready) return noBoard();
    const [asker, member] = await Promise.all([
      this.#backend.accessNow(personOf(login)),
      this.#backend.accessNow(MEMBER),
    ]);
    const { team } = this.#backend;
    try {
      const channels = team.open(asker, member);
      return json(
        text === null
          ? team.brief(login, channels)
          : team.search(text, channels),
      );
    } catch (e) {
      if (e instanceof HttpError && e.status < 500)
        return envelope(e.status, e.code, e.message);
      throw e;
    }
  }

  /** A call of the board protocol, as the caller the Worker stated. */
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    // A board nobody made is not served, whatever name reaches it.
    if (!this.#served || !this.#ready) return noBoard();
    try {
      const response = await this.#follow(request, this.#served).fetch(request);
      const token = readTokenReference(request.headers);
      if (
        token &&
        request.method === "POST" &&
        response.status === 201 &&
        /^\/b\/[^/]+\/schedules\/?$/.test(pathname)
      ) {
        this.ctx.waitUntil(this.#keepScheduleToken(response.clone(), token));
      }
      return response;
    } catch (e) {
      console.error(
        `[board] ${request.method} ${pathname}: ${e instanceof Error ? e.stack : String(e)}`,
      );
      return envelope(500, "internal", "the board failed");
    }
  }

  /** Claims whose lease ran out, scheduled sends that are due, watchers' matches. */
  override async alarm(): Promise<void> {
    await this.#backend.alarm();
  }

  // ---- where it is served ----

  #serve({
    name,
    origin,
  }: BoardAddress): BoardAddress & { readonly server: Board } {
    if (this.#served) this.#backend.release();
    const server = board({
      backend: this.#backend,
      name,
      url: `${origin}/b/${name}`,
      basePath: `/b/${name}`,
      authenticate,
    });
    this.#served = { name, origin, server };
    return this.#served;
  }
  #move(address: BoardAddress): BoardAddress & { readonly server: Board } {
    this.#keep(
      "serving",
      JSON.stringify({ name: address.name, origin: address.origin }),
    );
    return this.#serve(address);
  }

  /**
   * A board's URL is made of the gateway's public origin, which the Worker states on every call it makes for a client. When
   * it differs from the one the board was served at (the gateway moved, or its public address was set later), the board is
   * served at the new one and keeps it. Only an origin the operator configured is followed: with none configured the Worker
   * states the address a request came to, which the caller chose (the Host header), and no caller may move a board.
   */
  #follow(
    { headers }: Request,
    served: BoardAddress & { readonly server: Board },
  ): Board {
    const origin = headers.get(ORIGIN_HEADER);
    const moved =
      origin &&
      origin !== served.origin &&
      headers.get(ORIGIN_PINNED_HEADER) === "1";
    return moved
      ? this.#move({ name: headers.get(BOARD_HEADER) ?? served.name, origin })
          .server
      : served.server;
  }

  // ---- who may do what ----

  /**
   * The grants of a board that is being made, each in place or put there, none twice: its creator with everything (first, so
   * narrowing everyone else never leaves the board with nobody to manage it) or its managers, then the protocol's starting
   * grant for everyone narrowed to the member set. Safe to run again.
   */
  async #grant(server: Board, keepers: BoardKeepers): Promise<void> {
    const grants = await this.#backend.trust.grants();
    const holds = (
      login: string,
      enough: (can: Can) => boolean = () => true,
    ): boolean =>
      grants.some(
        (g) =>
          enough(g.can) &&
          g.principals.some((p) => p.kind === "user" && p.userId === login),
      );
    const everything =
      "creator" in keepers && !holds(keepers.creator)
        ? [
            {
              principals: [{ kind: "user" as const, userId: keepers.creator }],
              can: { "*": "all" as const },
            },
          ]
        : [];
    const managers =
      "managers" in keepers
        ? keepers.managers.filter((login) => !holds(login, managesAll))
        : [];
    const missing = [
      ...everything,
      ...managers.map((userId) => ({
        principals: [{ kind: "user" as const, userId }],
        can: { "*": ["manage" as const] },
      })),
    ];
    if (missing.length) await server.createGrants(missing);
    const members = { "*": [...MEMBER_CAN] };
    const start = grants.find((g) => g.id === STARTING_GRANT);
    if (start && JSON.stringify(start.can) !== JSON.stringify(members))
      await server.updateGrant(STARTING_GRANT, { can: members });
  }

  /** Would the Worker still let this person in, were a request of theirs to come now? It throws when that is not known. */
  async #admit(
    principal: { readonly id: string; readonly kind: string },
    token: TokenReference | null,
  ) {
    if (!this.#served)
      throw new Error("this object does not know its board's name yet");
    return creatorAdmitted(this.env, this.#served.name, principal, token);
  }

  // ---- what a message sets off: best effort, never the post's to wait for ----

  /** A person wrote to their own agent: kept for a pod that sleeps (`GET /broker/asked`). */
  #noteAsked(message: Told): void {
    const login = agentAskedBy(message);
    if (login)
      this.#later(
        "a message to an agent was not noted",
        authStore(this.env).people.noteAsked(login),
      );
  }
  #tell(items: readonly News[]): void {
    for (const item of items)
      this.#later("an alert was not sent", this.#alert(item));
  }
  #later(problem: string, work: Promise<unknown>): void {
    this.ctx.waitUntil(
      work.catch((e: unknown) =>
        console.warn(`[board] ${problem}: ${messageOf(e)}`),
      ),
    );
  }

  /**
   * Sends a piece of news to the devices of the person it is news to (src/push/store.ts), who is asked about first, as a live
   * request of theirs would be: still admitted to this board, and able to read the channel.
   */
  async #alert({
    login,
    kind,
    channel,
    root,
    title,
    body,
  }: News): Promise<void> {
    const { push } = authStore(this.env);
    if (!this.#served || !(await push.hasDevice(login))) return;
    const person = personOf(login);
    if (!(await this.#admit(person, null)).ok) return;
    if (!(await this.#backend.accessNow(person))?.readable(channel)) return;
    const { name } = this.#served;
    await push.send(login, {
      title,
      body,
      path: newsPath(name, { channel, root }),
      tag: `${kind}:${name}:${root}`,
    });
  }

  /**
   * A schedule that has just been made keeps the token it was made with, so a send can ask whether that token still stands.
   * A schedule without one is judged by its creator's admission alone.
   */
  async #keepScheduleToken(
    made: Response,
    { id: tokenId, exp }: TokenReference,
  ): Promise<void> {
    const index = /^s{0,2}(\d{1,15})$/.exec(
      string(at(await readJson(made), "schedule", "id")),
    )?.[1];
    if (!index) return;
    const { sql } = this.ctx.storage;
    const [kept] = rows<{ data: string }>(
      sql,
      "SELECT data FROM board_schedules WHERE id = ?",
      Number(index),
    );
    const schedule = parseJson(kept?.data ?? "");
    if (isObject(schedule))
      rows(
        sql,
        "UPDATE board_schedules SET data = ? WHERE id = ?",
        JSON.stringify({ ...schedule, token: { id: tokenId, exp } }),
        Number(index),
      );
  }

  // ---- what the object keeps of itself, apart from the board ----

  get #ready(): boolean {
    return this.#kept("ready") === "1";
  }
  #kept(key: string): string | undefined {
    return rows<{ value: string }>(
      this.ctx.storage.sql,
      "SELECT value FROM board_meta WHERE key = ?",
      key,
    )[0]?.value;
  }
  #keep(key: string, value: string): void {
    rows(
      this.ctx.storage.sql,
      "INSERT INTO board_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }
}

const noBoard = (): Response =>
  envelope(404, "no_board", "there is no board by that name here");
/** Does a grant let its principals manage everything? */
const managesAll = (can: Can): boolean => {
  const everywhere = typeof can === "object" && "*" in can ? can["*"] : can;
  return (
    everywhere === "all" ||
    (Array.isArray(everywhere) && everywhere.includes("manage"))
  );
};
