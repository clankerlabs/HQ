// The list of boards: one object, one table, and the making of a board as its lifecycle says
// (src/board/board-lifecycle.ts). Only the Worker reaches it, by the calls below.
import { messageOf } from "@clankerlabs/common/core/values";
import { DurableObject } from "cloudflare:workers";
import { transition } from "@clankerlabs/common/core/lifecycle";
import type { Env } from "../shared/env.ts";
import { parseManagers } from "../shared/names.ts";
import { type Migration, migrate, rows } from "../shared/sql.ts";
import { boardLifecycle } from "./board-lifecycle.ts";

/** A board's name: lower-case letters, digits and dashes, 1 to 63 characters, starting with a letter or a digit. */
export const BOARD_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Names that would collide with something else: the backend's own default file, and this server's routes. */
const RESERVED_NAMES: readonly string[] = ["local", "x", "new", "registry"];
const mayBeNamed = (name: string): boolean =>
  BOARD_NAME_RE.test(name) && !RESERVED_NAMES.includes(name);

/** A board as clients read of it. The default board has no creator. */
export interface MadeBoard {
  readonly name: string;
  readonly url: string;
  readonly creator: string | null;
  readonly createdAt: string;
  /** The GitHub team it is for (`org/slug`, src/board/teams.ts), or null: everyone here. */
  readonly team: string | null;
  /** It is one channel of another company's HQ (src/shares/remote.ts), and whether people here may write in it. */
  readonly from?: {
    readonly hq: string;
    readonly channel: string;
    readonly write: boolean;
  };
}
/** Where a board that is another HQ's channel lives, and the key that opens it there. */
export interface RemoteBoard {
  readonly origin: string;
  readonly key: string;
  readonly hq: string;
  readonly channel: string;
  readonly write: boolean;
}
type RemoteRow = {
  name: string;
  origin: string;
  key: string;
  hq: string;
  channel: string;
  can_write: number;
  creator: string;
  created_at: string;
  team: string | null;
};
export type Made =
  | { readonly board: MadeBoard; readonly created: boolean }
  | {
      readonly refused:
        | "invalid_board_name"
        | "name_taken"
        | "board_unfinished";
    };

type BoardRow = {
  name: string;
  creator: string | null;
  created_at: string;
  state: "creating" | "ready";
  team: string | null;
};
const COLUMNS = "name, creator, created_at, state, team";

const MIGRATIONS: readonly Migration[] = [
  (sql) => {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS boards (name TEXT PRIMARY KEY, creator TEXT, created_at TEXT NOT NULL, state TEXT NOT NULL)",
    );
    // What the registry itself has done once (the default board's narrowing), apart from the boards it lists.
    sql.exec(
      "CREATE TABLE IF NOT EXISTS registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
  },
  (sql) => {
    sql.exec("ALTER TABLE boards ADD COLUMN team TEXT");
  },
  (sql) => {
    sql.exec(
      "CREATE TABLE remote_boards (name TEXT PRIMARY KEY, origin TEXT NOT NULL, key TEXT NOT NULL, hq TEXT NOT NULL, channel TEXT NOT NULL, can_write INTEGER NOT NULL, creator TEXT NOT NULL, created_at TEXT NOT NULL, team TEXT)",
    );
  },
];
/** How the default board started: made narrowed, or what its one narrowing answered. */
const DEFAULT_START = "default_start";

