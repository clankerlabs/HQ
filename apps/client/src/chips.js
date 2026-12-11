// src/chips.js -- the files of each composer, until they are sent: the chips under the text
// box (src/chip.machine.js is a chip's own machine). Kept per composer KEY (person, board,
// channel, thread, the key drafts.js uses), so
//  - going to another channel and back finds them where they were,
//  - an upload that finishes after the person moved on lands on the composer it began in,
//  - a reload keeps the files that were uploaded (the attachment ids, in session storage;
//    the bytes of one still going, or one that failed, cannot outlive the page),
//  - a chip whose upload failed BLOCKS the send (`blockedBy`): it is shown as failed with a
//    way to retry or remove it, never dropped when the message goes without it.
// Plain JavaScript (chips.test.js): the preview object URLs are revoked when a chip leaves.

import { step } from '@clankerlabs/common/core/machine';
import { chip as chipMachine } from './chip.machine.js';

const PREFIX = 'clanker-files:';
const EMPTY = Object.freeze([]);
const lists = new Map();
const subscribers = new Set();

function store() {
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null;
  }
}

function revoke(c) {
  if (!c || !c.preview) return;
  try {
    globalThis.URL.revokeObjectURL(c.preview);
  } catch {
    /* not an object URL */
  }
}

function persist(key, list) {
  const s = store();
  if (!s) return;
  const keep = list
    .filter((c) => c.status === 'ready' && c.file)
    .map((c) => ({ key: c.key, name: c.name, label: c.label, size: c.size, voice: !!c.voice, file: c.file }));
  try {
    if (keep.length) s.setItem(PREFIX + key, JSON.stringify(keep));
    else s.removeItem(PREFIX + key);
  } catch {
    /* full or refused: the in-memory copy still serves this page */
  }
}

function hydrate(key) {
  const s = store();
  let saved = [];
  try {
    const raw = s && s.getItem(PREFIX + key);
    saved = raw ? JSON.parse(raw) : [];
  } catch {
    saved = [];
  }
  if (!Array.isArray(saved)) return EMPTY;
  const list = saved
    .filter((c) => c && typeof c.key === 'string' && c.file && typeof c.file.id === 'string')
    .map((c) => ({ key: c.key, name: c.name || c.file.name || 'file', label: c.label || c.name || c.file.name, size: Number(c.size) || 0, preview: null, voice: !!c.voice, status: 'ready', file: c.file, error: null, blob: null }));
  return list.length ? list : EMPTY;
}

function set(key, list) {
  if (list.length) lists.set(key, list);
  else lists.set(key, EMPTY);
  persist(key, list);
  for (const fn of Array.from(subscribers)) fn(key);
}

/** The chips of a composer: the same array until one changes. */
export function getChips(key) {
  if (!lists.has(key)) lists.set(key, hydrate(key));
  return lists.get(key);
}

/** A file begins uploading: `{key, name, label, size, preview, voice, blob}` (status is the machine's). */
export function addChip(key, c) {
  set(key, getChips(key).concat({ error: null, file: null, blob: null, ...c, status: chipMachine.initial }));
}

/**
 * An event for one chip -- uploaded {file}, failed {error}, retry, remove -- by the chip's
 * machine. -> its step result: a refusal (a late answer for a removed chip) changes nothing.
 */
export function chipEvent(key, chipKey, event, patch = {}) {
  const list = getChips(key);
  const at = list.findIndex((c) => c.key === chipKey);
  if (at < 0) return { ok: false, reason: 'no-such-chip' };
  const c = list[at];
  const r = step(chipMachine, c.status, event);
  if (!r.ok) return r;
  if (r.state === 'removed') {
    revoke(c);
    set(key, list.filter((x) => x !== c));
    return r;
  }
  const next = { ...c, status: r.state };
  if (event === 'uploaded') Object.assign(next, { file: patch.file || null, error: null, blob: null });
  if (event === 'failed') Object.assign(next, { error: patch.error || null });
  if (event === 'retry') next.error = null;
  set(key, list.map((x) => (x === c ? next : x)));
  return r;
}

/** The first chip that failed: what stops the message going. null when none did (an upload still going is waited for). */
export function blockedBy(key) {
  return getChips(key).find((c) => c.status === 'failed') || null;
}

/** The attachments of the chips that are ready, in order. */
export function readyAttachments(key) {
  return getChips(key)
    .filter((c) => c.status === 'ready' && c.file)
    .map((c) => c.file);
}

/** The message went: every chip is spent. */
export function clearChips(key) {
  for (const c of getChips(key)) revoke(c);
  set(key, EMPTY);
}

export function subscribeChips(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

/** Test seam: forget what this page holds in memory (storage stays). */
export function forgetChipMemory() {
  lists.clear();
}
