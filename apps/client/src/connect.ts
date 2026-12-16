// src/connect.ts -- connections as the You screen reads them (its Permissions
// section): the rows gateway's `GET /connect` lists, grouped into ONE CARD PER SERVICE, the chain
// that runs a card's approvals one after the other, and what the URL says when
// the browser comes back from a service's consent page.  Plain TypeScript (no
// React, no DOM), so `node --test` drives it (connect.test.ts); the rendering
// is src/app/Settings.tsx.
//
// A row is { name, label, service, purpose, connected, login, since, account,
// workspaces, manageUrl }: `name` is the server's id in the dev-container file
// (what the links and the DELETE carry), `label` what a person reads -- the
// server's own display name from the data, never a name this code knows.
// `service` is the display name of the service behind the row (the same on
// both rows of one service: null from a server that does not say, then a row
// stands alone, named by its `label`), `host` the host of its address (where
// access is requested: null when the server does not say; display only) and `purpose` is `agents` (the key the pod's agents use) or
// `app` (the app's own connection).  `account` ({id, label}) is whose account
// at the service, `workspaces` ([{id, label}]) what the connection covers
// there, chosen at the service, and `manageUrl` where to change that set; each
// is null when the server did not say. `access` is 'refused' while the
// service has said (in the last day) that the team has no access to it. The
// server's own id (`name`) is what links and the DELETE carry: it is never shown.

import { CONNECT, type Purpose } from './copy.ts';
import { report } from './errors.ts';

/** An account or a workspace at the service: its id and the name a person reads. */
interface Pair {
  id: string;
  label: string;
}

/** One connection as the You screen reads it (a row of `GET /connect`, kept to what the app knows). */
export interface Row {
  /** The server's id (what links and the DELETE carry): never shown. */
  name: string;
  label: string;
  /** The display name of the service behind the row, null from a server that does not say. */
  service: string | null;
  host: string | null;
  purpose: Purpose;
  /** `refused` while the service says the team has no access. */
  access: 'refused' | null;
  connected: boolean;
  /** The app's own connection (running a workflow from the chat): no pod receives it. */
  appOnly?: true;
  login: string | null;
  since: string | number | null;
  account: Pair | null;
  workspaces: Pair[] | null;
  manageUrl: string | null;
}

/** One card per service: its rows together, and what they add up to. */
export interface Card {
  key: string;
  service: string | null;
  rows: Row[];
  /** Every row is connected. */
  connected: boolean;
  /** Any row is. */
  some: boolean;
  /** The rows not connected. */
  missing: Row[];
  /** The connected row to read the account from: the agents' own, else any. */
  lead: Row | null;
  refused: boolean;
  title: string;
  /** The title is the service's own name, not a stand-in. */
  named: boolean;
  host: string | null;
}

/** What the screen says after the consent page sent the browser back. */
export type Notice = { kind: 'connected'; name: string; text: string } | { kind: 'error'; code: string; text: string };

/** How a status is worded: the clock, and the locale the date reads in. */
interface StatusOptions {
  now?: number;
  locale?: string;
}

/** What the Agents screen says of a service whose agents' approval is not given. */
export interface AgentsNeed {
  key: string;
  title: string;
  named: boolean;
}

type Storage_ = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const asRecord = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null);
// The sentences by the code the service came back with.
const ERRORS_BY_CODE: Readonly<Record<string, string | undefined>> = CONNECT.errors;
const LACKS: Readonly<Record<Purpose, string>> = CONNECT.lacks;

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
// A host as the app says it: one short hostname (letters, digits, dots, hyphens), else none; never markup.
const hostOf = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9]([A-Za-z0-9.-]{0,78}[A-Za-z0-9])?$/.test(v.trim()) ? v.trim() : null);
const pairOf = (v: unknown): Pair | null => {
  const o = asRecord(v);
  const id = o && text(o.id);
  const label = o && text(o.label);
  return id && label ? { id, label } : null;
};

