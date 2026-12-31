// Incoming hooks: a linked app posts into ONE channel of the workspace's board.
//
//   POST   /w/:ws/hooks        {channel, name}  a person who may post in that channel makes a hook: 201 {id, name, channel,
//                              url}. The URL, secret included, is shown ONCE
//   GET    /w/:ws/hooks        the hooks you made (never a secret)
//   DELETE /w/:ws/hooks/:id    revoke one of yours
//   POST   /hooks/:id/:secret  PUBLIC, no other credential: {text, title?, status?, url?, source?} -> 201 {id}; the message
//                              is a post on the board by `hook-<name>`, a profile of the person who made the hook
//
// What a hook may do is what its maker may do: each post is made as a profile of theirs, and the board judges it as it
// judges them. A hook can post into its one channel and read nothing. An unknown id, a revoked hook, a wrong secret, a
// maker who is no longer admitted and a channel that is gone are the same 404.
//
// The Worker checks the secret's MAC before it names this object (src/workspace/hook-secret.ts) and hands on only the
// secret's hash; what is stored and compared here is that hash, which is what makes a hook revocable.
import { isObject } from "@clankerlabs/common/core/values";
import { plainText } from "../shared/text.ts";
import { accessStillOk } from "../auth/access.ts";
import { authStore } from "../auth/client.ts";
import { githubSettings, publicOrigin } from "../auth/settings.ts";
import { askBoardAs, postingIn } from "../board/call.ts";
import type { Env } from "../shared/env.ts";
import { sameHex, sha256 } from "../shared/encoding.ts";
import { json, Refused, refusal } from "../shared/http.ts";
import {
  at,
  type JsonObject,
  parseJson,
  readJson,
  string,
} from "../shared/json.ts";
import { CHANNEL_NAME, LOGIN_RE } from "../shared/names.ts";
import { row, rows } from "../shared/sql.ts";
import { mintHookSecret, newHookId } from "./hook-secret.ts";
import type { Actor, WorkspaceHost } from "./host.ts";
import { givePlaceBack, secondsLeft, takePlace } from "./rate-window.ts";

/** Posts per hook in a minute. */
export const HOOK_RATE_MAX = 30;
const HOOKS_PER_CHANNEL = 20;
const HOOK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/;
const STATUSES: readonly string[] = [
  "running",
  "succeeded",
  "failed",
  "cancelled",
];
/** Compared against when there is no hook, so that an unknown id costs what a wrong secret does. */
const NO_HASH = "0".repeat(64);

type HookRow = {
  id: string;
  name: string;
  conversation: string;
  created_by: string;
  secret_hash: string;
  created_at: number;
  last_used_at: number | null;
  win_start: number;
  win_count: number;
};

/** The one answer to every way a hook's address can be wrong. */
export const hookNotFound = (): Response =>
  refusal(404, "not_found", "not found");
const notHere = (): Refused => new Refused(404, "not_found", "no such hook");
const tooMany = (): Refused =>
  new Refused(
    409,
    "too_many",
    `a channel has at most ${HOOKS_PER_CHANNEL} hooks`,
  );

/** Does this address's secret hash to what is kept? In constant time, whether or not anything is. */
export const hashMatches = (kept: string | undefined, given: string): boolean =>
  sameHex(kept ?? NO_HASH, given);

/** Is the person who made an address still admitted under every gate? Always, on a server without sign-in. */
export async function makerAdmitted(env: Env, login: string): Promise<boolean> {
  const github = githubSettings(env);
  if (github.mode !== "github") return true;
  const person = await authStore(env)
    .people.byLogin(login)
    .catch(() => null);
  return !!person && (await accessStillOk(env, github, person)).ok;
}

/** A name in it mentions nobody: a hook sets no agent off. */
const quiet = (text: string): string => text.replace(/@/g, "@\u200b");

interface Post {
  readonly text: string;
  readonly title: string;
  readonly source: string;
  readonly url: string;
  readonly status: string;
}

