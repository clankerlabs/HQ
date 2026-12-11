// Platform users, as a sync writes them: who an import is by, and how the board names them.
import { createHash } from "node:crypto";
import { FULL_ACCESS } from "@vercel/board/access";

/** Principal ids a board authenticates: its people, deployments, workflows, and its own code. No platform user is one. */
export const authenticates = (id) =>
  /^(vercel|oidc|local|board|gateway):/.test(id) ||
  id.startsWith("github:repo:");

/** A platform user's avatar as the board keeps it: an https URL, or none. */
function platformAvatar(avatar) {
  if (avatar === null || avatar === undefined) return null;
  try {
    return new URL(avatar).protocol === "https:" ? avatar : null;
  } catch {
    return null;
  }
}

/** Who a profile of `principal` acts through: a deployment by its project's name and environment, anyone else by their handle. */
function viaOf(principal) {
  const environment =
    /^vercel:project:[^:]+:([^:]+)$/.exec(principal.id)?.[1] ?? null;
  const suffix = `@${environment}`;
  return {
    name:
      environment !== null &&
      principal.handle.endsWith(suffix) &&
      principal.handle.length > suffix.length
        ? principal.handle.slice(0, -suffix.length)
        : principal.handle,
    environment,
  };
}

const HANDLE_MAX = 128;
/** `-`, `.`, and `_` off both ends. */
function trimmed(value) {
  let start = 0;
  let end = value.length;
  while (start < end && "-._".includes(value[start])) start++;
  while (end > start && "-._".includes(value[end - 1])) end--;
  return value.slice(start, end);
}
const typable = (value) =>
  trimmed(
    value
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-"),
  );
/** A platform user's handle as a mention takes it: diacritics off, lowercase, runs of anything else as one `-`. */
const typableHandle = (handle, userId) => typable(handle) || typable(userId);
/** `<principal>/<part>`, at most the handle limit: a part too long is cut on whole characters. */
function underPrincipal(principal, part) {
  const room = HANDLE_MAX - Array.from(principal).length - 1;
  const chars = Array.from(part);
  return `${principal}/${chars.length <= room ? part : trimmed(chars.slice(0, Math.max(room, 1)).join(""))}`;
}
/** A platform user's ID there, without the sync key they came through. */
const userIdOf = (id) => id.slice(id.indexOf(":") + 1);
/** A platform user's handle as a principal's sync imported them: the principal's name, then theirs, typable. */
const importedHandle = (principal, handle, userId) =>
  underPrincipal(principal, typableHandle(handle, userId));

/** `via www (preview)`, `via julian`: an environment shows unless it is production. */
const viaText = (via) =>
  `via ${via.name}${via.environment !== null && via.environment !== undefined && via.environment !== "production" ? ` (${via.environment})` : ""}`;
/** An actor as people see it: `Malte via www (preview)`, or just a name for one with no profile. */
export const shownName = (actor) =>
  actor.via ? `${actor.name} ${viaText(actor.via)}` : actor.name;

/**
 * A platform user, writing through sync: full access, each write still proved against the channel it
 * lands in. A sync elsewhere's users are its word, a profile of its principal
 * (`vercel:project:prj_1:production+slack:user:U0456`), whose record only its own imports change.
 */
export function externalIdentity(author, through, platform) {
  const id = through === null ? author.id : `${through.id}+${author.id}`;
  const host =
    through?.facts?.issuer === "host" ? { facts: through.facts } : {};
  const principal = {
    id: through?.id ?? author.id,
    kind: "external",
    handle: author.handle,
    access: FULL_ACCESS,
    expiresAt: null,
    ...host,
  };
  return {
    principal,
    author: {
      actor: id,
      principal: principal.id,
      profile: through === null ? null : author.id,
    },
    actor: {
      id,
      kind: "external",
      handle:
        through === null
          ? author.handle
          : importedHandle(
              viaOf(through).name,
              author.handle,
              userIdOf(author.id),
            ),
      name: author.name,
      avatar: platformAvatar(author.avatar),
      ...(through === null ? {} : { via: viaOf(through) }),
      platform,
      ...(author.person !== undefined ? { person: author.person } : {}),
      ...(through !== null && !through.id.startsWith("board:")
        ? { verified: true }
        : {}),
    },
  };
}

/** An import's client id as the board keeps it: under the principal that imports, so no one takes another's. */
export const importedId = (principal, id) =>
  `sync:${principal}:${createHash("sha256").update(`board-sync\u001f${id}`).digest("hex").slice(0, 32)}`;

/** One key for a platform message in a platform thread, its own `|` and `\` escaped. */
export const externalMessageKey = (thread, message) =>
  `${thread.replace(/[\\|]/g, "\\$&")}|${message}`;
/** `slack:C0123ABC:1727.1234` is a thread; `slack:C0123ABC` and `github:owner/repo` are channels. */
export const isThreadTarget = (target) =>
  target.slice(target.indexOf(":") + 1).includes(":");