/** A manage link the app opens: https, or http on this machine (a local server); anything else is no link. */
function manageUrlOf(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username || u.password) return null;
  return u.toString();
}

/** The rows of `GET /connect`'s answer; anything that is not one is dropped. */
function rowsOf(data: unknown): Row[] {
  const servers = asRecord(data)?.servers;
  const list: unknown[] = Array.isArray(servers) ? servers : [];
  const out: Row[] = [];
  for (const entry of list) {
    const s = asRecord(entry);
    if (!s || typeof s.name !== 'string' || !s.name) continue;
    const on = s.connected === true;
    const workspaces = on && Array.isArray(s.workspaces) ? (s.workspaces as unknown[]).map(pairOf) : null;
    out.push({
      name: s.name,
      label: typeof s.label === 'string' && s.label ? s.label : s.name,
      service: text(s.service),
      host: hostOf(s.host),
      purpose: s.purpose === 'app' || s.appOnly === true ? 'app' : 'agents',
      access: !on && s.access === 'refused' ? 'refused' : null,
      connected: on,
      // The app's own connection (running a workflow from the chat): no pod receives it.
      ...(s.appOnly === true ? { appOnly: true } : {}),
      login: on && typeof s.login === 'string' && s.login ? s.login : null,
      since: on && (typeof s.since === 'string' || typeof s.since === 'number') && s.since ? s.since : null,
      account: on ? pairOf(s.account) : null,
      workspaces: workspaces && workspaces.every((p): p is Pair => p !== null) ? workspaces : null,
      manageUrl: on ? manageUrlOf(s.manageUrl) : null,
    });
  }
  return out;
}

/** A row's status in words: "Not connected", or "Connected as Ada at Acme · since 6 Nov" (the service's account, else the login). */
function statusOf(row: Row, { now = Date.now(), locale }: StatusOptions = {}): string {
  if (!row.connected) return CONNECT.notConnected;
  const who = (row.account && row.account.label) || row.login;
  const parts = [who ? CONNECT.connectedAs(who) : CONNECT.connected];
  const since = sinceOf(row.since, now, locale);
  if (since) parts.push(CONNECT.since(since));
  return parts.join(' · ');
}

/** What a connected row covers at the service, in words: "Covers: Acme, Acme Labs", "Nothing chosen yet", or '' when the server did not say. */
function coversOf(row: Row | null | undefined): string {
  if (!row || !row.connected || !Array.isArray(row.workspaces)) return '';
  return row.workspaces.length ? CONNECT.covers(row.workspaces.map((w) => w.label)) : CONNECT.noCovers;
}

// ---- one card per service ---------------------------------------------------------

const PURPOSES: readonly Purpose[] = ['agents', 'app'];

/**
 * The rows as cards: the rows of one `service` together (agents first, then the
 * app), a row with no `service` alone (a server that does not say) -- except
 * the one case an older server leaves no doubt about: exactly ONE row without a
 * `service` for the agents and exactly ONE for the app are the same service,
 * one card (the app row's label is the service's name there).  A card is
 * { key, service, rows, connected (every row), some (any row), missing (the
 * rows not connected), lead (the connected row to read the account from: the
 * agents' own, else any) }.
 */
