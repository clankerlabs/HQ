// A workspace: what this server knows of a team's repositories and agents, one Durable Object for each, with its own
// SQLite database. It never runs git: agents run the CLI (packages/coordinator), which clones, fetches and fast-forwards the
// local checkouts to the heads known here, and publishes a new head after a push.
//
//   repositories  the list: name, address, branch and the current head
//   agents        every agent that sends heartbeats, with its state of each repository, its card, its log and what it ran
//   events        the log of all that, which agents and the app follow
//   hooks         the incoming hooks of the workspace's board
//   reviews       pushed ranges the workspace reviews
//
// Talking, asking and handing out work are the boards' (src/board/). A workspace may still hold tables of the chat an earlier
// version had; nothing reads or writes them.
//
// The Worker (src/index.ts) verifies the token on every request and states the principal it resolved in PRINCIPAL_HEADER,
// which it takes off anything a client sends; this object then refuses a request that names a different agent.
import { isObject } from "@clankerlabs/common/core/values";
import { DurableObject } from "cloudflare:workers";
import type { Env, Settings } from "../shared/env.ts";
import { BODY_MAX_BYTES } from "../shared/body.ts";
import { utf8 } from "../shared/encoding.ts";
import {
  errorAnswer,
  fail,
  json,
  Refused,
  refusal,
  text,
} from "../shared/http.ts";
import { type JsonObject, parseJson } from "../shared/json.ts";
import { LOGIN_RE } from "../shared/names.ts";
import { migrate } from "../shared/sql.ts";
import { Agents } from "./agents.ts";
import { EventLog } from "./event-log.ts";
import { Hooks } from "./hooks.ts";
import {
  type Actor,
  actorOf,
  type WorkspaceHost,
  type WorkspacePrincipal,
} from "./host.ts";
import { type Attachment, Readers } from "./readers.ts";
import { ReleaseChecks } from "./release-checks.ts";
import { Repositories } from "./repositories.ts";
import { Reviews } from "./reviews.ts";
import { WORKSPACE_MIGRATIONS } from "./migrations.ts";
import { type Snapshot, summaryOf } from "./summary.ts";

/** The verified caller, as `{login, agent}`: set by the Worker alone. */
export const PRINCIPAL_HEADER = "x-gateway-principal";

const LONG_POLL_MAX_MS = 25_000;

const settingMs = (value: string | undefined, fallback: number): number => {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : fallback;
};
const alarmMs = (env: Settings): number =>
  settingMs(env.GATEWAY_ALARM_MS, 60_000);

