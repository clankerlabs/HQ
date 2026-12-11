// src/chat-view.js -- how a thread's messages become what the timeline draws,
// and the small text rules the composer and the message body share.
//
// Plain JavaScript (chat-view.test.js).  The markdown here is PARSED into
// blocks and spans that the renderer draws as plain text components: no HTML
// is ever produced, so a message cannot inject markup, and a link is kept only
// when its scheme is http, https or mailto.

import { handleOfActor } from './chat-store.js';
import { ms } from './view.js';

const GROUP_MS = 5 * 60 * 1000;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Every time here is a message's `createdAt` (an ISO string) or milliseconds.
function dayKey(ts) {
  const d = new Date(ms(ts));
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** "Today", "Yesterday", or "Mon 3 Nov" (with the year when it is not this one). */
function dayLabel(ts, now) {
  const d = new Date(ms(ts));
  const n = new Date(ms(now));
  if (dayKey(ts) === dayKey(now)) return 'Today';
  const y = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
  if (dayKey(ts) === dayKey(y.getTime())) return 'Yesterday';
  const base = `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === n.getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** "09:05" in local time. */
function clock(ts) {
  const d = new Date(ms(ts));
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** When something was written, for a row that stands alone: "09:05" today, else "Mon 3 Nov 09:05". */
function when(ts, now) {
  const day = dayLabel(ts, now);
  return day === 'Today' ? clock(ts) : `${day} ${clock(ts)}`;
}

const isRun = (m) => !!(m && m.labels && m.labels.run !== undefined);
const actorOf = (m) => (m && m.by ? m.by.actor : null);

/**
 * The rows of a thread: a day divider when the day changes, and each message
 * flagged `head` when it starts a group (another author, a run, a gap of more
 * than five minutes, or a new day).
 */
function rows(messages, { now = Date.now() } = {}) {
  const out = [];
  let prev = null;
  for (const m of messages) {
    const day = dayKey(m.createdAt);
    const newDay = !prev || dayKey(prev.createdAt) !== day;
    if (newDay) out.push({ type: 'day', key: `day:${day}`, label: dayLabel(m.createdAt, now) });
    const head = newDay || !prev || actorOf(prev) !== actorOf(m) || isRun(m) || isRun(prev) || ms(m.createdAt) - ms(prev.createdAt) > GROUP_MS;
    out.push({ type: 'message', key: m.id, message: m, head });
    prev = m;
  }
  return out;
}

// ---- markdown ------------------------------------------------------------

const SAFE_URL = /^(https?:\/\/|mailto:)/i;

function safeHref(url) {
  const u = String(url || '').trim();
  return SAFE_URL.test(u) ? u : null;
}

/**
 * Inline spans: `code`, **bold**, *italic* / _italic_, [text](url), bare
 * http(s) URLs and @mentions.  Anything unmatched is text.
 *
 * A mention is spelled two ways and both are one: `@ada/pod` as it was typed
 * (a handle: a login, or a login and its agent), and `@[<actor id>]` as the
 * board keeps it once it knows who was meant. Either reads `@ada/pod`.
 */
const NAME = '[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?';
const INLINE = new RegExp(
  [
    '(`[^`\\n]+`)',
    '(\\*\\*[^*\\n]+\\*\\*)',
    '((?:^|(?<=[^A-Za-z0-9_.@/-]))@\\[[^\\]\\s]+\\])',
    '(\\[[^\\]\\n]+\\]\\([^)\\s]+\\))',
    '(https?:\\/\\/[^\\s<>()]+[^\\s<>().,;:!?\'"])',
    `((?:^|(?<=[^A-Za-z0-9_.@/-]))@${NAME}(?:\\/${NAME})?(?![A-Za-z0-9_/]))`,
    '((?:^|(?<=[\\s(]))[*_][^*_\\n]+[*_](?=$|[\\s).,;:!?]))',
  ].join('|'),
  'g',
);

function inline(text) {
  const out = [];
  const re = new RegExp(INLINE.source, 'g');
  let last = 0;
  let m;
  const push = (span) => {
    const prev = out[out.length - 1];
    if (span.type === 'text' && prev && prev.type === 'text') prev.text += span.text;
    else out.push(span);
  };
  while ((m = re.exec(text))) {
    if (m.index > last) push({ type: 'text', text: text.slice(last, m.index) });
    const t = m[0];
    if (m[1]) push({ type: 'code', text: t.slice(1, -1) });
    else if (m[2]) push({ type: 'bold', text: t.slice(2, -2) });
    else if (m[3]) {
      const actor = t.slice(2, -1);
      const handle = handleOfActor(actor);
      push({ type: 'mention', text: `@${handle}`, id: handle, actor });
    } else if (m[4]) {
      const mm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t);
      const href = safeHref(mm[2]);
      push(href ? { type: 'link', text: mm[1], href } : { type: 'text', text: t });
    } else if (m[5]) push({ type: 'link', text: t, href: t });
    else if (m[6]) push({ type: 'mention', text: t, id: t.slice(1) });
    else if (m[7]) push({ type: 'italic', text: t.slice(1, -1) });
    last = m.index + t.length;
  }
  if (last < text.length) push({ type: 'text', text: text.slice(last) });
  return out;
}