function cardsOf(rows: readonly Row[]): Card[] {
  const cards: Card[] = [];
  const byKey = new Map<string, Card>();
  const bare = rows.filter((r) => !r.service);
  const pair = bare.filter((r) => r.purpose === 'agents').length === 1 && bare.filter((r) => r.purpose === 'app').length === 1;
  for (const row of rows) {
    const key = row.service ? `service:${row.service}` : pair ? 'row:pair' : `row:${row.name}`;
    let card = byKey.get(key);
    if (!card) {
      card = { key, service: row.service, rows: [], connected: false, some: false, missing: [], lead: null, refused: false, title: '', named: false, host: null };
      byKey.set(key, card);
      cards.push(card);
    }
    card.rows.push(row);
  }
  for (const card of cards) {
    card.rows.sort((a, b) => PURPOSES.indexOf(a.purpose) - PURPOSES.indexOf(b.purpose));
    const on = card.rows.filter((r) => r.connected);
    card.connected = on.length === card.rows.length;
    card.some = on.length > 0;
    card.missing = card.rows.filter((r) => !r.connected);
    card.lead = on.find((r) => r.purpose === 'agents') || on[0] || null;
    // The service said this team has no access: shown unavailable, with no Connect.
    card.refused = card.rows.some((r) => r.access === 'refused');
    // The title is the service's display name and nothing else: a name that is just a server's own id is no name.
    // An older server sends no service: then a row's own label is the name, unless that is just its id.
    const named = card.service && !card.rows.some((r) => r.name === card.service) ? card.service : card.rows.find((r) => r.label !== r.name)?.label;
    card.title = named || CONNECT.unnamed;
    card.named = !!named;
    // Where access is requested: the service's host, said by any of its rows.
    card.host = card.rows.find((r) => r.host)?.host || null;
  }
  return cards;
}

/** The sentence of a service that said this team has no access: by its name and where to ask, or plain when it has none. */
function refusalOf(card: Card): string {
  return card.named ? CONNECT.accessRefused(card.title, card.host) : CONNECT.errors.access;
}

/** What a failed disconnect says: the worded code when it is one the app knows, else a plain line -- never the server's own text, which may name its id. */
function failureOf(e: unknown): string {
  const code = asRecord(e)?.code;
  return (typeof code === 'string' && ERRORS_BY_CODE[code]) || CONNECT.failed;
}

/** A card's status: Not connected; the lead row's "Connected as … · since …"; or what is still to allow. */
function cardStatus(card: Card, opts?: StatusOptions): string {
  if (!card.some) return CONNECT.notConnected;
  if (card.connected && card.lead) return statusOf(card.lead, opts);
  return CONNECT.partial(card.missing.map((r) => LACKS[r.purpose]).join(' and '));
}

// ---- the chain: one Connect, every approval ----------------------------------------
//
// Each approval is its own consent at the service and its own redirect. The
// chain is what the app remembers between them (session storage, ten minutes):
// the names still to go. The Connect link records it and goes to the first;
// back on the You screen with `?connected=<name>`, `chainNext` says which is
// next, and the app goes on.  Stopping in the middle leaves what was approved
// connected; the card says what is missing.

const CHAIN_KEY = 'clanker.connect.chain';
const CHAIN_MS = 10 * 60 * 1000;

/** Remember the names to connect, first to last. `storage` is session storage. */
function chainStart(storage: Storage_, names: readonly string[], now: number = Date.now()): void {
  try {
    storage.setItem(CHAIN_KEY, JSON.stringify({ names, at: now }));
  } catch {
    /* no storage: the second approval is the card's Finish button */
  }
}

/** Forget it. */
function chainClear(storage: Storage_): void {
  try {
    storage.removeItem(CHAIN_KEY);
  } catch {
    /* nothing kept */
  }
}

/**
 * `name` was just connected: the name to start next, or null when the chain is
 * done, over (ten minutes), or was not about this name -- and then forgotten.
 */
function chainNext(storage: Storage_, name: string, now: number = Date.now()): string | null {
  let kept: unknown = null;
  try {
    const raw = storage.getItem(CHAIN_KEY);
    kept = raw === null ? null : JSON.parse(raw);
  } catch {
    kept = null;
  }
  const chain = asRecord(kept);
  const names: unknown = chain?.names;
  const at: unknown = chain?.at;
  const ok = Array.isArray(names) && names.every((n) => typeof n === 'string') && typeof at === 'number' && Number.isFinite(at) && now - at < CHAIN_MS;
  const list: string[] = ok ? (names as string[]) : [];
  const i = ok ? list.indexOf(name) : -1;
  if (i < 0 || i === list.length - 1) {
    chainClear(storage);
    return null;
  }
  return list[i + 1] ?? null;
}

