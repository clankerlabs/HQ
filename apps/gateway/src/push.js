// Alerts on a person's own devices, with the app closed: Web Push, the browsers' standard way.
//
//   GET    /w/:ws/push    {key}  the public key a browser subscribes with (made once, kept by this gateway),
//                         and {quiet_until}: until when the caller asked for quiet, or null
//   POST   /w/:ws/push    {subscription: {endpoint, keys: {p256dh, auth}}, app}  this device of the caller hears
//                         from now on what needs them; the same device again replaces its row
//   DELETE /w/:ws/push    {endpoint}  this device no longer does
//   PUT    /w/:ws/push    {quiet_until}  no alert on any device of the caller before then (ms), or null: alerts again
//
// While a person is quiet their notes are counted and not sent. When the time comes the Auth object's alarm ends
// it, and one note says how many there were; ending it by hand sends nothing, for the person is in the app.
//
// What is worth an alert is decided by src/push-news.js, on the board, as each message lands. The board
// asks first whether the person may still use it and read that channel; only then is the note handed to
// `push_send`, below, which runs in the Auth object: the devices are a person's, whatever the board.
//
// A note is encrypted for the one device (RFC 8291, `aes128gcm`) and signed with this gateway's key (RFC 8292),
// so the push service of the browser's maker carries it and cannot read it. The body is also valid
// "declarative" web push (`web_push: 8030`), which iOS shows even when it has put the app's worker away.
//
// The endpoint is an address the browser hands over, so it is only ever dialled when it is one of the push
// services' own (PUSH_HOSTS): a person cannot make this server call anything else.

const PUSH_HOSTS = ["fcm.googleapis.com", ".push.apple.com", ".push.services.mozilla.com", ".notify.windows.com"];
const DEVICES_MAX = 10;
const NOTES_PER_MINUTE = 30;
const TTL_S = 12 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
const RECORD_SIZE = 4096;
// A declarative note must fit one record with its padding and tag; every field is cut well under this.
const FIELD_MAX = 300;
/** The longest a person may ask for quiet at once. */
export const QUIET_MAX_MS = 8 * 24 * 60 * 60 * 1000;

export const PUSH_SCHEMA = `
-- push_devices: where a person's browsers hear from this gateway; push_keys: the one key pair it signs with.
-- The private key only signs notes to these devices, and is of no use without their addresses beside it.
CREATE TABLE IF NOT EXISTS push_devices (
  endpoint    TEXT PRIMARY KEY,
  login       TEXT NOT NULL,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  app         TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_devices_login ON push_devices (login);
CREATE TABLE IF NOT EXISTS push_keys (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  public_key  TEXT NOT NULL,
  jwk         TEXT NOT NULL
);
-- push_quiet: a person who wants no alert before \`until\`; \`held\` counts what was not sent meanwhile.
CREATE TABLE IF NOT EXISTS push_quiet (
  login       TEXT PRIMARY KEY,
  until       INTEGER NOT NULL,
  held        INTEGER NOT NULL DEFAULT 0
);
`;

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const isLoopback = (host) => host === "localhost" || host === "127.0.0.1";

/** The endpoint when it is a push service's own https address (or, with `local`, one of this machine: a test double), else null. */
export function pushEndpoint(raw, { local = false } = {}) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return null;
  }
  if (url.href.length > 1000 || url.username || url.password) return null;
  if (local && url.protocol === "http:" && isLoopback(url.hostname)) return url.href;
  if (url.protocol !== "https:" || url.port) return null;
  return PUSH_HOSTS.some((h) => (h.startsWith(".") ? url.hostname.endsWith(h) : url.hostname === h)) ? url.href : null;
}

/** What a browser handed over, checked: `{endpoint, p256dh, auth, app}`, or null. */
export function parseDevice(body, { local = false } = {}) {
  const s = body?.subscription;
  const endpoint = pushEndpoint(s?.endpoint, { local });
  const { p256dh, auth } = s?.keys ?? {};
  let app;
  try {
    app = new URL(String(body?.app));
    if (unb64url(p256dh).length !== 65 || unb64url(auth).length !== 16) return null;
  } catch {
    return null;
  }
  if (!endpoint || !(app.protocol === "https:" || (app.protocol === "http:" && isLoopback(app.hostname)))) return null;
  return { endpoint, p256dh, auth, app: app.origin };
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

const ECDH = { name: "ECDH", namedCurve: "P-256" };

/** `text` encrypted for one device: the whole `aes128gcm` body (RFC 8188 header, one record). */
async function encryptNote(text, { p256dh, auth }) {
  const theirs = unb64url(p256dh);
  const pair = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
  const ours = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: await crypto.subtle.importKey("raw", theirs, ECDH, false, []) }, pair.privateKey, 256));
  const ikm = await hkdf(unb64url(auth), shared, join(enc.encode("WebPush: info\0"), theirs, ours), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // 0x02 ends the last record.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, join(enc.encode(text), Uint8Array.of(2))));
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, RECORD_SIZE);
  return join(salt, size, Uint8Array.of(ours.length), ours, sealed);
}

const ECDSA = { name: "ECDSA", namedCurve: "P-256" };

/** The `authorization` header of one note: this gateway's word that it sent it, for that push service, for 12 hours. */
async function vapidHeader({ endpoint, contact, publicKey, jwk }, now = Date.now()) {
  const part = (o) => b64url(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact })}`;
  const key = await crypto.subtle.importKey("jwk", jwk, ECDSA, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64url(signature)}, k=${publicKey}`;
}

