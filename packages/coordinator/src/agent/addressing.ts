// Who a board message is for, what it asks once the mention is taken off, and what it answers.
import type { BoardCall } from "../client/client.ts";
import type { BoardCaller, BoardMessage } from "../client/wire.ts";

/** Whose messages an agent answers: its owner's (and their own agents'), or everyone's on the board. */
export type Listen = "owner" | "workspace";

/** Who the board says an agent is. */
export interface BoardSelf {
  actor: string;
  /** Its owner's. */
  principal: string;
  handle: string;
  /** Its own channel. */
  home: string;
}

/** Text with its code taken out: a handle inside a code span or block mentions nobody. */
const prose = (text: string) =>
  text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A mention as it is typed (`@alice/claude`, a whole handle) or as the board keeps it once it
// knows who was meant (`@[<actor id>]`).
const mentionPattern = (handle: string, actor: string) =>
  `(^|[^A-Za-z0-9_@/.-])(?:@${escaped(handle)}(?![A-Za-z0-9_/-])${actor ? `|@\\[${escaped(actor)}\\]` : ""})`;

/** Does `text` mention the agent, by its handle or by its actor id, outside code? */
export function mentionsHandle(
  text: string,
  handle: string,
  actor = "",
): boolean {
  return (
    !!handle && new RegExp(mentionPattern(handle, actor), "i").test(prose(text))
  );
}

/** The text without its first mention of the agent: what was actually asked. */
export function withoutMention(
  text: string,
  handle: string,
  actor = "",
): string {
  if (!handle) return text.trim();
  return text
    .replace(
      new RegExp(`${mentionPattern(handle, actor)}[,:]?[ \\t]*`, "i"),
      "$1",
    )
    .trim();
}

// An answer to something an agent asked: the label `answer` on the reply, or the reply's whole
// text when it is one of these words. WHO answered is the runner's to judge.
// A number (`2`, `#2`) names one choice of a permission question: `#2`.
const ANSWERS = new Set(["allow", "allow_session", "deny", "cancel", "sent"]);
export const SPOKEN: Readonly<Record<string, string>> = {
  allow: "allow",
  yes: "allow",
  ok: "allow",
  always: "allow_session",
  deny: "deny",
  no: "deny",
  cancel: "cancel",
  stop: "cancel",
};
export function answerOf(
  message: Pick<BoardMessage, "text" | "labels">,
): string | null {
  const label = message.labels?.answer;
  if (label && ANSWERS.has(label)) return label;
  const said = (message.text ?? "").trim().toLowerCase();
  const n = /^#?([1-9][0-9]?)$/.exec(said);
  if (n) return `#${n[1]}`;
  return SPOKEN[said] ?? null;
}

/** A board frontend's writes carry the profile `web-<host>` (src/board/routes.ts); nothing else is named so. */
export const isFrontendProfile = (profile: string | undefined): boolean =>
  !!profile?.startsWith("web-");

/**
 * Is board message `m` addressed to the agent `me`? It is when it mentions the agent's handle or is written in its own channel (`home`), is
 * not a run's or a question's own bookkeeping, was not written by the agent itself, and comes from someone
 * the agent listens to: its owner and their own agents and hooks (profiles of the owner: they are hers),
 * or anyone on the board when `listen` is `workspace`. NOT a board frontend signed in as the owner: its
 * writes carry the profile `web-<host>`, and a page of someone else's must not be able to set a coding agent
 * off. The one rule for `agent run` (a turn) and for `mcp --channel` (a message in a running session).
 */
export function addressedTo(
  m: BoardMessage,
  me: BoardSelf & { listen: Listen },
): boolean {
  if (m.deleted) return false;
  const by = m.by ?? {};
  if (by.actor === me.actor) return false;
  if (m.labels?.run !== undefined || m.labels?.ask !== undefined) return false;
  if (
    m.channel !== me.home &&
    !mentionsHandle(m.text ?? "", me.handle, me.actor)
  )
    return false;
  return (
    me.listen === "workspace" ||
    (by.principal === me.principal && !isFrontendProfile(by.profile))
  );
}

/** Who the board says the agent of `client` is: its actor, its owner's principal, its handle and its own channel. */
export async function boardSelf(client: {
  board: BoardCall;
  boardName(): string;
}): Promise<BoardSelf> {
  const who = await client.board<BoardCaller>("GET", "/me");
  if (!who.profile)
    throw new Error(
      `the board ${client.boardName()} knows this identity as a person, not as an agent`,
    );
  if (!who.principal)
    throw new Error(
      `the board ${client.boardName()} did not say whose agent this is`,
    );
  return {
    actor: who.actor,
    principal: who.principal,
    handle: who.handle,
    home: `agents/${who.handle.toLowerCase()}`,
  };
}
