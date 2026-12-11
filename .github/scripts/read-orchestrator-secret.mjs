#!/usr/bin/env node
// Reads stored values out of the orchestrator's state bucket with nothing but the
// state token -- the ONE bootstrap read a workflow needs before the engine is
// on the runner (the engine repository is private, and the token that checks it
// out is itself a stored value). Dependency-free: node:crypto, node:zlib, fetch.
//
// usage: read-orchestrator-secret.mjs <app> <stage> <name>[,<name>...] --out <dir>
//        read-orchestrator-secret.mjs <app> <stage> <name,...> --out <dir> --optional
//             (a name that is not stored is skipped: no file, a line saying so)
//        read-orchestrator-secret.mjs <app> <stage> --list     (the stored NAMES only)
//   env: REPLICATOR_STATE_TOKEN, ORCHESTRATOR_STATE_ACCOUNT
// Each value is masked in the job log first, then written to <dir>/<name> with
// mode 0600. Nothing is printed but the names and byte counts.
import { Buffer } from "node:buffer";
import { createDecipheriv } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";

const BUCKET = "sst-state";

// The store keeps each engine name under `S` + the name, with `Q` written `QQ`
// and any character that is not a letter or digit written `Q` + two hex digits
// (the engine's own codec, packages/orchestrator/src/infra/names.ts).
function storedName(name) {
  let out = "S";
  for (const ch of name) {
    if (ch === "Q") out += "QQ";
    else if (/[A-Za-z0-9]/.test(ch)) out += ch;
    else out += `Q${ch.codePointAt(0).toString(16).padStart(2, "0")}`;
  }
  return out;
}

// The reverse of storedName: the engine name behind a stored one.
function engineName(stored) {
  if (!/^S[A-Za-z0-9]*$/.test(stored)) return stored;
  let out = "";
  for (let i = 1; i < stored.length; i++) {
    const ch = stored[i];
    if (ch !== "Q") out += ch;
    else if (stored[i + 1] === "Q") {
      out += "Q";
      i += 1;
    } else {
      out += String.fromCharCode(parseInt(stored.slice(i + 1, i + 3), 16));
      i += 2;
    }
  }
  return out;
}

// The engine stores a value that holds a newline (a PEM, an SSH key) -- or one
// that merely starts with `b64:` -- as `b64:<base64>` (packages/orchestrator/src/infra/
// secrets.ts); every other value is stored as it is.
function unwrap(value) {
  return value.startsWith("b64:")
    ? Buffer.from(value.slice(4), "base64").toString("utf8")
    : value;
}

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const list = args.includes("--list");
const optional = args.includes("--optional");
const outIndex = args.indexOf("--out");
if (!list && (outIndex < 0 || !args[outIndex + 1]))
  fail("--out <dir> is required");
const out = outIndex >= 0 ? args[outIndex + 1] : "";
const [app, stage, namesArg] = args.filter(
  (a, i) =>
    a !== "--list" &&
    !(outIndex >= 0 && (i === outIndex || i === outIndex + 1)),
);
if (!app || !stage || (!list && !namesArg))
  fail("usage: <app> <stage> <name,...> --out <dir> | <app> <stage> --list");
const names = list ? [] : namesArg.split(",");
for (const name of names)
  if (!/^[A-Za-z0-9_]+$/.test(name))
    fail("a stored name is letters, digits and _ only");

const token = process.env.REPLICATOR_STATE_TOKEN;
const account = process.env.ORCHESTRATOR_STATE_ACCOUNT;
if (!token || !account)
  fail("REPLICATOR_STATE_TOKEN and ORCHESTRATOR_STATE_ACCOUNT are required");

async function object(kind, of = stage, { missingOk = false } = {}) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${BUCKET}/objects/${kind}/${app}/${of}`;
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (missingOk && response.status === 404) return null;
  if (!response.ok) fail(`${kind} for ${app}/${of}: HTTP ${response.status}`);
  let bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)
    bytes = gunzipSync(bytes);
  return bytes;
}

// One sealed map: `secret/<app>/<of>`, opened with that stage's own key.
async function readSealed(of, { missingOk = false } = {}) {
  const passphrase = await object("passphrase", of, { missingOk });
  if (passphrase === null) return {};
  const key = Buffer.from(passphrase.toString("utf8").trim(), "base64");
  if (![16, 24, 32].includes(key.length))
    fail(`the key of ${app}/${of} is not an AES key`);
  const sealed = await object("secret", of, { missingOk });
  if (sealed === null) return {};
  if (sealed.length < 12 + 16)
    fail(`the stored values of ${app}/${of} are not readable`);
  const nonce = sealed.subarray(0, 12);
  const tag = sealed.subarray(sealed.length - 16);
  const body = sealed.subarray(12, sealed.length - 16);
  const decipher = createDecipheriv(`aes-${key.length * 8}-gcm`, key, nonce);
  decipher.setAuthTag(tag);
  try {
    return JSON.parse(
      Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"),
    );
  } catch {
    fail(`the stored values of ${app}/${of} did not decrypt`);
  }
}

// What the engine reads: the app-wide fallback values (`secrets set
// --all-stages`, kept as stage `_fallback`), then the stage's own, which win.
const stored = {
  ...(await readSealed("_fallback", { missingOk: true })),
  ...(await readSealed(stage)),
};

if (list) {
  // Names only: never a value.
  console.log(`${app}/${stage} stores ${Object.keys(stored).length} value(s):`);
  for (const key of Object.keys(stored).sort())
    console.log(`  ${engineName(key)}`);
  process.exit(0);
}

mkdirSync(out, { recursive: true, mode: 0o700 });
for (const name of names) {
  const raw = stored[storedName(name)];
  const value = typeof raw === "string" ? unwrap(raw) : raw;
  if (typeof value !== "string" || value === "") {
    if (optional) {
      console.log(`${name} is not stored for ${app}/${stage} (optional)`);
      continue;
    }
    fail(`${name} is not stored for ${app}/${stage}`);
  }
  // A log command masks one LINE: a multi-line value (a private key) is
  // masked line by line, or the rest of it would show in a step's echoed inputs.
  for (const line of value.split(/\r?\n/))
    if (line.trim() !== "") console.log(`::add-mask::${line}`);
  writeFileSync(join(out, name), value, { mode: 0o600 });
  console.log(`read ${name} (${Buffer.byteLength(value)} bytes)`);
}