function postOf(raw: string): Post {
  const body = parseJson(raw);
  if (body === null && raw.trim() !== "null")
    throw new Refused(400, "bad_json", "body must be JSON");
  if (!isObject(body))
    throw new Refused(
      400,
      "bad_request",
      "body is an object: {text, title?, status?, url?, source?}",
    );
  const field = (name: keyof Post, max: number): string => {
    const value = body[name] ?? "";
    if (typeof value !== "string")
      throw new Refused(400, `bad_${name}`, `${name} is a string`);
    const text = plainText(value).trim();
    if (text.length > max)
      throw new Refused(
        400,
        `bad_${name}`,
        `${name} is at most ${max} characters`,
      );
    return text;
  };
  const post = {
    text: field("text", 4000),
    title: field("title", 200),
    source: field("source", 60),
    url: field("url", 500),
    status: field("status", 60),
  };
  if (!post.text) throw new Refused(400, "bad_text", "text is required");
  if (post.url && !isPublicLink(post.url))
    throw new Refused(
      400,
      "bad_url",
      "url is an https URL without credentials",
    );
  if (post.status && !STATUSES.includes(post.status))
    throw new Refused(
      400,
      "bad_status",
      "status is running, succeeded, failed or cancelled",
    );
  return post;
}

/** An https address without credentials. */
export function isPublicLink(text: string): boolean {
  const url = URL.parse(text);
  return (
    !!url &&
    url.protocol === "https:" &&
    !!url.hostname &&
    !url.username &&
    !url.password &&
    !/\s/.test(text)
  );
}

export class Hooks {
  readonly #host: WorkspaceHost;
  constructor(host: WorkspaceHost) {
    this.#host = host;
  }

  async route(
    method: string,
    path: readonly string[],
    body: JsonObject,
    actor: Actor,
    url: URL,
  ): Promise<Response> {
    if (!actor.id)
      throw new Refused(
        401,
        "unauthorized",
        "hooks need an identity: sign in, or pass ?as=<id> on an open server",
      );
    const [id] = path;
    if (id === undefined && method === "POST")
      return this.#create(body, actor.id, publicOrigin(this.#host.env, url));
    if (id === undefined && method === "GET") return this.#list(actor.id);
    if (id !== undefined && path.length === 1 && method === "DELETE")
      return this.#revoke(id, actor.id);
    throw new Refused(404, "not_found", "no such hook route");
  }

