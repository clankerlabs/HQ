// The coordinator client: everything the CLI and the MCP server do against a server and a workspace directory, as
// functions that return data and throw on failure. No process exits, no printing; `log` gets progress lines.
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { readRepoStatus, type RepoStatus } from "../repositories/checkout.ts";
import { savedCredential, tokenFor } from "./credentials.ts";
import { isLoopback, parseBoardAddress } from "./gateways.ts";
import { GatewayError, cancellation, pathSegment, timedFetch } from "./http.ts";
import {
  PersonRefused,
  defaultAgent,
  isAgentIdentity,
  openName,
} from "./identity.ts";
import { repoNameProblem } from "../repositories/repo-spec.ts";
import { RepositorySync, type SyncReport } from "../repositories/sync.ts";
import type {
  Answer,
  Attachment,
  Bytes,
  MintedToken,
  Refusal,
  SignInConfig,
  Thread,
  WorkspaceEvents,
  WorkspaceState,
} from "./wire.ts";

/** A board of the server, as its list says it. */
export interface ListedBoard {
  name: string;
  createdAt: string;
  /** It is a channel of another company's HQ. */
  from?: object;
}

export interface ClientOptions {
  server: string;
  workspace: string;
  /** The agent to act as; empty: the token's, or `<user>@<host>` on an open server. */
  agent: string;
  /** Where the repositories are checked out. */
  root: string;
  token: string;
  /** Named on the heads this client publishes. */
  session: string;
  /**
   * "agent" when what runs this client is an agent's tool (the pod's wrapper and the agent runner set
   * GATEWAY_ROLE=agent): the client then acts only under an agent's identity, never a person's.
   */
  role: "" | "agent";
  task?: string;
  /** The board; empty: GATEWAY_BOARD, else the workspace's name. */
  board?: string;
}

/**
 * Client settings from the environment: GATEWAY_SERVER, GATEWAY_WORKSPACE, GATEWAY_AGENT, GATEWAY_ROOT,
 * GATEWAY_TOKEN (else the token `hq login` saved for the server), GATEWAY_SESSION, GATEWAY_ROLE.
 */
export function clientOptions(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): ClientOptions {
  const server = env.GATEWAY_SERVER || "http://127.0.0.1:9876";
  return {
    server,
    workspace: env.GATEWAY_WORKSPACE || "default",
    agent: env.GATEWAY_AGENT || "",
    root: env.GATEWAY_ROOT || cwd,
    token: env.GATEWAY_TOKEN || savedCredential(server, env)?.token || "",
    session: env.GATEWAY_SESSION || "",
    role: env.GATEWAY_ROLE === "agent" ? "agent" : "",
  };
}

/** One call to a board: its answer's JSON. Throws a GatewayError with the board's own words. */
export type BoardCall = <T = unknown>(
  method: string,
  route: string,
  body?: unknown,
) => Promise<T>;

/** A board named by its address, and the calls to it. */
export interface ScopedBoard {
  server: string;
  boardName: string;
  board: BoardCall;
}

export type Client = ReturnType<typeof createClient>;

