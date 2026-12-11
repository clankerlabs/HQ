// src/ask.js -- "Ask about this": a draft for the person's own agent, built
// from what the screen shows. Pure: no React, no DOM.
//
// A draft is only text in the person's own composer. They read and edit it, and
// they are the one who sends it, so nothing here reaches an agent by itself.
// It names things (a figure, a repository, a path) and quotes only what the
// screen already shows; file contents and diffs are never copied in, the agent
// reads its own tree.

const QUOTE_MAX = 400;

/** "> " before every line, whitespace collapsed, capped. */
export function quote(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return `> ${t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t}`;
}

const draft = (intro, quoted, ask = '') => `${intro}\n${quoted}\n\n${ask}`;

/** A figure in the figures. */
export function figureDraft(n, period) {
  return draft(`About "${n.label}" on my Overview (${period}):`, quote(`${n.value} · ${n.sub}`));
}

/** A row of the Overview's "Needs a look" (the line `attentionLine` made). */
export function attentionDraft(a) {
  const ask = a.kind === 'behind' ? `Please bring ${a.repo} up to date with the shared copy.` : a.kind === 'diverged' ? `Please bring ${a.repo} back in step with the shared copy.` : '';
  return draft('About this on my Agents screen:', quote([a.title, a.detail].filter(Boolean).join(' ')), ask);
}
