// The web (redirect) sign-in inside the Auth object: Better Auth's start and callback (src/auth/web-auth.ts), the bridge
// that turns its short session into one of this gateway's tokens, and the sweep of what an abandoned sign-in leaves.
import { transition } from "@clankerlabs/common/core/lifecycle";
import type { Env } from "../shared/env.ts";
import { sha256 } from "../shared/encoding.ts";
import { errorAnswer, fail, json } from "../shared/http.ts";
import { readObject } from "../shared/json.ts";
import { row, rows } from "../shared/sql.ts";

import { agentLabel, webAdmit } from "./gates.ts";
import { mintForGithubToken } from "./mint.ts";
import { githubSettings, podSettings } from "./settings.ts";
import type { Mint, MintedToken } from "./tokens.ts";
import {
  buildWebAuth,
  callbackCookie,
  keepStateCookie,
  WEB_FORWARDED,
  WEB_PROVIDER,
  WEB_SESSION_SECONDS,
  type WebAuth,
} from "./web-auth.ts";
import { webSessionLifecycle } from "./web-session-lifecycle.ts";

const SESSION_MS = WEB_SESSION_SECONDS * 1000;
/** How long the answer to one GitHub callback is repeated to the browser it was made for. */
const REPEAT_MS = 30_000;
const noSession = () =>
  fail(401, "no_session", "no sign-in in progress; sign in again");

/** An answer that can be given more than once. */
interface Kept {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}
const answerFrom = ({ status, headers, body }: Kept): Response =>
  new Response(body || null, { status, headers });

type Dated = { at: string | null };

export class WebSignIn {
  readonly #ctx: DurableObjectState;
  readonly #env: Env;
  readonly #sql: SqlStorage;
  readonly #mint: (what: Mint) => Promise<MintedToken>;
  // The answers to GitHub callbacks being made or just given, in memory only.
  readonly #callbacks = new Map<string, Promise<Kept>>();
  #betterAuth: Promise<WebAuth | null> | null = null;

  constructor(
    ctx: DurableObjectState,
    env: Env,
    mint: (what: Mint) => Promise<MintedToken>,
  ) {
    this.#ctx = ctx;
    this.#env = env;
    this.#sql = ctx.storage.sql;
    this.#mint = mint;
  }

  /** Answers a browser's request the Worker sent on. */
  async fetch(request: Request, url: URL): Promise<Response> {
    const betterAuth = await this.#auth();
    if (!betterAuth)
      return fail(
        501,
        "web_flow_off",
        "this server has no web sign-in (GATEWAY_GITHUB_CLIENT_ID, GATEWAY_GITHUB_CLIENT_SECRET, GATEWAY_BROKER_SECRET)",
      );
    if (request.method === "POST" && url.pathname === "/auth/session")
      return this.#bridge(betterAuth, request);
    if (!WEB_FORWARDED.has(`${request.method} ${url.pathname}`))
      return fail(404, "not_found", "not found");
    return request.method === "GET"
      ? this.#callback(betterAuth, request, url)
      : betterAuth.handler(request);
  }