export class BoardRegistry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, MIGRATIONS);
  }

  /** Is there a board of this name, made and ready? Asked on every call to a board: answered from the table as it is. */
  has(name: string): boolean {
    return this.#find(name)?.state === "ready";
  }

  /** The GitHub team a board is for. Asked on every call to a board, like `has`. */
  teamOf(name: string): string | null {
    return (this.#find(name) ?? this.#findRemote(name))?.team ?? null;
  }

  /** Says who a board is for from now on. Only the person who made it may: false for anyone else, and for no such board. */
  setTeam(name: string, login: string, team: string | null): boolean {
    const made = this.#find(name);
    if ((made ?? this.#findRemote(name))?.creator !== login) return false;
    rows(
      this.ctx.storage.sql,
      `UPDATE ${made ? "boards" : "remote_boards"} SET team = ? WHERE name = ?`,
      team,
      name,
    );
    return true;
  }

  async list(origin: string): Promise<MadeBoard[]> {
    await this.settle(origin);
    return [
      ...this.#rows("ready").map((r) => viewOf(r, origin)),
      ...rows<RemoteRow>(
        this.ctx.storage.sql,
        "SELECT * FROM remote_boards ORDER BY name",
      ).map((r) => remoteViewOf(r, origin)),
    ];
  }

  // ---- channels of other HQs, each used here as a board ----

  /** Where a board lives when it is another HQ's channel, or null. Asked on every call to a board. */
  remoteOf(name: string): RemoteBoard | null {
    const found = this.#findRemote(name);
    return (
      found && {
        origin: found.origin,
        key: found.key,
        hq: found.hq,
        channel: found.channel,
        write: found.can_write === 1,
      }
    );
  }

  /** Lists another HQ's channel under a name of its own: `acme-support`, or `acme-support-2` when that is taken. */
  addRemote(
    remote: RemoteBoard,
    {
      creator,
      team,
    }: { readonly creator: string; readonly team: string | null },
    origin: string,
  ): MadeBoard {
    const wanted = `${remote.hq}-${remote.channel}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-/, "")
      .slice(0, 55)
      .replace(/-$/, "");
    let name = wanted;
    for (let n = 2; !mayBeNamed(name) || this.#taken(name); n++)
      name = `${wanted}-${n}`;
    const board: RemoteRow = {
      name,
      origin: remote.origin,
      key: remote.key,
      hq: remote.hq,
      channel: remote.channel,
      can_write: remote.write ? 1 : 0,
      creator,
      created_at: new Date().toISOString(),
      team,
    };
    rows(
      this.ctx.storage.sql,
      "INSERT INTO remote_boards (name, origin, key, hq, channel, can_write, creator, created_at, team) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      name,
      board.origin,
      board.key,
      board.hq,
      board.channel,
      board.can_write,
      creator,
      board.created_at,
      team,
    );
    return remoteViewOf(board, origin);
  }

  /** Who added another HQ's channel here. */
  addedBy(name: string): string | null {
    return this.#findRemote(name)?.creator ?? null;
  }

  /** Forgets another HQ's channel, as long as it is still the one that opens with `key`. */
  removeRemote(name: string, key: string): void {
    rows(
      this.ctx.storage.sql,
      "DELETE FROM remote_boards WHERE name = ? AND key = ?",
      name,
      key,
    );
  }

  /** Makes a board: registered first (its creator and its team named, `creating`), then its grants, then `ready`. */
  async create(
    name: string,
    creator: string,
    origin: string,
    team: string | null,
  ): Promise<Made> {
    if (!mayBeNamed(name)) return { refused: "invalid_board_name" };
    if (this.#findRemote(name)) return { refused: "name_taken" };
    await this.settle(origin);
    const step = transition(boardLifecycle, this.#stateOf(name), "create");
    const created = step.ok && step.effects.includes("register");
    const board = created
      ? this.#register(name, creator, team)
      : this.#find(name);
    if (!board) throw new Error(`the board ${name} was not registered`);
    if (step.ok) {
      try {
        await this.#finish(board, origin);
      } catch (e) {
        // Stays `creating`: the next ask for the name finishes it. Nothing half-made is served.
        console.warn(`[board] ${name} is not finished: ${messageOf(e)}`);
        return { refused: "board_unfinished" };
      }
    }
    return { board: viewOf(board, origin), created };
  }

  /** What every call to the list starts with: a board whose making was cut short is finished, and the default board is there. */
  async settle(origin: string): Promise<void> {
    for (const board of this.#rows("creating")) {
      await this.#finish(board, origin).catch((e: unknown) =>
        console.warn(`[board] ${board.name} is not finished: ${messageOf(e)}`),
      );
    }
    const name = this.env.GATEWAY_DEFAULT_WORKSPACE?.toLowerCase() ?? "";
    if (!mayBeNamed(name)) return;
    await this.#ensureDefault(name, origin);
    // An opt-in that can fail without the list of boards being any less settled: it is tried again next time.
    await this.#narrowDefault(name, origin).catch((e: unknown) =>
      console.warn(
        `[board] the default board's start was not narrowed: ${messageOf(e)}`,
      ),
    );
  }

  /**
   * The board that exists from the first start (`GATEWAY_DEFAULT_WORKSPACE`, the workspace a fleet coordinates in), so an
   * agent's token, which can make no board, has one to write on. It belongs to nobody, so it starts with what a member may
   * do for every person, and with `manage` for the logins in `GATEWAY_DEFAULT_MANAGERS`. With none named nobody manages it
   * and its grants are fixed until the operator names some: an open grant of everything let any person lock everyone else
   * out of the fleet's board. A board that was made earlier is not changed here.
   */
  async #ensureDefault(name: string, origin: string): Promise<void> {
    if (this.#stateOf(name) !== "absent") return;
    if (!this.#managers().length) {
      console.warn(
        `[board] the default board ${name} is made with nobody to manage it: name logins in GATEWAY_DEFAULT_MANAGERS (gateway.defaultManagers) to change who may change its grants`,
      );
    }
    await this.#finish(this.#register(name, null, null), origin);
    this.#keep(DEFAULT_START, "new");
  }

  /**
   * `GATEWAY_NARROW_DEFAULT_BOARD=1`, an opt-in: a default board made before it started narrowed keeps the starting grant of
   * everyone doing everything, so, once, a starting grant nobody ever edited is narrowed to the member set and the managers
   * are named (the same as a board made now). One that was edited is left as it is. The answer is kept.
   */
  async #narrowDefault(name: string, origin: string): Promise<void> {
    const on = /^(1|true)$/i.test(
      this.env.GATEWAY_NARROW_DEFAULT_BOARD?.trim() ?? "",
    );
    if (!on || !this.has(name) || this.#kept(DEFAULT_START)) return;
    const managers = this.#managers();
    const { status, reason } = await this.env.BOARD.getByName(name).narrowStart(
      { name, origin },
      managers,
    );
    this.#keep(DEFAULT_START, status);
    const unmanaged =
      status === "narrowed" && !managers.length
        ? "; nobody is named in GATEWAY_DEFAULT_MANAGERS, so nobody manages it now"
        : "";
    console.warn(
      `[board] GATEWAY_NARROW_DEFAULT_BOARD: the default board ${name}: ${status}${reason ? ` (${reason})` : ""}${unmanaged}`,
    );
  }

  /** Asks a board's object to make itself ready, and marks it so. The default board has no creator: it is made for its managers. */
  async #finish({ name, creator }: BoardRow, origin: string): Promise<void> {
    await this.env.BOARD.getByName(name).setup(
      { name, origin },
      creator === null ? { managers: this.#managers() } : { creator },
    );
    if (transition(boardLifecycle, this.#stateOf(name), "finish").ok)
      rows(
        this.ctx.storage.sql,
        "UPDATE boards SET state = 'ready' WHERE name = ?",
        name,
      );
  }

  /** The logins that manage the default board; what is not a login is named in the log. */
  #managers(): string[] {
    const { logins, problems } = parseManagers(
      this.env.GATEWAY_DEFAULT_MANAGERS,
    );
    if (problems.length)
      console.warn(
        `[board] GATEWAY_DEFAULT_MANAGERS names ${problems.join(", ")}, which ${problems.length === 1 ? "is" : "are"} not a GitHub login: left out`,
      );
    return logins;
  }

  // ---- the tables ----

  #rows(state: BoardRow["state"]): BoardRow[] {
    return rows<BoardRow>(
      this.ctx.storage.sql,
      `SELECT ${COLUMNS} FROM boards WHERE state = ? ORDER BY name`,
      state,
    );
  }
  #find(name: string): BoardRow | null {
    return (
      rows<BoardRow>(
        this.ctx.storage.sql,
        `SELECT ${COLUMNS} FROM boards WHERE name = ?`,
        name,
      )[0] ?? null
    );
  }
  #findRemote(name: string): RemoteRow | null {
    return (
      rows<RemoteRow>(
        this.ctx.storage.sql,
        "SELECT * FROM remote_boards WHERE name = ?",
        name,
      )[0] ?? null
    );
  }
  #taken(name: string): boolean {
    return !!(this.#find(name) ?? this.#findRemote(name));
  }
  #stateOf(name: string): "absent" | BoardRow["state"] {
    return this.#find(name)?.state ?? "absent";
  }
  #register(
    name: string,
    creator: string | null,
    team: string | null,
  ): BoardRow {
    const board: BoardRow = {
      name,
      creator,
      created_at: new Date().toISOString(),
      state: "creating",
      team,
    };
    rows(
      this.ctx.storage.sql,
      `INSERT INTO boards (${COLUMNS}) VALUES (?, ?, ?, ?, ?)`,
      name,
      creator,
      board.created_at,
      board.state,
      team,
    );
    return board;
  }
  #kept(key: string): string | undefined {
    return rows<{ value: string }>(
      this.ctx.storage.sql,
      "SELECT value FROM registry_meta WHERE key = ?",
      key,
    )[0]?.value;
  }
  #keep(key: string, value: string): void {
    rows(
      this.ctx.storage.sql,
      "INSERT INTO registry_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }
}

const viewOf = (
  { name, creator, created_at, team }: BoardRow,
  origin: string,
): MadeBoard => ({
  name,
  url: `${origin}/b/${name}`,
  creator,
  createdAt: created_at,
  team,
});

const remoteViewOf = (
  { name, creator, created_at, team, hq, channel, can_write }: RemoteRow,
  origin: string,
): MadeBoard => ({
  name,
  url: `${origin}/b/${name}`,
  creator,
  createdAt: created_at,
  team,
  from: { hq, channel, write: can_write === 1 },
});
