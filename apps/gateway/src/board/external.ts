// Platform users, as a sync writes them: who an import is by, and how the board names them.
import { createHash } from "node:crypto";
import type { Identity } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import type { Actor, Input } from "./types.ts";

/** A platform user, as an import names them. */
export type ExternalAuthor = Omit<Input<"syncImport">["author"], "isBot">;
type Principal = Identity["principal"];

/** Principal ids a board authenticates: its people, deployments, workflows, and its own code. No platform user is one. */
export const authenticates = (id: string): boolean =>
  /^(vercel|oidc|local|board|gateway):/.test(id) ||
  id.startsWith("github:repo:");

/** A platform user's avatar as the board keeps it: an https URL, or none. */
const platformAvatar = (avatar: string | null): string | null =>
  avatar !== null && URL.parse(avatar)?.protocol === "https:" ? avatar : null;

/** Who a profile of `principal` acts through: a deployment by its project's name and environment, anyone else by their handle. */
function viaOf({ id, handle }: Principal): NonNullable<Actor["via"]> {
  const environment = /^vercel:project:[^:]+:([^:]+)$/.exec(id)?.[1] ?? null;
  const suffix = `@${environment}`;
  const named =
    environment !== null &&
    handle.endsWith(suffix) &&
    handle.length > suffix.length;
  return {
    name: named ? handle.slice(0, -suffix.length) : handle,
    environment,
  };
}

const HANDLE_MAX = 128;
/** `-`, `.`, and `_` off both ends. */
function trimmed(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && "-._".includes(value.charAt(start))) start++;
  while (end > start && "-._".includes(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}
/** A name as a mention takes it: diacritics off, lowercase, runs of anything else as one `-`. */
const typable = (name: string): string =>
  trimmed(
    name
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-"),
  );
/** A platform user's handle as a principal's sync imported them: the principal's name, then theirs, cut on whole characters to the limit. */
function importedHandle(
  principal: string,
  { id, handle }: ExternalAuthor,
): string {
  const theirs = typable(handle) || typable(id.slice(id.indexOf(":") + 1));
  const room = Math.max(HANDLE_MAX - Array.from(principal).length - 1, 1);
  const characters = Array.from(theirs);
  return `${principal}/${characters.length <= room ? theirs : trimmed(characters.slice(0, room).join(""))}`;
}

/** An actor as people see it: `Malte via www (preview)`, or just a name for one with no profile. An environment shows unless it is production. */
export function shownName({ name, via }: Pick<Actor, "name" | "via">): string {
  if (!via) return name;
  return `${name} via ${via.name}${via.environment && via.environment !== "production" ? ` (${via.environment})` : ""}`;
}

/**
 * A platform user, writing through sync: full access, each write still proved against the channel it
 * lands in. A sync elsewhere's users are its word, a profile of its principal
 * (`vercel:project:prj_1:production+slack:user:U0456`), whose record only its own imports change.
 */
export function externalIdentity(
  author: ExternalAuthor,
  through: Principal | null,
  platform: string,
): Identity {
  const id = through === null ? author.id : `${through.id}+${author.id}`;
  const facts =
    through?.facts?.issuer === "host" ? { facts: through.facts } : {};
  const principal: Principal = {
    id: through?.id ?? author.id,
    kind: "external",
    handle: author.handle,
    access: FULL_ACCESS,
    expiresAt: null,
    ...facts,
  };
  const via = through && viaOf(through);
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
      handle: via ? importedHandle(via.name, author) : author.handle,
      name: author.name,
      avatar: platformAvatar(author.avatar),
      ...(via ? { via } : {}),
      platform,
      ...(author.person !== undefined ? { person: author.person } : {}),
      ...(through !== null && !through.id.startsWith("board:")
        ? { verified: true as const }
        : {}),
    },
  };
}

/** An import's client id as the board keeps it: under the principal that imports, so no one takes another's. */
export const importedId = (principal: string, id: string): string =>
  `sync:${principal}:${createHash("sha256").update(`board-sync\u001f${id}`).digest("hex").slice(0, 32)}`;

/** One key for a platform message in a platform thread, its own `|` and `\` escaped. */
export const externalMessageKey = (thread: string, message: string): string =>
  `${thread.replace(/[\\|]/g, "\\$&")}|${message}`;
/** `slack:C0123ABC:1727.1234` is a thread; `slack:C0123ABC` and `github:owner/repo` are channels. */
export const isThreadTarget = (target: string): boolean =>
  target.slice(target.indexOf(":") + 1).includes(":");