/**
 * Blocks: fenced code (```lang), headings (# to ######), quotes (> ), bullet
 * and numbered lists, and paragraphs (single newlines kept as line breaks).
 */
// `# Title` .. `###### Title`, up to three spaces in, the closing #s optional.
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;

function markdown(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*```\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const body = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      i += 1; // the closing fence (or the end)
      blocks.push({ type: 'code', lang: fence[1] || null, text: body.join('\n') });
      continue;
    }
    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, spans: inline(heading[2]) });
      i += 1;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push({ type: 'quote', spans: inline(body.join('\n')) });
      continue;
    }
    const bullet = /^\s*([-*+]|\d+[.)])\s+/;
    if (bullet.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      while (i < lines.length && bullet.test(lines[i]) && /^\s*\d/.test(lines[i]) === ordered) items.push(inline(lines[i++].replace(bullet, '')));
      blocks.push({ type: 'list', ordered, items });
      continue;
    }
    const body = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^\s*```/.test(lines[i]) && !HEADING.test(lines[i]) && !/^\s*>\s?/.test(lines[i]) && !bullet.test(lines[i])) {
      body.push(lines[i++]);
    }
    blocks.push({ type: 'para', spans: inline(body.join('\n')) });
  }
  return blocks;
}

// ---- the composer's @mention ----------------------------------------------

/** The @word being typed at `cursor` (a handle: `ada`, `ada/pod`), or null: { start, query }. */
function mentionAt(text, cursor) {
  const before = String(text).slice(0, cursor);
  const m = /(^|[^A-Za-z0-9_.@/-])@([A-Za-z0-9._/-]*)$/.exec(before);
  if (!m) return null;
  return { start: before.length - m[2].length - 1, query: m[2].toLowerCase() };
}

/** Candidates for a query: prefix matches first, then substring, at most `max`. */
function mentionCandidates(ids, query, max = 8) {
  const q = String(query || '').toLowerCase();
  const pre = ids.filter((id) => id.toLowerCase().startsWith(q));
  const mid = ids.filter((id) => !id.toLowerCase().startsWith(q) && id.toLowerCase().includes(q));
  return pre.concat(mid).slice(0, max);
}

/** Replace the @word at `at` with `@id ` and say where the cursor goes. */
function applyMention(text, at, cursor, id) {
  const s = String(text);
  const insert = `@${id} `;
  return { text: s.slice(0, at.start) + insert + s.slice(cursor), cursor: at.start + insert.length };
}

// ---- reactions ---------------------------------------------------------------

// A reaction is stored under a short name (the board's own: `thumbs_up`, `party`);
// the ones offered, and how a name reads.
const REACTIONS = ['thumbs_up', 'heart', 'laugh', 'party', 'eyes', 'check'];
const EMOJI = { thumbs_up: '👍', thumbs_down: '👎', heart: '❤️', laugh: '😂', smile: '😄', party: '🎉', eyes: '👀', check: '✅', x: '❌', rocket: '🚀', fire: '🔥', pray: '🙏' };

/** A reaction's name as its character, or `:name:` for one this app has no character for. */
const emojiOf = (name) => EMOJI[name] || `:${name}:`;

/** A message's reactions as a list, in a steady order: [{name, emoji, actors}], empty ones left out. */
function reactionsOf(m) {
  const r = (m && m.reactions) || {};
  return Object.keys(r)
    .filter((name) => Array.isArray(r[name]) && r[name].length)
    .sort()
    .map((name) => ({ name, emoji: emojiOf(name), actors: r[name] }));
}

/** A message's text as one plain line (a preview, a notification): its first line with words in it, mentions as handles. */
function firstLine(text) {
  const line = String(text || '').split('\n').find((x) => x.trim()) || '';
  return line.replace(/@\[([^\]\s]+)\]/g, (_, actor) => `@${handleOfActor(actor)}`).trim();
}

export { rows, dayLabel, clock, when, markdown, inline, safeHref, mentionAt, mentionCandidates, applyMention, firstLine, REACTIONS, emojiOf, reactionsOf,  };
