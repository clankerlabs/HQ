// src/ask.ts -- "Ask about this": a draft for the person's own agent, built
// from what the screen shows. Pure: no React, no DOM.
//
// A draft is only text in the person's own composer. They read and edit it, and
// they are the one who sends it, so nothing here reaches an agent by itself.
// It names things (a figure, a repository, a path) and quotes only what the
// screen already shows; file contents and diffs are never copied in, the agent
// reads its own tree.

const QUOTE_MAX = 400;

/** "> " before every line, whitespace collapsed, capped. */
export function quote(text: unknown): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return `> ${t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t}`;
}

const draft = (intro: string, quoted: string, ask = ''): string => `${intro}\n${quoted}\n\n${ask}`;

/** A figure of the Overview (what `numbers` makes): its label, its value and the line under it. */
export interface Figure {
  readonly label: string;
  readonly value: string;
  readonly sub: string;
}

/** A figure in the figures. */
export function figureDraft(n: Figure, period: string): string {
  return draft(`About "${n.label}" on my Overview (${period}):`, quote(`${n.value} · ${n.sub}`));
}

/** A row of the Overview's "Needs a look" as far as a draft reads it (the line `attentionLine` made). */
export interface AttentionRow {
  readonly kind: string;
  readonly repo?: string;
  readonly title: string;
  readonly detail?: string | null;
}

/** A row of the Overview's "Needs a look" (the line `attentionLine` made). */
export function attentionDraft(a: AttentionRow): string {
  const ask = a.kind === 'behind' ? `Please bring ${a.repo} up to date with the shared copy.` : a.kind === 'diverged' ? `Please bring ${a.repo} back in step with the shared copy.` : '';
  return draft('About this on my Agents screen:', quote([a.title, a.detail].filter(Boolean).join(' ')), ask);
}
