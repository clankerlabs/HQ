// Small shared pieces of the board backend: the protocol's errors, who the board's own code
// is, who wrote what, and the text rules (mentions in prose, what a board refuses to store).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { HttpError } from "@vercel/board";
import { FULL_ACCESS, parseCan } from "@vercel/board/access";
import { extractMentions } from "./model.js";

export { HttpError };

export const badRequest = (message, code = "invalid_request") => new HttpError(400, code, message);
export const forbidden = (message) => new HttpError(403, "forbidden", message);
export const notFound = (message, code = "not_found") => new HttpError(404, code, message);
export const conflict = (code, message, extra) => new HttpError(409, code, message, extra);
export const duplicateId = () => conflict("duplicate_id", "that id was already used for a different write");
export const textTooLong = () =>
  badRequest("A message's text is at most 10,000 characters.", "text_too_long");

/** Text and ids the board stores: no NUL, no lone surrogate. */
export const clean = (value) => value.replaceAll("\0", "").toWellFormed();

/** What a message's text may be, and how many files it may carry. */
export const TEXT_MAX = 10_000;
export const FILES_PER_MESSAGE_MAX = 10;
/** The most a file posted in one request may be, and the most a sync's import may bring. */
export const ATTACHMENT_BYTES_MAX = 4 * 1024 * 1024;
export const IMPORT_BYTES_MAX = 25 * 1024 * 1024;

/** The board's own code writes as these; the second and third are board()'s middleware and sync. */
const CLIENT_ACTOR = "board:client";
const MIDDLEWARE_ACTOR = "board:middleware";
const SYNC_ACTOR = "board:sync";
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A piece of the board's own deployment, writing as `actor` with full access. */
export function deploymentIdentity(actor, handle) {
  return {
    principal: { id: actor, kind: "deployment", handle, access: FULL_ACCESS, expiresAt: null },
    author: { actor, principal: actor, profile: null },
    actor: { id: actor, kind: "deployment", handle, name: handle, avatar: null },
  };
}

/** Who this deployment's own code is, before a handle's `can` narrows it. */
function ownIdentity(caller) {
  const { self, origin } = caller;
  const via = origin?.via?.kind;
  if (via === "watcher") return deploymentIdentity(`board:watch:${self}`, self ?? "watch");
  if (via === "middleware") return deploymentIdentity(MIDDLEWARE_ACTOR, "middleware");
  if (via === "engine") return deploymentIdentity(SYNC_ACTOR, "sync");
  if (self === null) return deploymentIdentity(CLIENT_ACTOR, "client");
  if (!PROFILE.test(self)) throw badRequest(`as: profiles use lowercase letters, numbers, - and _, got: ${self}`);
  return deploymentIdentity(`${CLIENT_ACTOR}:${self}`, self);
}

/** Who a caller of this deployment's own code is: the verified identity, narrowed by the handle's `can`. */
export function selfIdentity(caller) {
  const identity = ownIdentity(caller);
  if (caller.can === undefined) return identity;
  const { principal } = identity;
  return { ...identity, principal: { ...principal, scope: caller.can, access: principal.access.narrow(parseCan(caller.can)) } };
}

/** Whether a request from outside (not this deployment's own code in process) made the call. */
export const fromRequest = (caller) => "identity" in caller && (caller.origin?.via?.kind ?? "api") === "api";
/** Whether the call is this deployment's own sync, as the engine runs it. */
export const ownSync = (caller) => "self" in caller && caller.origin?.via?.kind === "engine";

/** The profile of a platform user a sync speaks for (`slack:user:U1` is key `slack`), or null. */
function platformProfile(profile) {
  const colon = profile?.indexOf(":") ?? -1;
  return profile && colon > 0 ? { key: profile.slice(0, colon), user: profile.slice(colon + 1) } : null;
}

/** Whether a message is by `caller` as itself: its principal, as itself or the profile it writes as. */
export const wroteAs = (caller, by) =>
  by.principal === caller.principal.id && (caller.actor.id === caller.principal.id || by.actor === caller.actor.id);

/** Whether `identity` wrote `message`, to change it as its author. A platform user a sync speaks for only as that same user. */
export const authored = (message, identity) =>
  message.by.principal === identity.principal.id && (platformProfile(identity.author.profile) === null || message.by.actor === identity.author.actor);

export const sameAuthor = (a, b) => a.actor === b.actor && a.principal === b.principal && a.profile === b.profile;

/** A proof that `access` allows `permission` in `channel`, or a 403 naming what is missing; `hidden` answers for what cannot be read. */
const PHRASE = {
  read: (channel) => `read ${channel}`,
  post: (channel) => `post in ${channel}`,
  react: (channel) => `react in ${channel}`,
  label: (channel) => `label in ${channel}`,
  sync: (channel) => `sync in ${channel}`,
  manage: (channel) => `manage ${channel}`,
};
export function authorize(access, permission, channel, hidden) {
  if (hidden && !access.readable(channel)) throw hidden();
  if (!access.can(permission, channel)) throw forbidden(`this token can't ${PHRASE[permission](channel)}`);
  return Object.freeze({ permission, channel });
}

/** A proof is spent on the channel it was checked against; a write elsewhere is the board's own bug. */
export function spend(proof, permission, target) {
  if (!proof || proof.permission !== permission || proof.channel !== target.channel) {
    throw new Error(`a ${permission} write in ${target.channel} needs a proof for that channel`);
  }
}

/** A message's text for its writer where it cannot read: each exact mention but its own shows as `@…`. */
export function blindText(text, own) {
  const found = extractMentions(text);
  if (found.length === 0) return text;
  let out = text;
  for (const token of found) {
    if (token.kind !== "actor" || token.actor === own) continue;
    out = out.replaceAll(`@[${token.actor}]`, "@…");
  }
  return out;
}

/**
 * A UUIDv8 from `parts`: the ids the board derives for the writes its own code makes (a schedule's
 * send, a batch's roots). They are guessable, so no request may post with one and take it first.
 */
export function derivedId(...parts) {
  const bytes = createHash("sha256").update(JSON.stringify(parts)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
/** A derived id's shape: what a request may not post with. */
export const DERIVED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** 128 random bits, base64url: a claim's secret, which the board answers once and keeps only the hash of. */
export const newToken = () => randomBytes(16).toString("base64url");
export const hashOf = (token) => createHash("sha256").update(token).digest("hex");
/** Whether `token` is the secret `hash` was made from, compared without saying how much of it matched. */
export const hashes = (token, hash) => timingSafeEqual(Buffer.from(hashOf(token), "hex"), Buffer.from(hash, "hex"));