  #find(id: string): HookRow | null {
    return (
      rows<HookRow>(
        this.#host.sql,
        "SELECT * FROM hooks WHERE id = ?",
        id,
      )[0] ?? null
    );
  }

  async #create(
    body: JsonObject,
    maker: string,
    origin: string,
  ): Promise<Response> {
    const { env, sql, name: workspace } = this.#host;
    const name = string(body.name).trim();
    if (!HOOK_NAME_RE.test(name))
      throw new Refused(
        400,
        "bad_name",
        "a hook name is letters, digits, spaces, - and _, up to 60",
      );
    if (!LOGIN_RE.test(maker))
      throw new Refused(
        403,
        "person_only",
        "a hook is made by a person: its posts are theirs to answer for",
      );
    const channel = string(body.channel).replace(/^#/, "");
    if (!CHANNEL_NAME.test(channel))
      throw new Refused(
        400,
        "bad_channel",
        "channel is a channel of the board, such as deploys or ops/alerts",
      );
    const board = askBoardAs(env, { login: maker, label: null }, workspace);
    if (!board)
      throw new Refused(
        501,
        "board_unavailable",
        "this server runs no board for this workspace to post on",
      );
    const posting = await postingIn(board, channel);
    if (posting === "missing")
      throw new Refused(404, "not_found", "no such channel for you");
    if (posting === "refused")
      throw new Refused(403, "not_allowed", "no such channel for you");
    if (!env.GATEWAY_BROKER_SECRET)
      throw new Refused(
        501,
        "no_key",
        "this gateway holds no broker secret (GATEWAY_BROKER_SECRET), so it cannot sign hook URLs",
      );
    const id = newHookId(workspace);
    const secret = await mintHookSecret(env, id);
    const secretHash = await sha256(secret);
    const { n } = row<{ n: number }>(
      sql,
      "SELECT COUNT(*) AS n FROM hooks WHERE conversation = ?",
      channel,
    );
    if (n >= HOOKS_PER_CHANNEL) throw tooMany();
    rows(
      sql,
      "INSERT INTO hooks (id, name, conversation, created_by, secret_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      name,
      channel,
      maker,
      secretHash,
      Date.now(),
    );
    return json(
      { id, name, channel, url: `${origin}/hooks/${id}/${secret}` },
      201,
    );
  }

  #list(maker: string): Response {
    const found = rows<HookRow>(
      this.#host.sql,
      "SELECT * FROM hooks WHERE created_by = ? ORDER BY created_at, id",
      maker,
    );
    return json({
      hooks: found.map((h) => ({
        id: h.id,
        name: h.name,
        channel: h.conversation,
        createdAt: h.created_at,
        lastUsedAt: h.last_used_at,
      })),
    });
  }

  #revoke(id: string, maker: string): Response {
    // Someone else's hook is not there, as far as this caller may know.
    if (this.#find(id)?.created_by !== maker) throw notHere();
    rows(this.#host.sql, "DELETE FROM hooks WHERE id = ?", id);
    return json({ ok: true, id });
  }

  /** One post of a linked app: `raw` is its body, already bounded, and the address's MAC was found to be ours. */
  async ingest(id: string, secretHash: string, raw: string): Promise<Response> {
    const { env, name: workspace, sql } = this.#host;
    const hook = this.#find(id);
    const matches = hashMatches(hook?.secret_hash, secretHash);
    // A hook made before boards names a conversation of the old chat, which is no channel: gone.
    if (
      !hook ||
      !matches ||
      !CHANNEL_NAME.test(hook.conversation) ||
      !LOGIN_RE.test(hook.created_by)
    )
      return hookNotFound();
    const board = askBoardAs(
      env,
      { login: hook.created_by, label: `hook-${hook.name}` },
      workspace,
    );
    if (!board || !(await makerAdmitted(env, hook.created_by)))
      return hookNotFound();
    const post = postOf(raw);

    // Counted after the secret is right, so a stranger cannot use up a hook's budget; given back when nothing was posted.
    const now = Date.now();
    const windowStart = takePlace(sql, "hooks", id, HOOK_RATE_MAX, now);
    if (windowStart === null) {
      const current = this.#find(id);
      if (!current) return hookNotFound(); // revoked while this request was being read
      return refusal(
        429,
        "slow_down",
        `at most ${HOOK_RATE_MAX} posts a minute`,
        {},
        { "retry-after": String(secondsLeft(current.win_start, now)) },
      );
    }
    const heading = [post.title, post.status, post.url]
      .filter(Boolean)
      .join(" - ");
    const labels = {
      hook: id.slice(id.indexOf("~") + 1),
      ...(post.status ? { status: post.status } : {}),
      ...(post.source ? { source: post.source } : {}),
    };
    const giveBack = (): void => givePlaceBack(sql, "hooks", id, windowStart);
    let posted: Response;
    try {
      posted = await board("POST", "/messages", {
        channel: hook.conversation,
        text: quiet(heading ? `${heading}\n${post.text}` : post.text),
        labels,
      });
    } catch (e) {
      giveBack();
      throw e;
    }
    if (!posted.ok) {
      await posted.body?.cancel();
      giveBack();
      // Its maker may no longer post there, or the board is gone: to the sender, a hook that is not there.
      return [401, 403, 404].includes(posted.status)
        ? hookNotFound()
        : refusal(502, "board_failed", "the board did not take the message");
    }
    const message = at(await readJson(posted), "message", "id");
    // A revoke that landed while the post was in flight wins: what was posted is taken back (as far as the board lets it).
    if (this.#find(id)?.secret_hash !== hook.secret_hash) {
      if (typeof message === "string") {
        const removed = await board(
          "POST",
          `/messages/${encodeURIComponent(message)}/delete`,
          {},
        ).catch(() => null);
        await removed?.body?.cancel();
      }
      return hookNotFound();
    }
    rows(sql, "UPDATE hooks SET last_used_at = ? WHERE id = ?", now, id);
    return json({ id: message ?? null }, 201);
  }
}