export class Workspace extends DurableObject<Env> {
  readonly #host: WorkspaceHost;
  readonly #agents: Agents;
  readonly #hooks: Hooks;
  readonly #readers: Readers;
  readonly #repositories: Repositories;
  readonly #reviews: Reviews;
  readonly #releaseChecks: ReleaseChecks;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, WORKSPACE_MIGRATIONS);
    const { sql } = ctx.storage;
    this.#host = {
      env,
      sql,
      log: new EventLog(sql, () => ctx.getWebSockets()),
      name: ctx.id.name ?? "",
    };
    this.#agents = new Agents(this.#host, {
      offlineMs: settingMs(env.GATEWAY_AGENT_OFFLINE_MS, 5 * 60_000),
      forgetMs: settingMs(env.GATEWAY_AGENT_FORGET_MS, 24 * 60 * 60_000),
    });
    this.#hooks = new Hooks(this.#host);
    this.#repositories = new Repositories(this.#host);
    this.#readers = new Readers(() => ctx.getWebSockets());
    this.#reviews = new Reviews(this.#host, this.#repositories, this.#readers);
    this.#releaseChecks = new ReleaseChecks(this.#host);
  }

  /** The release checks' address (src/integrations/release-checks.ts keeps it here). */
  get releaseChecks(): ReleaseChecks {
    return this.#releaseChecks;
  }

  /** `POST /hooks/:id/:secret`: the Worker found the secret's MAC to be ours, and hands on its hash and the body. */
  async takeHook(
    id: string,
    secretHash: string,
    body: string,
  ): Promise<Response> {
    try {
      return await (this.#releaseChecks.owns(id)
        ? this.#releaseChecks.ingest(secretHash, body)
        : this.#hooks.ingest(id, secretHash, body));
    } catch (e) {
      return errorAnswer("/hooks", e, refusal);
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const [area = "", ...path] = url.pathname.split("/").filter(Boolean);
    // The routes that answer a client of the open board protocol too.
    const answer = area === "hooks" || area === "reviews" ? refusal : fail;
    try {
      return await this.#route(request, url, area, path);
    } catch (e) {
      return errorAnswer(`/w/${area}`, e, answer);
    }
  }

  async #route(
    request: Request,
    url: URL,
    area: string,
    path: readonly string[],
  ): Promise<Response> {
    const { method } = request;
    const { searchParams: query } = url;
    const principal = parseJson(
      request.headers.get(PRINCIPAL_HEADER) ?? "null",
    ) as WorkspacePrincipal | null;
    const actor = (claimed: string | null = null): Actor =>
      actorOf(principal, claimed);
    switch (area) {
      case "repos":
        return this.#repositories.route(
          method,
          path,
          await bodyOf(request),
          actor,
        );
      case "agents": {
        const answer = await this.#agents.route(
          method,
          path,
          await bodyOf(request),
          url,
          actor,
        );
        if (path[1] === "heartbeat") await this.#arm();
        return answer;
      }
      case "hooks": {
        const body = await bodyOf(request);
        const claimed = query.get("as") ?? body.as;
        return this.#hooks.route(
          method,
          path,
          body,
          actor(typeof claimed === "string" ? claimed : null),
          url,
        );
      }
      case "reviews":
        return this.#reviews.route(
          method,
          path,
          await bodyOf(request),
          actor(query.get("as")),
          query,
        );
    }
    if (method === "GET" && !path.length) {
      switch (area) {
        case "":
          return json(this.#snapshot());
        case "summary":
          return text(summaryOf(this.#snapshot()));
        case "events":
          return this.#events(query);
        case "activity":
          return this.#feed(query);
        case "overview":
          return this.#agents.overview(query);
        case "peers":
          return this.#agents.peers(
            principal?.agent ?? query.get("agent") ?? "",
            query.get("repo"),
          );
        case "ws":
          return this.#openSocket(request, actor(query.get("agent")));
      }
    }
    throw new Refused(404, "not_found", "no such route of a workspace");
  }

  #snapshot(): Snapshot {
    return {
      workspace: this.#host.name,
      now: Date.now(),
      seq: this.#host.log.latest(),
      repos: this.#repositories.list(),
      agents: this.#agents.list(),
    };
  }

  async #events(query: URLSearchParams): Promise<Response> {
    const { log } = this.#host;
    const since = Math.max(0, Number(query.get("since")) || 0);
    const wait = Math.min(
      LONG_POLL_MAX_MS,
      Math.max(0, Number(query.get("wait")) || 0),
    );
    const events = await log.after(
      since,
      (query.get("types") ?? "").split(",").filter(Boolean),
      wait,
    );
    return json({
      events,
      seq: events.at(-1)?.seq ?? Math.max(since, log.latest()),
    });
  }

  /** The workspace's feed, newest first, paged backwards with `before`. */
  #feed(query: URLSearchParams): Response {
    const by = query.get("by")?.toLowerCase() || null;
    if (by && !LOGIN_RE.test(by))
      throw new Refused(400, "bad_by", "by is a person's login");
    return json(
      this.#host.log.feed({
        before: Number(query.get("before")) || Number.MAX_SAFE_INTEGER,
        limit: Math.min(200, Math.max(1, Number(query.get("limit")) || 50)),
        types: query.get("types")?.split(",") ?? null,
        run: query.get("run") || null,
        by,
      }),
    );
  }

  // ---- who is still here ---------------------------------------------------------------------

  async #arm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + alarmMs(this.env));
  }

  override async alarm(): Promise<void> {
    if (this.#agents.sweep())
      await this.ctx.storage.setAlarm(Date.now() + alarmMs(this.env));
  }

  // ---- sockets, which sleep with the object ------------------------------------------------------

  #openSocket(request: Request, { id, login }: Actor): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      throw new Refused(426, "upgrade_required", "websocket upgrade required");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ agent: id, login } satisfies Attachment);
    server.send(
      JSON.stringify({
        kind: "hello",
        seq: this.#host.log.latest(),
        now: Date.now(),
      }),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(
    socket: WebSocket,
    raw: string | ArrayBuffer,
  ): Promise<void> {
    try {
      // Bounded like a request's body, before it is parsed.
      if (
        (typeof raw === "string" ? utf8(raw).length : raw.byteLength) >
        BODY_MAX_BYTES
      )
        throw new Refused(
          413,
          "too_large",
          `a message is at most ${BODY_MAX_BYTES} bytes`,
        );
      const message = parseJson(
        typeof raw === "string" ? raw : new TextDecoder().decode(raw),
      );
      if (!isObject(message))
        throw new Refused(400, "bad_json", "invalid json");
      socket.send(JSON.stringify(await this.#answer(socket, message)));
    } catch (e) {
      if (!(e instanceof Refused))
        console.error(
          JSON.stringify({
            gateway: "internal",
            where: "/w/ws",
            error: String(e).slice(0, 500),
          }),
        );
      const { code, message } =
        e instanceof Refused
          ? e
          : { code: "internal", message: "internal error" };
      socket.send(JSON.stringify({ kind: "error", code, error: message }));
    }
  }

  /** The runtime leaves a sleeping socket's close to its object: unanswered, the connection stays open. */
  override webSocketClose(socket: WebSocket): void {
    this.#readers.leave(socket);
    socket.close(1000, "bye");
  }

  async #answer(socket: WebSocket, message: JsonObject): Promise<object> {
    const bound = socket.deserializeAttachment() as Attachment;
    const { log } = this.#host;
    // A signed-in socket acts as its token's agent; on an open server each message says who.
    const actor = (): string =>
      actorOf(
        bound.login === null
          ? null
          : { login: bound.login, agent: bound.agent },
        String(message.agent),
      ).id;
    switch (
      typeof message.agent === "string" ||
      (message.type !== "hello" && message.type !== "heartbeat")
        ? message.type
        : null
    ) {
      case "ping":
        this.#readers.hear(socket);
        return { kind: "pong", seq: log.latest(), now: Date.now() };
      case "reading":
        this.#readers.read(socket, message, (id) => this.#reviews.has(id));
        return { kind: "ack", seq: log.latest() };
      case "snapshot":
        return { kind: "snapshot", ...this.#snapshot() };
      case "hello":
        return { kind: "ack", agent: actor(), seq: log.latest() };
      case "heartbeat": {
        const beat = this.#agents.heartbeat(actor(), message);
        await this.#arm();
        return { kind: "ack", ...beat };
      }
      default:
        throw new Refused(400, "bad_message", "unknown message type");
    }
  }
}

/** The body of a request that changes something: an object, or an empty one when it sent none. */
async function bodyOf(request: Request): Promise<JsonObject> {
  if (request.method === "GET" || request.method === "HEAD") return {};
  const raw = await request.text();
  if (!raw) return {};
  const body = parseJson(raw);
  if (body === null) throw new Refused(400, "bad_json", "body must be JSON");
  return isObject(body) ? body : {};
}
