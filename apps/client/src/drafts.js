// src/drafts.js -- what a person has typed and not sent, per composer (board,
// channel, thread).  Kept in memory for the life of the page and in this tab's
// session storage, so it survives leaving the channel, a reload and the
// browser's discarding a background tab; it is gone with the tab.  Plain text
// only: a draft is never a credential, and an empty one is not stored.

const PREFIX = 'clanker-draft:';
const memory = new Map();

function store() {
  try {
    return globalThis.sessionStorage || null;
  } catch (e) {
    return null; // storage refused (private mode, a blocked frame)
  }
}

export function getDraft(key) {
  if (memory.has(key)) return memory.get(key);
  const s = store();
  let text = '';
  try {
    text = (s && s.getItem(PREFIX + key)) || '';
  } catch (e) {
    text = '';
  }
  if (text) memory.set(key, text);
  return text;
}

export function setDraft(key, text) {
  if (!text) return clearDraft(key);
  memory.set(key, text);
  const s = store();
  try {
    if (s) s.setItem(PREFIX + key, text);
  } catch (e) {
    /* full or refused: the in-memory copy still serves this page */
  }
  return undefined;
}

export function clearDraft(key) {
  memory.delete(key);
  const s = store();
  try {
    if (s) s.removeItem(PREFIX + key);
  } catch (e) {
    /* ditto */
  }
}

/** Test seam: forget what this page holds in memory (storage stays). */
export function forgetMemory() {
  memory.clear();
}