function hasLoopbackHost(origin: string): boolean {
  try {
    return isLoopback(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/** A board's refusal, whose words are in an `error` object. */
function boardRefusal(r: Answer): GatewayError {
  const e = (r.data as Refusal | null)?.error;
  if (typeof e !== "object" || !e) return new GatewayError(r.status, r.data);
  return new GatewayError(r.status, {
    code: e.code,
    detail: e.message,
    error: e.message,
    hint: e.hint,
  });
}

/** What is asked of a path, as a query; what is absent, empty or false is left out. */
export function queryOf(
  params: Record<string, string | number | boolean | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params))
    if (value !== undefined && value !== "" && value !== false)
      query.set(name, value === true ? "1" : String(value));
  const text = query.toString();
  return text && `?${text}`;
}

/** How long a file may take, either way. */
const FILE_TIMEOUT_MS = 5 * 60_000;

export function createClient(
  options: ClientOptions,
  { log = () => {} }: { log?: (line: string) => void } = {},
) {
  const o = { ...options, root: path.resolve(options.root) };
  const origin = o.server.replace(/\/+$/, "");
  const base = `${origin}/w/${encodeURIComponent(o.workspace)}`;

  // ---- who this client is ----

  async function agentId(): Promise<string> {
    o.agent ||= o.token ? await tokenIdentity() : defaultAgent();
    return o.agent;
  }

  /** Who a server says a token is. */
  async function identityOn(server: string, token: string): Promise<string> {
    const r = await request<{ agent: string }>(
      `${server}/auth/whoami`,
      "GET",
      undefined,
      token,
      true,
    );
    return accepted(r).agent;
  }
  const tokenIdentity = () => identityOn(origin, o.token);

  /** Who the token says it is (whatever GATEWAY_AGENT claims), else the name an open server is given. */
  const identity = () => (o.token ? tokenIdentity() : agentId());

  /** An agent's tool acts as an agent or not at all: refuses a person's identity. */
  async function requireAgent(): Promise<string> {
    const id = await identity();
    if (!isAgentIdentity(id)) throw new PersonRefused(id);
    return id;
  }

  // Asked once, before the first call that uses the identity, and outside any one call's cancellation: the answer
  // is kept for every later call. A person's identity is a standing refusal and stays; a failure to ask (the server
  // is down, the sign-in ran out) is asked again by the next call.
  let asAgent: Promise<string> | null = null;
  async function guard(): Promise<void> {
    if (o.role !== "agent") return;
    const asked = (asAgent ??= cancellation.exit(requireAgent));
    try {
      await asked;
    } catch (e) {
      if (!(e instanceof PersonRefused) && asAgent === asked) asAgent = null;
      throw e;
    }
  }

  // ---- requests ----

  /**
   * `secret`: the bearer is a token (this client's, or one saved for another gateway), not the name an open
   * server takes as its bearer; a token is sent over https only, or over http to this machine.
   */
  async function request<T = unknown>(
    url: string,
    method: string,
    body: unknown,
    bearer: string,
    secret: boolean,
  ): Promise<Answer<T>> {
    const res = await timedFetch(url, {
      method,
      headers: {
        accept: "application/json",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      secret,
      // A call its caller cancelled ends here, a long poll included (see `cancellation`).
      signal: cancellation.getStore(),
    });
    const isJson = (res.headers.get("content-type") ?? "").includes("json");
    const data = (await (isJson ? res.json() : res.text())) as T;
    return { ok: res.ok, status: res.status, data };
  }

  function accepted<T>(r: Answer<T>): T {
    if (!r.ok) throw new GatewayError(r.status, r.data);
    return r.data;
  }

  /** A call to the gateway itself, as whoever this client is. */
  async function gatewayCall<T = unknown>(
    method: string,
    route: string,
    body?: unknown,
  ): Promise<T> {
    await guard();
    return accepted(
      await request<T>(origin + route, method, body, o.token, !!o.token),
    );
  }

  /** A call to the workspace: its answer, a refusal included. */
  async function api<T = unknown>(
    method: string,
    route: string,
    body?: unknown,
  ): Promise<Answer<T>> {
    await guard();
    return request<T>(base + route, method, body, o.token, !!o.token);
  }

  /** A call to the workspace: its answer's data. Throws a GatewayError. */
  const call = async <T = unknown>(
    method: string,
    route: string,
    body?: unknown,
  ): Promise<T> => accepted(await api<T>(method, route, body));

  // ---- boards ----

  const boardName = () =>
    (o.board || process.env.GATEWAY_BOARD || o.workspace).toLowerCase();
  const boardUrl = (server: string, name: string) =>
    `${server}/b/${encodeURIComponent(name)}`;
  /** On an open server the bearer is the caller's name. */
  const boardBearer = async () => o.token || openName(await agentId());

  const callOwnBoard =
    (name: () => string): BoardCall =>
    async <T>(method: string, route: string, body?: unknown) => {
      await guard();
      const r = await request<T>(
        boardUrl(origin, name()) + route,
        method,
        body,
        await boardBearer(),
        !!o.token,
      );
      if (!r.ok) throw boardRefusal(r);
      return r.data;
    };
  const board = callOwnBoard(boardName);

  /**
   * The board an address names (a name of this gateway, `name@https://host`, or `https://host/b/name`): the same
   * calls as `board`, aimed at the gateway the address names. Another gateway is spoken to with the login saved
   * for IT (`hq login --server <it>`) and nothing else: this client's own token never leaves its own gateway. An
   * agent's tool (`agentOnly`, or GATEWAY_ROLE=agent) acts there only as an agent.
   */
  function forBoard(
    address: string,
    { agentOnly = false }: { agentOnly?: boolean } = {},
  ): ScopedBoard {
    const at = parseBoardAddress(address, { server: origin });
    if (at.home)
      return {
        server: origin,
        boardName: at.board,
        board: callOwnBoard(() => at.board),
      };
    const { server } = at;
    const asAgentOnly = agentOnly || o.role === "agent";
    let identityThere: string | null = null;
    return {
      server,
      boardName: at.board,
      async board<T>(method: string, route: string, body?: unknown) {
        const token = tokenFor(server);
        if (asAgentOnly) {
          if (!token)
            throw new Error(
              `this tool acts on ${server} as an agent, and holds no agent token for it`,
            );
          identityThere ??= await identityOn(server, token);
          if (!isAgentIdentity(identityThere))
            throw new PersonRefused(identityThere);
        }
        const r = await request<T>(
          boardUrl(server, at.board) + route,
          method,
          body,
          token || openName(o.agent),
          !!token,
        );
        if (r.ok) return r.data;
        if (!token && (r.status === 401 || r.status === 403))
          throw new Error(
            `${server} did not accept this machine: sign in to it first with \`hq login --server ${server}\``,
          );
        throw boardRefusal(r);
      },
    };
  }

  /** The raw bytes of a path of the board (an attachment). */
  async function boardBytes(route: string): Promise<Bytes> {
    await guard();
    const res = await timedFetch(boardUrl(origin, boardName()) + route, {
      headers: { authorization: `Bearer ${await boardBearer()}` },
      secret: !!o.token,
      timeoutMs: FILE_TIMEOUT_MS,
    });
    return {
      ok: res.ok,
      status: res.status,
      type: res.headers.get("content-type") ?? "",
      bytes: Buffer.from(await res.arrayBuffer()),
    };
  }

  /** Gives the board a file, for a message of this client to carry. */
  async function uploadFile({
    name,
    type,
    bytes,
  }: {
    name: string;
    type: string;
    bytes: Buffer;
  }): Promise<Attachment> {
    await guard();
    const res = await timedFetch(
      `${boardUrl(origin, boardName())}/attachments`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${await boardBearer()}`,
          "content-type": type,
          "x-board-filename": encodeURIComponent(name),
        },
        body: new Uint8Array(bytes),
        secret: !!o.token,
        timeoutMs: FILE_TIMEOUT_MS,
      },
    );
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) throw boardRefusal({ ok: false, status: res.status, data });
    return (data as { attachment: Attachment }).attachment;
  }

  // ---- the workspace's repositories ----

  const state = () => call<WorkspaceState>("GET", "/");
  const ownPath = async () => `/agents/${encodeURIComponent(await agentId())}`;

  /** Says this client is alive, and where its checkouts stand when it knows. `program`: what runs it. */
  const heartbeat = async (
    repos?: SyncReport,
    program = "gateway",
  ): Promise<Answer> =>
    api("POST", `${await ownPath()}/heartbeat`, {
      info: {
        root: o.root,
        host: hostname(),
        pid: process.pid,
        client: program,
        task: o.task || undefined,
        session: o.session || undefined,
      },
      repos,
    });

  const sync = new RepositorySync(
    o.root,
    {
      // A folder is an address only on a server of this machine (a local one, the tests): the list a remote
      // server holds is data someone else wrote, and git must never read it as an option.
      local: hasLoopbackHost(origin),
      state,
      heartbeat,
      postHead: async (repo, { force, ...head }) => {
        const agent = await agentId();
        return api("POST", `/repos/${pathSegment(repo)}/head`, {
          ...head,
          agent,
          provenance: o.session ? { session: o.session, agent } : undefined,
          ...(force ? { force } : {}),
        });
      },
    },
    log,
  );

  /** Every workspace repository checked out under `dir`, read only (readRepoStatus). */
  async function repoStatus(
    dir = o.root,
    opts: { ownBranch?: string } = {},
  ): Promise<Record<string, RepoStatus>> {
    const { repos } = await state();
    const read = repos
      // A name that is not a folder name is not read: no path is built from it.
      .filter((repo) => !repoNameProblem(repo.name))
      .map((repo) => ({ repo, checkout: path.join(dir, repo.name) }))
      .filter(({ checkout }) => existsSync(checkout))
      .map(
        async ({ repo, checkout }) =>
          [repo.name, await readRepoStatus(checkout, repo, opts)] as const,
      );
    return Object.fromEntries(await Promise.all(read));
  }

  /** On an open server the caller is who it says (`as`); with a token the token says. */
  const asCaller = async () =>
    o.token ? "" : queryOf({ as: await agentId() });

  /**
   * Hands one's own agent the code its sign-in asked for on the board (apps/gateway/src/workspace/agent-login.ts).
   * The code is kept for the agent that asked (the author of the asking message), not for every agent of the owner.
   */
  async function submitAgentLogin(ask: string, secret: string) {
    const asking = await board<Thread>(
      "GET",
      `/messages/${pathSegment(ask)}`,
    ).catch(() => null);
    // A reply's id answers with its thread: the asking message is the one with this id.
    const by = [asking?.message, ...(asking?.replies ?? [])].find(
      (m) => m?.id === ask,
    )?.by;
    const login = (by?.principal ?? "").replace(/^gateway:user:/, "");
    const who =
      login && by?.profile
        ? `${login}.${by.profile}`
        : (await agentId()).split(".")[0];
    return call(
      "POST",
      `/agents/${pathSegment(who)}/login${await asCaller()}`,
      { ask, secret },
    );
  }

  return {
    options: o,
    /** The boards of the server this identity may use. */
    boards: async (): Promise<ListedBoard[]> => {
      await guard();
      const r = await request<{
        boards: ListedBoard[];
      }>(`${origin}/b`, "GET", undefined, await boardBearer(), !!o.token);
      return accepted(r).boards;
    },
    api,
    call,
    agentId,
    identity,
    requireAgent,

    // The way in (the sign-in config, the exchange, whoami) acts as nobody yet, so it is not held to an agent's identity.
    authConfig: async () =>
      accepted(
        await request<SignInConfig>(
          `${origin}/auth/config`,
          "GET",
          undefined,
          o.token,
          !!o.token,
        ),
      ),
    /** Exchanges a GitHub token for a gateway token. The GitHub token is not kept, and goes over https only. */
    exchangeGithubToken: async (github_token: string) =>
      accepted(
        await request<MintedToken>(
          `${origin}/auth/token`,
          "POST",
          { github_token },
          "",
          true,
        ),
      ),
    whoami: async () =>
      accepted(
        await request(
          `${origin}/auth/whoami`,
          "GET",
          undefined,
          o.token,
          !!o.token,
        ),
      ),
    agentToken: (agent: string, ttlDays: number) =>
      gatewayCall("POST", "/auth/agent-token", {
        agent,
        ttl_days: ttlDays || undefined,
      }),
    listTokens: () => gatewayCall<unknown[]>("GET", "/auth/tokens"),
    revokeToken: (id: string) =>
      gatewayCall("DELETE", `/auth/tokens/${pathSegment(id)}`),
    /** The kill switch: every token of the person's agents on this gateway. The gateway refuses an agent's call. */
    revokeAgentTokens: () => gatewayCall("DELETE", "/auth/tokens"),
    submitAgentLogin,
    heartbeat,

    syncOnce: () => sync.syncOnce(),
    publish: (names?: string[], opts?: { force?: boolean }) =>
      sync.publish(names, opts),
    repoStatus,

    board,
    forBoard,
    boardBytes,
    uploadFile,
    boardName,

    state,
    summary: () => call<string>("GET", "/summary"),
    addRepo: (name: string, url: string, branch: string) =>
      call("PUT", `/repos/${pathSegment(name)}`, { url, branch }),
    removeRepo: (name: string) => call("DELETE", `/repos/${pathSegment(name)}`),
    peers: async (repo: string) =>
      call("GET", `/peers${queryOf({ agent: await agentId(), repo })}`),
    events: ({
      since = 0,
      wait = 0,
      types = [],
    }: { since?: number; wait?: number; types?: string[] } = {}) =>
      call<WorkspaceEvents>(
        "GET",
        `/events${queryOf({ since, wait: wait || undefined, types: types.join(",") })}`,
      ),
    leave: async () => call("DELETE", await ownPath()),

    /** Incoming hooks: a person lets an app post into one channel of the workspace's board. */
    createHook: async (hook: { channel: string; name: string }) =>
      call("POST", `/hooks${queryOf({ as: await agentId() })}`, hook),
    listHooks: async () =>
      call<{ hooks: unknown[] }>(
        "GET",
        `/hooks${queryOf({ as: await agentId() })}`,
      ),
    revokeHook: async (id: string) =>
      call(
        "DELETE",
        `/hooks/${pathSegment(id)}${queryOf({ as: await agentId() })}`,
      ),

    /**
     * The socket's address. A signed-in client asks for a single-use ticket first (a token never goes in a URL),
     * so every connection, a reconnect included, asks again.
     */
    wsUrl: async () => {
      const ticket = o.token
        ? (
            await gatewayCall<{ ticket: string }>("POST", "/auth/ws-ticket", {
              workspace: o.workspace,
            })
          ).ticket
        : undefined;
      const query = queryOf({ agent: await agentId(), ticket });
      return `${base.replace(/^http/, "ws")}/ws${query}`;
    },
  };
}