const cut = (s) => {
  const t = String(s ?? "");
  return t.length > FIELD_MAX ? `${t.slice(0, FIELD_MAX - 1)}…` : t;
};

/** The body of a note for a device whose app is at `app`. `path` is an address inside the app. */
const noteBody = ({ title, body, path, tag }, app) =>
  JSON.stringify({ web_push: 8030, notification: { title: cut(title), body: cut(body), navigate: `${app}${path}`, tag: cut(tag) } });

async function deliver(device, note, keys, send) {
  try {
    const r = await send(device.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      headers: {
        authorization: await vapidHeader({ endpoint: device.endpoint, contact: device.app, publicKey: keys.public_key, jwk: JSON.parse(keys.jwk) }),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(TTL_S),
        urgency: "high",
      },
      body: await encryptNote(noteBody(note, device.app), device),
    });
    await r.body?.cancel();
    return r.status;
  } catch (e) {
    console.warn("[push] a note was not delivered:", e?.message ?? e);
    return 0;
  }
}

/** The Auth object's part: the devices, the key pair and the sending. A Response, or null for another op. */
export async function pushStoreOp(auth, op, a, now, send = fetch) {
  const login = String(a.login ?? "").toLowerCase();
  if (op === "push_key") return Response.json({ key: (await keysOf(auth)).public_key, quiet_until: auth.rows("SELECT until FROM push_quiet WHERE login = ? AND until > ?", login, now)[0]?.until ?? null });
  if (op === "push_quiet") {
    if (a.until === null) auth.rows("DELETE FROM push_quiet WHERE login = ?", login);
    else auth.rows("INSERT INTO push_quiet (login, until) VALUES (?, ?) ON CONFLICT (login) DO UPDATE SET until = excluded.until", login, a.until);
    await auth.armSweep(now);
    return Response.json({ quiet_until: a.until });
  }
  if (op === "push_put") {
    const { endpoint, p256dh, auth: secret, app } = a.device;
    auth.rows(
      `INSERT INTO push_devices (endpoint, login, p256dh, auth, app, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET login = excluded.login, p256dh = excluded.p256dh, auth = excluded.auth, app = excluded.app, created_at = excluded.created_at`,
      endpoint, login, p256dh, secret, app, now,
    );
    // The newest devices stay: a browser that was reinstalled leaves its old address behind.
    auth.rows("DELETE FROM push_devices WHERE login = ? AND endpoint NOT IN (SELECT endpoint FROM push_devices WHERE login = ? ORDER BY created_at DESC, endpoint LIMIT ?)", login, login, DEVICES_MAX);
    return Response.json({ ok: true });
  }
  if (op === "push_drop") {
    auth.rows("DELETE FROM push_devices WHERE login = ? AND endpoint = ?", login, String(a.endpoint ?? ""));
    return Response.json({ ok: true });
  }
  if (op === "push_any") return Response.json({ any: auth.rows("SELECT 1 FROM push_devices WHERE login = ? LIMIT 1", login).length > 0 });
  if (op === "push_send") {
    if (auth.rows("UPDATE push_quiet SET held = held + 1 WHERE login = ? AND until > ? RETURNING held", login, now).length) return Response.json({ sent: 0 });
    const key = `push:${login}`;
    auth.rows("DELETE FROM rate_hits WHERE key = ? AND at <= ?", key, now - 60_000);
    if (auth.rows("SELECT COUNT(*) AS n FROM rate_hits WHERE key = ?", key)[0].n >= NOTES_PER_MINUTE) return Response.json({ sent: 0 });
    auth.rows("INSERT INTO rate_hits (key, at, until) VALUES (?, ?, ?)", key, now, now + 60_000);
    const devices = auth.rows("SELECT * FROM push_devices WHERE login = ?", login);
    const keys = await keysOf(auth);
    const answers = await Promise.all(devices.map((d) => deliver(d, a.note, keys, send)));
    // The push service says the device is gone: the app was removed, or its notifications turned off.
    devices.forEach((d, i) => {
      if (answers[i] === 404 || answers[i] === 410) auth.rows("DELETE FROM push_devices WHERE endpoint = ?", d.endpoint);
    });
    return Response.json({ sent: answers.filter((s) => s >= 200 && s < 300).length });
  }
  return null;
}

/** Ends every quiet whose time has come. The row goes first, so what came meanwhile is told once at most. */
export async function endQuiet(auth, now, send = fetch) {
  const over = auth.rows("DELETE FROM push_quiet WHERE until <= ? RETURNING login, held", now);
  await Promise.all(
    over
      .filter((q) => q.held > 0)
      .map((q) => pushStoreOp(auth, "push_send", { login: q.login, note: { title: "Your quiet time is over", body: `${q.held} ${q.held === 1 ? "alert" : "alerts"} came in. Tap to see what needs you.`, path: "/", tag: "quiet" } }, now, send)),
  );
}

// The key pair, made on first use. Two first uses at once keep the first one written.
async function keysOf(auth) {
  const read = () => auth.rows("SELECT public_key, jwk FROM push_keys WHERE id = 1")[0];
  const kept = read();
  if (kept) return kept;
  const pair = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
  const publicKey = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
  auth.rows("INSERT OR IGNORE INTO push_keys (id, public_key, jwk) VALUES (1, ?, ?)", publicKey, jwk);
  return read();
}
