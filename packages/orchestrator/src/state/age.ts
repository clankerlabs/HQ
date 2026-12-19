import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";

/**
 * The age file format (age-encryption.org/v1, https://age-encryption.org/v1), X25519 recipients
 * only, on `node:crypto` alone. A file this writes opens with the `age` command and any other
 * implementation of the format, and a file they write to an X25519 recipient opens here. Keys are
 * the format's own text: a recipient is `age1…`, an identity `AGE-SECRET-KEY-1…` (Bech32), so
 * `age-keygen` makes keys this reads and `state key` makes keys `age` reads.
 *
 * Not here, on purpose: passphrase (scrypt) and SSH recipients, and the ASCII armor. The engine
 * seals one kind of file to one kind of key.
 */

const VERSION_LINE = "age-encryption.org/v1";
const X25519_INFO = "age-encryption.org/v1/X25519";
const RECIPIENT_HRP = "age";
const IDENTITY_HRP = "age-secret-key-";
const CHUNK = 64 * 1024;
const TAG = 16;

// ── Bech32 (BIP 173), as age uses it: the original checksum, no length limit ──

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function convertBits(
  data: Uint8Array | number[],
  from: number,
  to: number,
  pad: boolean,
): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max) !== 0) {
    throw new Error("bech32: the data does not end on a byte");
  }
  return out;
}

function bech32Encode(hrp: string, data: Uint8Array): string {
  const words = convertBits(data, 8, 5, true);
  const values = [...hrpExpand(hrp), ...words];
  const mod = polymod([...values, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join("")}`;
}

function bech32Decode(text: string): { hrp: string; data: Buffer } {
  if (text !== text.toLowerCase() && text !== text.toUpperCase())
    throw new Error("bech32: mixed case");
  const s = text.toLowerCase();
  const sep = s.lastIndexOf("1");
  if (sep < 1 || sep + 7 > s.length) throw new Error("bech32: no separator");
  const hrp = s.slice(0, sep);
  const words: number[] = [];
  for (const c of s.slice(sep + 1)) {
    const w = CHARSET.indexOf(c);
    if (w < 0) throw new Error(`bech32: \`${c}\` is not in the alphabet`);
    words.push(w);
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1)
    throw new Error("bech32: the checksum does not match");
  return {
    hrp,
    data: Buffer.from(convertBits(words.slice(0, -6), 5, 8, false)),
  };
}

// ── X25519 keys from and to their raw 32 bytes ───────────────────────────────

const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const privateKey = (raw: Buffer): KeyObject =>
  createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, raw]),
    format: "der",
    type: "pkcs8",
  });
const publicKey = (raw: Buffer): KeyObject =>
  createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
const rawPublic = (k: KeyObject): Buffer =>
  Buffer.from(k.export({ format: "der", type: "spki" })).subarray(
    SPKI_PREFIX.length,
  );

function x25519(secret: Buffer, peer: Buffer): Buffer {
  const shared = diffieHellman({
    privateKey: privateKey(secret),
    publicKey: publicKey(peer),
  });
  if (shared.every((b) => b === 0))
    throw new Error("age: the X25519 share is a low-order point");
  return shared;
}

const hkdf = (ikm: Buffer, salt: Buffer, info: string): Buffer =>
  Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));

