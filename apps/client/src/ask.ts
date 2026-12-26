// src/ask.ts -- "Ask about this": a draft for the person's own agent, built
// from what the screen shows. Pure: no React, no DOM.
//
// A draft is only text in the person's own composer. They read and edit it, and
// they are the one who sends it, so nothing here reaches an agent by itself.
// It names things (a repository, a path) and quotes only what the
// screen already shows; file contents and diffs are never copied in, the agent
// reads its own tree.

const QUOTE_MAX = 400;

/** "> " before every line, whitespace collapsed, capped. */
export function quote(text: unknown): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return `> ${t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t}`;
}

const draft = (intro: string, quoted: string, ask: string): string => `${intro}\n${quoted}\n\n${ask}`;

/** What a draft reads of a repository or a run that is amiss (the line `attentionLine` made). */
export interface AttentionRow {
  readonly kind: string;
  readonly repo?: string;
  readonly title: string;
  readonly detail?: string | null;
}

/** "Ask about this" on such a row. */
export function attentionDraft(a: AttentionRow): string {
  const ask = a.kind === 'behind' ? `Please bring ${a.repo} up to date with the shared copy.` : a.kind === 'diverged' ? `Please bring ${a.repo} back in step with the shared copy.` : '';
  return draft('About this on my Agents screen:', quote([a.title, a.detail].filter(Boolean).join(' ')), ask);
}
