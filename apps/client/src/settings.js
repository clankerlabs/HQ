// src/settings.js -- what the app remembers: whether notifications are on,
// the board last open and the channel last open on it.  The workspace is not a
// setting: the
// server names the one its fleet coordinates in (`/auth/config`), and an
// override typed in once kept pointing the app at an empty workspace, so a
// stored one is forgotten on load.
// Injected storage (platform.js), so this file is plain JavaScript under
// `node --test`.
//
// What is remembered is PER PERSON: `scoped(storage, login)` is the storage a signed-in
// person's settings and read marks go through, every key carrying the login
// (`clanker.u.<login>.<key>`), so the next person on a shared browser inherits nothing.
// What an earlier version kept with no person's name on it is nobody's and is forgotten
// the first time a person's settings load.
//
// The server is the app's own origin and the token is NOT here: the Pages
// worker holds it in an HttpOnly cookie (apps/client/pages/_worker.js), so nothing
// a script can read ever carries it.

const KEYS = {
  notifications: 'clanker.notifications',
  board: 'clanker.board',
  last: 'clanker.lastChannel',
  notifyAsked: 'clanker.notifyAsked',
};

// What earlier versions stored and this one forgets (the conversation ids of the
// chat the boards replaced name nothing any more).
const RETIRED_KEYS = ['clanker.workspace', 'clanker.lastConversation'];

/** Where a board's own marks are kept (what was seen, per channel): one key per board. */
const seenKey = (board) => `clanker.seen.${board}`;

const DEFAULTS = {
  // 'on' or 'off': a browser notification for a mention or news of my agents
  // while the tab is in the background (the browser asks its own permission once).
  notifications: 'on',
  // The board `/` opens, when it is not the workspace's own.
  board: '',
  // The channel a board opens on a wide screen, as the app's own address of it.
  last: '',
  // 'yes' once the Inbox has offered to turn notifications on: it offers it once.
  notifyAsked: '',
};

/** A login as a key segment: lower case. Anything that is not a plain name (a login never is a path) is nobody. */
const segment = (login) => (/^[A-Za-z0-9-]+$/.test(String(login || '')) ? String(login).toLowerCase() : '');

/**
 * `storage` as one person's: `clanker.<rest>` is kept as `clanker.u.<login>.<rest>`. With
 * no login (before anyone is known) it reads nothing and keeps nothing. `gateway` (an id other than home's)
 * keeps a second set of the same keys for that gateway. `legacy` is the
 * storage itself, for forgetting the keys an earlier version kept with no person.
 */
function scoped(storage, login, gateway = '') {
  const who = segment(login);
  // Another gateway's person keeps their own board, last place and read marks: `clanker.u.<login>.g.<id>.<rest>`
  // (no home key starts with `g.`, and a login holds no dot), so two teams' boards of one name never share a mark.
  const at = gateway && /^[a-z0-9-]+$/.test(String(gateway)) ? `${who}.g.${gateway}` : who;
  const key = (k) => (String(k).startsWith('clanker.') ? `clanker.u.${at}.${String(k).slice('clanker.'.length)}` : k);
  if (!who) return { async get() { return null; }, async set() {}, async remove() {}, legacy: null };
  return {
    get: (k) => storage.get(key(k)),
    set: (k, v) => storage.set(key(k), v),
    remove: (k) => storage.remove(key(k)),
    legacy: gateway ? null : storage,
  };
}

async function load(storage) {
  for (const key of RETIRED_KEYS) await storage.remove(key);
  // What an earlier version kept for "whoever uses this browser" is nobody's now.
  if (storage.legacy) for (const key of Object.values(KEYS)) await storage.legacy.remove(key);
  const out = Object.assign({}, DEFAULTS);
  for (const [k, key] of Object.entries(KEYS)) {
    const v = await storage.get(key);
    if (v !== null && v !== undefined && v !== '') out[k] = v;
  }
  return out;
}

async function save(storage, settings) {
  for (const [k, key] of Object.entries(KEYS)) {
    const v = settings[k];
    if (v === undefined || v === null || v === '') await storage.remove(key);
    else await storage.set(key, String(v));
  }
  return settings;
}

/**
 * A board's marks, or null when this browser never looked at it:
 * {seen: {channel: count}, since (when it first looked), threads: {root id: the
 * time of the newest message read there}}.
 */
async function loadSeen(storage, board) {
  if (storage.legacy) await storage.legacy.remove(seenKey(board));
  const raw = await storage.get(seenKey(board));
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || typeof v.seen !== 'object' || !v.seen) return null;
    return { seen: v.seen, since: typeof v.since === 'number' ? v.since : null, threads: v.threads && typeof v.threads === 'object' ? v.threads : {} };
  } catch (e) {
    return null;
  }
}

// The newest THREAD_MARKS threads read are kept: the rest are older than anything the inbox lists.
const THREAD_MARKS = 300;

async function saveSeen(storage, board, marks) {
  const threads = Object.fromEntries(Object.entries(marks.threads || {}).sort((a, b) => b[1] - a[1]).slice(0, THREAD_MARKS));
  await storage.set(seenKey(board), JSON.stringify({ seen: marks.seen || {}, since: marks.since ?? null, threads }));
}

export { load, save, scoped, loadSeen, saveSeen, seenKey, KEYS,   THREAD_MARKS };
