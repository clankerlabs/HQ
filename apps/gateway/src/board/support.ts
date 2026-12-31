// Small shared pieces of the board backend: the protocol's errors, who the board's own code
// is, who wrote what, and the text rules (mentions in prose, what a board refuses to store).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type Caller,
  HttpError,
  type Identity,
  type SelfCaller,
} from "@vercel/board";
import {
  type Access,
  FULL_ACCESS,
  parseCan,
  type Permission,
} from "@vercel/board/access";
import { extractMentions } from "./model.ts";
import type { Author, Message } from "./types.ts";

export { HttpError };

export const badRequest = (
  message: string,
  code = "invalid_request",
): HttpError => new HttpError(400, code, message);
export const forbidden = (message: string): HttpError =>
  new HttpError(403, "forbidden", message);
export const notFound = (message: string, code = "not_found"): HttpError =>
  new HttpError(404, code, message);
export const conflict = (
  code: string,
  message: string,
  extra?: { readonly hint?: string },
): HttpError => new HttpError(409, code, message, extra);
export const duplicateId = (): HttpError =>
  conflict("duplicate_id", "that id was already used for a different write");

/** Text and ids the board stores: no NUL, no lone surrogate. */
export const clean = (value: string): string =>
  value.replaceAll("\0", "").toWellFormed();

/** The board's own code writes as these; the second and third are board()'s middleware and sync. */
const CLIENT_ACTOR = "board:client";
const MIDDLEWARE_ACTOR = "board:middleware";
const SYNC_ACTOR = "board:sync";
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A piece of the board's own deployment, writing as `actor` with full access. */
export function deploymentIdentity(actor: string, handle: string): Identity {
  return {
    principal: {
      id: actor,
      kind: "deployment",
      handle,
      access: FULL_ACCESS,
      expiresAt: null,
    },
    author: { actor, principal: actor, profile: null },
    actor: {
      id: actor,
      kind: "deployment",
      handle,
      name: handle,
      avatar: null,
    },
  };
}

/** Who this deployment's own code is, before a handle's `can` narrows it. */
function ownIdentity({ self, origin }: SelfCaller): Identity {
  const via = origin.via?.kind;
  if (via === "watcher")
    return deploymentIdentity(`board:watch:${self}`, self ?? "watch");
  if (via === "middleware")
    return deploymentIdentity(MIDDLEWARE_ACTOR, "middleware");
  if (via === "engine") return deploymentIdentity(SYNC_ACTOR, "sync");
  if (self === null) return deploymentIdentity(CLIENT_ACTOR, "client");
  if (!PROFILE.test(self))
    throw badRequest(
      `as: profiles use lowercase letters, numbers, - and _, got: ${self}`,
    );
  return deploymentIdentity(`${CLIENT_ACTOR}:${self}`, self);
}

/** Who a caller of this deployment's own code is: the verified identity, narrowed by the handle's `can`. */
function selfIdentity(caller: SelfCaller): Identity {
  const identity = ownIdentity(caller);
  if (caller.can === undefined) return identity;
  const { principal } = identity;
  return {
    ...identity,
    principal: {
      ...principal,
      scope: caller.can,
      access: principal.access.narrow(parseCan(caller.can)),
    },
  };
}

/** Whether a request from outside (not this deployment's own code in process) made the call. */
export const fromRequest = (caller: Caller): boolean =>
  "identity" in caller && (caller.origin.via?.kind ?? "api") === "api";
/** Whether the call is this deployment's own sync, as the engine runs it. */
export const ownSync = (caller: Caller): boolean =>
  "self" in caller && caller.origin.via?.kind === "engine";
/** Who a caller is: verified above the board, or the deployment's own code. */
export const identityOf = (caller: Caller): Identity =>
  "identity" in caller ? caller.identity : selfIdentity(caller);

/** Whether a message is by `identity` as itself: its principal, as itself or the profile it writes as. */
export const wroteAs = (
  { principal, actor }: Identity,
  by: { readonly actor: string; readonly principal: string },
): boolean =>
  by.principal === principal.id &&
  (actor.id === principal.id || by.actor === actor.id);

/** Whether `identity` wrote `message`, to change it as its author. A platform user a sync speaks for (`slack:user:U1`) only as that same user. */
export const authored = (
  message: Message,
  { principal, author }: Identity,
): boolean =>
  message.by.principal === principal.id &&
  (!author.profile ||
    author.profile.indexOf(":") <= 0 ||
    message.by.actor === author.actor);

export const sameAuthor = (a: Author, b: Author): boolean =>
  a.actor === b.actor && a.principal === b.principal && a.profile === b.profile;

const PHRASE = {
  read: "read",
  post: "post in",
  react: "react in",
  label: "label in",
  sync: "sync in",
  manage: "manage",
} as const satisfies Record<Permission, string>;
/** Refuses, with a 403 naming what is missing, what `access` does not allow in `channel`; `hidden` answers for what cannot be read. */
export function authorize(
  access: Access,
  permission: Permission,
  channel: string,
  hidden?: () => HttpError,
): void {
  if (hidden && !access.readable(channel)) throw hidden();
  if (!access.can(permission, channel))
    throw forbidden(`this token can't ${PHRASE[permission]} ${channel}`);
}

/** A message's text for its writer where it cannot read: each exact mention but its own shows as `@…`. */
export function blindText(text: string, own: string): string {
  let out = text;
  for (const token of extractMentions(text)) {
    if (token.kind !== "actor" || token.actor === own) continue;
    out = out.replaceAll(`@[${token.actor}]`, "@…");
  }
  return out;
}

/**
 * A UUIDv8 from `parts`: the ids the board derives for the writes its own code makes (a schedule's
 * send, a batch's roots). They are guessable, so no request may post with one and take it first.
 */
export function derivedId(...parts: readonly string[]): string {
  const bytes = createHash("sha256")
    .update(JSON.stringify(parts))
    .digest()
    .subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 15) | 128, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 63) | 128, 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/** A derived id's shape: what a request may not post with. */
export const DERIVED_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** 128 random bits, base64url: a claim's secret, which the board answers once and keeps only the hash of. */
export const newToken = (): string => randomBytes(16).toString("base64url");
export const hashOf = (token: string): string =>
  createHash("sha256").update(token).digest("hex");
/** Whether `token` is the secret `hash` was made from, compared without saying how much of it matched. */
export const hashes = (token: string, hash: string): boolean =>
  timingSafeEqual(Buffer.from(hashOf(token), "hex"), Buffer.from(hash, "hex"));