function seal(key: Buffer, nonce: Buffer, plain: Buffer): Buffer {
  const c = createCipheriv("chacha20-poly1305", key, nonce, {
    authTagLength: TAG,
  });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

function unseal(key: Buffer, nonce: Buffer, box: Buffer): Buffer {
  if (box.length < TAG) throw new Error("age: a sealed box is too short");
  const d = createDecipheriv("chacha20-poly1305", key, nonce, {
    authTagLength: TAG,
  });
  d.setAuthTag(box.subarray(box.length - TAG));
  return Buffer.concat([
    d.update(box.subarray(0, box.length - TAG)),
    d.final(),
  ]);
}

// The format's base64: standard alphabet, no padding, refused when not canonical.
const b64 = (b: Buffer): string => b.toString("base64").replace(/=+$/, "");
function unb64(s: string): Buffer {
  if (!/^[A-Za-z0-9+/]*$/.test(s)) throw new Error("age: bad base64");
  const b = Buffer.from(s, "base64");
  if (b64(b) !== s) throw new Error("age: base64 that is not canonical");
  return b;
}

// ── Keys ─────────────────────────────────────────────────────────────────────

export interface AgeIdentity {
  /** `AGE-SECRET-KEY-1…`: the secret half. */
  identity: string;
  /** `age1…`: what a file is sealed to. */
  recipient: string;
}

/** A new X25519 identity and its recipient. */
export function generateIdentity(): AgeIdentity {
  const { privateKey: k } = generateKeyPairSync("x25519");
  const raw = Buffer.from(k.export({ format: "der", type: "pkcs8" })).subarray(
    PKCS8_PREFIX.length,
  );
  return {
    identity: bech32Encode(IDENTITY_HRP, raw).toUpperCase(),
    recipient: recipientOf(bech32Encode(IDENTITY_HRP, raw)),
  };
}

function identitySecret(identity: string): Buffer {
  const { hrp, data } = bech32Decode(identity.trim());
  if (hrp !== IDENTITY_HRP || data.length !== 32)
    throw new Error(
      "not an age identity: it starts with AGE-SECRET-KEY-1 and holds 32 bytes",
    );
  return data;
}

function recipientKey(recipient: string): Buffer {
  let decoded: { hrp: string; data: Buffer };
  try {
    decoded = bech32Decode(recipient.trim());
  } catch (e) {
    throw new Error(
      `\`${recipient.trim().slice(0, 12)}…\` is not an age recipient: ${(e as Error).message}`,
    );
  }
  if (decoded.hrp !== RECIPIENT_HRP || decoded.data.length !== 32)
    throw new Error(
      "not an age recipient: it starts with age1 and holds 32 bytes",
    );
  return decoded.data;
}

/** The recipient (`age1…`) of an identity. */
export function recipientOf(identity: string): string {
  const pub = rawPublic(createPublicKey(privateKey(identitySecret(identity))));
  return bech32Encode(RECIPIENT_HRP, pub);
}

/** Whether `text` reads as an age recipient. */
export function isRecipient(text: string): boolean {
  try {
    recipientKey(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The identities an identity file holds, as `age-keygen` writes it: one `AGE-SECRET-KEY-1…` per
 * line, `#` comments and blank lines skipped. Anything else is refused, never skipped.
 */
export function parseIdentities(text: string): string[] {
  const out: string[] = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const l = line.trim();
    if (!l || l.startsWith("#")) continue;
    if (!/^AGE-SECRET-KEY-1[0-9A-Z]+$/.test(l))
      throw new Error(
        `line ${i + 1} of the identity is not an age X25519 identity (AGE-SECRET-KEY-1…)`,
      );
    identitySecret(l);
    out.push(l);
  }
  if (!out.length) throw new Error("the identity holds no AGE-SECRET-KEY-1…");
  return out;
}

/** An identity file's text, as `age-keygen` writes it. */
export function identityFile(id: AgeIdentity, created: Date): string {
  return `# created: ${created.toISOString()}\n# public key: ${id.recipient}\n${id.identity}\n`;
}

// ── The file ─────────────────────────────────────────────────────────────────

function headerMac(fileKey: Buffer, header: string): Buffer {
  return createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header"))
    .update(header)
    .digest();
}

function streamNonce(counter: number, last: boolean): Buffer {
  const n = Buffer.alloc(12);
  n.writeUIntBE(counter, 5, 6);
  n[11] = last ? 1 : 0;
  return n;
}

/** `plaintext` sealed to every recipient: an age v1 file (binary, not armored). */
export function encrypt(plaintext: Buffer, recipients: string[]): Buffer {
  if (!recipients.length) throw new Error("age: no recipient");
  const fileKey = randomBytes(16);
  let header = `${VERSION_LINE}\n`;
  for (const r of recipients) {
    const pub = recipientKey(r);
    const { privateKey: eph } = generateKeyPairSync("x25519");
    const ephPub = rawPublic(createPublicKey(eph));
    const shared = diffieHellman({
      privateKey: eph,
      publicKey: publicKey(pub),
    });
    if (shared.every((b) => b === 0))
      throw new Error("age: the recipient is a low-order point");
    const wrapKey = hkdf(shared, Buffer.concat([ephPub, pub]), X25519_INFO);
    const body = b64(seal(wrapKey, Buffer.alloc(12), fileKey));
    header += `-> X25519 ${b64(ephPub)}\n`;
    for (let i = 0; i < body.length; i += 64)
      header += `${body.slice(i, i + 64)}\n`;
    if (body.length % 64 === 0) header += "\n";
  }
  header += "---";
  const mac = b64(headerMac(fileKey, header));
  const nonce = randomBytes(16);
  const payloadKey = hkdf(fileKey, nonce, "payload");
  const chunks: Buffer[] = [Buffer.from(`${header} ${mac}\n`), nonce];
  const count = Math.max(1, Math.ceil(plaintext.length / CHUNK));
  for (let i = 0; i < count; i++)
    chunks.push(
      seal(
        payloadKey,
        streamNonce(i, i === count - 1),
        plaintext.subarray(i * CHUNK, (i + 1) * CHUNK),
      ),
    );
  return Buffer.concat(chunks);
}

interface Stanza {
  type: string;
  args: string[];
  body: Buffer;
}

function readHeader(file: Buffer): {
  stanzas: Stanza[];
  macInput: string;
  mac: Buffer;
  payload: Buffer;
} {
  let pos = 0;
  const line = (): string => {
    const end = file.indexOf(0x0a, pos);
    if (end < 0) throw new Error("age: the header ends early");
    const l = file.subarray(pos, end).toString("latin1");
    pos = end + 1;
    return l;
  };
  if (line() !== VERSION_LINE)
    throw new Error(
      "not an age file (age-encryption.org/v1): armored files are not read",
    );
  const stanzas: Stanza[] = [];
  for (;;) {
    const start = pos;
    const l = line();
    if (l.startsWith("--- ")) {
      return {
        stanzas,
        macInput: file.subarray(0, start + 3).toString("latin1"),
        mac: unb64(l.slice(4)),
        payload: file.subarray(pos),
      };
    }
    const parts = l.split(" ");
    if (parts[0] !== "->" || parts.length < 2)
      throw new Error("age: a malformed stanza");
    const chunks: Buffer[] = [];
    for (;;) {
      const b = line();
      const bytes = unb64(b);
      chunks.push(bytes);
      if (b.length > 64) throw new Error("age: a stanza line is too long");
      if (b.length < 64) break;
    }
    stanzas.push({
      type: parts[1]!,
      args: parts.slice(2),
      body: Buffer.concat(chunks),
    });
  }
}

/** The plaintext of an age file, opened with any of `identities` (X25519 only). */
export function decrypt(file: Buffer, identities: string[]): Buffer {
  const { stanzas, macInput, mac, payload } = readHeader(file);
  let fileKey: Buffer | undefined;
  for (const id of identities) {
    const secret = identitySecret(id);
    const ours = rawPublic(createPublicKey(privateKey(secret)));
    for (const s of stanzas) {
      if (s.type !== "X25519") continue;
      if (s.args.length !== 1 || s.body.length !== 32)
        throw new Error("age: a malformed X25519 stanza");
      const share = unb64(s.args[0]!);
      if (share.length !== 32) throw new Error("age: a malformed X25519 share");
      const wrapKey = hkdf(
        x25519(secret, share),
        Buffer.concat([share, ours]),
        X25519_INFO,
      );
      try {
        fileKey = unseal(wrapKey, Buffer.alloc(12), s.body);
        break;
      } catch {
        /* sealed to another recipient */
      }
    }
    if (fileKey) break;
  }
  if (!fileKey)
    throw new Error(
      "the file is not sealed to this identity (no X25519 stanza opens with it)",
    );
  const want = headerMac(fileKey, macInput);
  if (want.length !== mac.length || !timingSafeEqual(want, mac))
    throw new Error("age: the header was changed (its MAC does not match)");
  if (payload.length < 16) throw new Error("age: the payload is missing");
  const payloadKey = hkdf(fileKey, payload.subarray(0, 16), "payload");
  const body = payload.subarray(16);
  const out: Buffer[] = [];
  const size = CHUNK + TAG;
  const count = Math.max(1, Math.ceil(body.length / size));
  for (let i = 0; i < count; i++) {
    const last = i === count - 1;
    const box = body.subarray(i * size, (i + 1) * size);
    let plain: Buffer;
    try {
      plain = unseal(payloadKey, streamNonce(i, last), box);
    } catch {
      throw new Error("age: the payload was changed or cut short");
    }
    if (last && plain.length === 0 && i > 0)
      throw new Error("age: an empty last chunk");
    out.push(plain);
  }
  return Buffer.concat(out);
}