/** When a connection was made, as a short date (today: the time). */
function sinceOf(since: unknown, now: number = Date.now(), locale?: string): string {
  if (!since) return '';
  const d = new Date(typeof since === 'number' ? since : String(since));
  const t = d.getTime();
  if (!Number.isFinite(t)) return '';
  const sameDay = new Date(t).toDateString() === new Date(Number(now)).toDateString();
  return sameDay ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** A service's display name from the URL: one short printable line, or null (never markup, never a long text). */
function displayName(v: unknown): string | null {
  const t = typeof v === 'string' ? v.trim() : '';
  return t && t.length <= 80 && !/[\u0000-\u001f\u007f<>]/.test(t) ? t : null;
}

/**
 * What the URL says after the consent page sent the browser back
 * (`?connected=<name>` or `?connect_error=<code>`): a notice for the screen,
 * or null when the URL says nothing.  The code is worded here, in plain
 * words; a code this file does not know is still shown, never hidden.
 */
function noticeOf(search: string | null | undefined): Notice | null {
  const params = new URLSearchParams(typeof search === 'string' ? search : '');
  const connected = params.get('connected');
  if (connected) return { kind: 'connected', name: connected, text: CONNECT.applyHint };
  const code = params.get('connect_error');
  if (code === 'access') {
    // The team has no access to the service: worded with the service's own display name (and host, where to ask) when gateway sent them.
    const service = displayName(params.get('service'));
    return { kind: 'error', code, text: service ? CONNECT.accessRefused(service, hostOf(params.get('host'))) : CONNECT.errors.access };
  }
  if (code) return { kind: 'error', code, text: ERRORS_BY_CODE[code] || (report('connect', { code }), CONNECT.errorOther) };
  return null;
}

/**
 * The return notice, once the connections have been read again: what the URL says is
 * believed only when the server then agrees. A "connected" for a service whose row is not
 * connected is no success (said as a failure to complete); for one the server does not list
 * it is nothing. `rows` is null until the read is in: then 'pending' (say nothing yet).
 * An error return needs no read to be true.
 */
function noticeAgreed(notice: Notice | null, rows: readonly Row[] | null | undefined): Notice | 'pending' | null {
  if (!notice) return null;
  if (notice.kind !== 'connected') return notice;
  if (!Array.isArray(rows)) return 'pending';
  const row = rows.find((r) => r.name === notice.name);
  if (!row) return null;
  if (!row.connected) return { kind: 'error', code: 'failed', text: CONNECT.errors.failed };
  // A service only this app uses has no agents to wait for.
  const card = cardsOf(rows).find((c) => c.rows.includes(row));
  return card && !card.rows.some((r) => r.purpose === 'agents') ? { ...notice, text: CONNECT.appConnected } : notice;
}

/** The link that starts a connection: a navigation on this origin, never a fetch. */
function startPath(name: string): string {
  return `/connect/${encodeURIComponent(name)}/start`;
}

// ---- the Agents screen's line ----------------------------------------------------------
//
// The card is on You. The Agents screen says only that your agents cannot use a
// service yet, and points there: one line per card whose agents' approval is
// not in place. Nothing for a card whose agents' half is connected, and nothing
// at all when the team declares no service.

/** The services whose agents' approval is not given: [{ key, title, named }], in card order. */
function agentsNeedOf(rows: readonly Row[]): AgentsNeed[] {
  return cardsOf(rows)
    .filter((c) => c.rows.some((r) => r.purpose === 'agents' && !r.connected))
    .map((c) => ({ key: c.key, title: c.title, named: c.named }));
}

export { rowsOf, statusOf, coversOf, cardsOf, cardStatus, failureOf, refusalOf, agentsNeedOf, chainStart, chainNext, chainClear, sinceOf, noticeOf, noticeAgreed, startPath, CHAIN_KEY, CHAIN_MS };
