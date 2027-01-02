// src/chat/ask.ts -- "Ask about this": a draft for the person's own agent, built
// from what the screen shows. Pure: no React, no DOM.
//
// A draft is only text in the person's own composer. They read and edit it, and
// they are the one who sends it, so nothing here reaches an agent by itself.
// It names things (a repository, a path) and quotes only what the
// screen already shows; file contents and diffs are never copied in, the agent
// reads its own tree.

import { REPLY_LINE } from "./reply-draft.ts";

const QUOTE_MAX = 400;

/** "> " before every line, whitespace collapsed, capped. */
export function quote(text: unknown): string {
  const t = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return `> ${t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t}`;
}

const draft = (intro: string, quoted: string, ask: string): string =>
  `${intro}\n${quoted}\n\n${ask}`;

/** What somebody wrote, on one line between quotation marks. Who it tags at its start goes, and so does the @ of an agent: that tag would set the agent off too. */
const said = (text: string): string =>
  `“${quote(text.replace(/^\s*@\S+\s+/, "").replace(/@(?=[\w.-]+\/)/g, "")).slice(2)}”`;

/** "Draft reply" to what `who` tagged me for in the thread `root`: my own agent reads it and writes the answer I then send, or do not. `mine` is what I had typed of it. */
export const replyDraft = (
  root: string,
  text: string,
  who: string,
  mine = "",
): string =>
  [
    `Reply to ${who}: ${said(text)}`,
    ...(mine.trim() ? [`What I want to say:\n${quote(mine)}`] : []),
    `Read thread ${root} on the board and draft my reply: short, as I would write it, in the language of the thread. Do not post it, I send it myself. End your answer with a line that is only ${REPLY_LINE}, and after it nothing but the reply.`,
  ].join("\n\n");

/** "Ask my agent" in a conversation I only read: `root` is the thread it can read on the board, `title` what the thread is called. */
export const threadDraft = (
  root: string,
  title: string,
  owner: string | null,
): string =>
  `About ${owner ? `${owner}’s` : "the"} conversation ${said(title)} (thread ${root} on the board):\n\n`;

/** "Give to my agent" on a task in a channel shared with another `company`: what my agent is told, in its own channel. */
export const ticketDraft = (
  root: string,
  title: string,
  company: string,
): string =>
  `${company} asks for this: ${said(title)} (thread ${root} on the board). Please work on it and tell me here what you did. I answer them and finish the task myself.`;

/** What a draft reads of a repository or a run that is amiss (the line `attentionLine` made). */
export interface AttentionRow {
  readonly kind: string;
  readonly repo?: string;
  readonly title: string;
  readonly detail?: string | null;
}

/** "Ask about this" on such a row. */
export function attentionDraft(a: AttentionRow): string {
  const ask =
    a.kind === "behind"
      ? `Please bring ${a.repo} up to date with the shared copy.`
      : a.kind === "diverged"
        ? `Please bring ${a.repo} back in step with the shared copy.`
        : "";
  return draft(
    "About this on my Agents screen:",
    quote([a.title, a.detail].filter(Boolean).join(" ")),
    ask,
  );
}