  // GitHub's callback, answered once however often the browser asks. A phone's browser can open the address GitHub sends
  // it to twice and drop the first request: the state and the code are good for one use, so the second request, the only
  // one the person sees, would be refused. A repeat of the same address with the same state cookie (so the same browser)
  // is given the first request's answer, while that is being made and for REPEAT_MS after.
  async #callback(
    betterAuth: WebAuth,
    request: Request,
    url: URL,
  ): Promise<Response> {
    const make = async (): Promise<Kept> => {
      const response = await betterAuth.handler(request);
      return {
        status: response.status,
        headers: keepStateCookie(response.headers),
        body: await response.text(),
      };
    };
    const cookie = callbackCookie(request);
    if (!cookie) return answerFrom(await make());
    const key = await sha256(`${cookie}\n${url.search}`);
    let answer = this.#callbacks.get(key);
    if (!answer) {
      answer = make();
      this.#callbacks.set(key, answer);
      const forget = () => void this.#callbacks.delete(key);
      // Kept going when the browser drops the request that began it. A crash is not an answer to repeat.
      this.#ctx.waitUntil(
        answer.then(() => void setTimeout(forget, REPEAT_MS), forget),
      );
    }
    return answerFrom(await answer);
  }

  // Better Auth, built on first use; null while the flow is off. A build that failed (a storage error at the first
  // request) is tried again by the next one.
  #auth(): Promise<WebAuth | null> {
    if (this.#betterAuth) return this.#betterAuth;
    const github = githubSettings(this.#env);
    const building = buildWebAuth({
      env: this.#env,
      sql: this.#sql,
      github,
      pod: podSettings(this.#env),
      admit: webAdmit(this.#env, github),
    });
    this.#betterAuth = building;
    building.catch(() => {
      if (this.#betterAuth === building) this.#betterAuth = null;
    });
    return building;
  }

  // Better Auth's session in, a gateway token out. The GitHub token Better Auth kept is checked once more (the same gates
  // as every sign-in), used for that and blanked; the session is deleted either way, so it is good for one exchange.
  async #bridge(betterAuth: WebAuth, request: Request): Promise<Response> {
    const session = await betterAuth.api
      .getSession({ headers: request.headers })
      .catch(() => null);
    if (!session) return noSession();
    // The claim: the session row goes in one statement, BEFORE anything else is awaited, so of any number of requests
    // presenting this session exactly one gets the row (src/auth/web-session-lifecycle.ts). The others are refused here
    // and touch nothing: the winner is still using the GitHub token.
    const taken = rows(
      this.#sql,
      'DELETE FROM "session" WHERE "id" = ? RETURNING "id"',
      session.session.id,
    );
    if (
      !transition(
        webSessionLifecycle,
        taken.length ? "pending" : "spent",
        "claim",
      ).ok
    )
      return noSession();
    const userId = session.user.id;
    try {
      const [account] = rows<{ accessToken: string | null }>(
        this.#sql,
        'SELECT "accessToken" FROM "account" WHERE "userId" = ? AND "providerId" = ?',
        userId,
        WEB_PROVIDER,
      );
      if (!account?.accessToken) return noSession();
      // An empty body is a person's own token.
      const { agent } = await readObject(request);
      return json(
        await mintForGithubToken(
          this.#env,
          account.accessToken,
          agentLabel(agent),
          this.#mint,
        ),
        201,
      );
    } catch (e) {
      return errorAnswer("session", e);
    } finally {
      rows(this.#sql, 'DELETE FROM "session" WHERE "userId" = ?', userId);
      rows(
        this.#sql,
        'UPDATE "account" SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL WHERE "userId" = ?',
        userId,
      );
      this.#forgetExpired(Date.now());
    }
  }

  // Better Auth's own tables hold ISO dates.
  #forgetExpired(now: number): void {
    const at = new Date(now).toISOString();
    rows(this.#sql, 'DELETE FROM "verification" WHERE "expiresAt" <= ?', at);
    rows(this.#sql, 'DELETE FROM "session" WHERE "expiresAt" <= ?', at);
  }

  // They are created on first use.
  #tablesExist(): boolean {
    return (
      row<{ n: number }>(
        this.#sql,
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'verification', 'account')",
      ).n === 3
    );
  }

  /** The first moment a session or verification expires, or an abandoned sign-in's GitHub token is due to go. */
  nextDue(): number | null {
    if (!this.#tablesExist()) return null;
    const expiries = [
      row<Dated>(this.#sql, 'SELECT MIN("expiresAt") AS at FROM "session"').at,
      row<Dated>(this.#sql, 'SELECT MIN("expiresAt") AS at FROM "verification"')
        .at,
    ];
    const due = expiries.flatMap((at) =>
      at === null ? [] : [Date.parse(at) + 1000],
    );
    // An account that still holds a GitHub token and has no session: it is blanked once it is a session's lifetime old.
    const held = row<Dated>(
      this.#sql,
      'SELECT MIN("updatedAt") AS at FROM "account" WHERE "accessToken" IS NOT NULL AND "userId" NOT IN (SELECT "userId" FROM "session")',
    ).at;
    if (held !== null) due.push(Date.parse(held) + SESSION_MS + 1000);
    return due.length ? Math.min(...due) : null;
  }

  // The bridge cleans up after a finished sign-in; this is the net for the ones that never reach it. An account written
  // less than a session's lifetime ago may be a sign-in whose callback is still being answered.
  sweep(now: number): void {
    if (!this.#tablesExist()) return;
    this.#forgetExpired(now);
    rows(
      this.#sql,
      'UPDATE "account" SET "accessToken" = NULL, "refreshToken" = NULL, "idToken" = NULL WHERE "updatedAt" <= ? AND ("accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL OR "idToken" IS NOT NULL) AND "userId" NOT IN (SELECT "userId" FROM "session")',
      new Date(now - SESSION_MS).toISOString(),
    );
  }
}
