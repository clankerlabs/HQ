// The ways a name or a credential travels past a reader of plain text, and the readers that undo them:
// a value written in base64, a letter written as an escape (`a`, `&#97;`, `%61`), as a look-alike
// letter or with a zero-width character inside it, a file compressed (gzip, zip) and a binary file, which
// holds text in its metadata. Each reader returns plain text for the gate's own matchers to read; none
// matches a name itself. Plain Node, no dependency.
import { gunzipSync, inflateRawSync } from "node:zlib";

/** The most a decompressed member may be: a bomb is refused, not read. */
const MAX_OUTPUT = 64 * 1024 * 1024;
/** How deep an archive may hold another. */
const MAX_DEPTH = 3;

const ZERO_WIDTH = /[­​-‏‪-‮⁠-⁤﻿]/g;

/** Letters of other alphabets that are written like a Latin one. */
const LOOKALIKES = new Map(
  Object.entries({
    а: "a",
    с: "c",
    е: "e",
    о: "o",
    р: "p",
    х: "x",
    у: "y",
    і: "i",
    ј: "j",
    ѕ: "s",
    ԁ: "d",
    һ: "h",
    ԛ: "q",
    ԝ: "w",
    ɡ: "g",
    ӏ: "l",
    А: "A",
    В: "B",
    С: "C",
    Е: "E",
    Н: "H",
    І: "I",
    Ј: "J",
    К: "K",
    М: "M",
    О: "O",
    Р: "P",
    Ѕ: "S",
    Т: "T",
    Х: "X",
    ο: "o",
    ν: "v",
    α: "a",
    ι: "i",
    κ: "k",
    ρ: "p",
    τ: "t",
    υ: "u",
    Α: "A",
    Β: "B",
    Ε: "E",
    Ζ: "Z",
    Η: "H",
    Ι: "I",
    Κ: "K",
    Μ: "M",
    Ν: "N",
    Ο: "O",
    Ρ: "P",
    Τ: "T",
    Υ: "Y",
    Χ: "X",
    ı: "i",
  }),
);

const PLAIN = /[A-Za-z0-9._@-]/;

/**
 * The text with every letter written another way put back: Unicode compatibility forms (full-width letters,
 * ligatures), zero-width characters taken out, look-alike letters turned into their Latin ones, and
 * `\uXXXX`, `\xXX`, `&#N;`, `&#xN;` and `%XX` turned into the character they write. Newlines are kept as
 * they are, so a line number of the result is a line number of the text. Returns null when nothing changed.
 */
export function normalized(text: string): string | null {
  let out = text.normalize("NFKC").replace(ZERO_WIDTH, "");
  out = [...out].map((c) => LOOKALIKES.get(c) ?? c).join("");
  const chr = (code: number, whole: string) => {
    if (!Number.isInteger(code) || code < 0x20 || code > 0x10ffff) return whole;
    return String.fromCodePoint(code);
  };
  out = out
    .replace(
      /\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})/g,
      (m, a?: string, b?: string) => chr(parseInt(a ?? b ?? "", 16), m),
    )
    .replace(/\\x([0-9a-fA-F]{2})/g, (m, a: string) => chr(parseInt(a, 16), m))
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (m, a: string) =>
      chr(parseInt(a, 16), m),
    )
    .replace(/&#(\d{1,7});/g, (m, a: string) => chr(parseInt(a, 10), m))
    .replace(/%([0-9a-fA-F]{2})/g, (m, a: string) => {
      const c = String.fromCharCode(parseInt(a, 16));
      return PLAIN.test(c) ? c : m;
    });
  // What was written as a look-alike inside an escape is a look-alike once it is decoded.
  out = [...out].map((c) => LOOKALIKES.get(c) ?? c).join("");
  return out === text ? null : out;
}

const BASE64_RUN = /[A-Za-z0-9+/_-]{24,}={0,2}/g;

/** Whether a decoded run reads as text: at least 8 characters, nine in ten of them printable. */
function readsAsText(s: string): boolean {
  if (s.length < 8) return false;
  let printable = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x20 && c <= 0x7e) || c === 0x0a || c === 0x09) printable++;
  }
  return printable / s.length >= 0.9;
}

/**
 * The text hidden in base64 values: [{ index, text }], one per run of 24 or more base64 characters that
 * decodes (at any of the four alignments, standard or URL alphabet) to something that reads as text.
 * `index` is where the run starts in `text`.
 */
export function base64Pieces(text: string): { index: number; text: string }[] {
  const out: { index: number; text: string }[] = [];
  for (const m of text.matchAll(BASE64_RUN)) {
    const run = m[0].replace(/=+$/, "").slice(0, 4000);
    const std = run.replace(/-/g, "+").replace(/_/g, "/");
    for (let k = 0; k < 4; k++) {
      if (std.length - k < 24) break;
      const decoded = Buffer.from(std.slice(k), "base64").toString("latin1");
      if (readsAsText(decoded)) {
        out.push({ index: m.index, text: decoded });
        break;
      }
    }
  }
  return out;
}

/**
 * The text a binary file holds, as one string: every run of 6 or more printable characters, whether written
 * one byte each or two (UTF-16, as a font or a document writes it).
 */
export function printableRuns(buf: Buffer): string {
  const runs: string[] = [];
  const take = (b: Buffer) => {
    const s = b.toString("latin1");
    for (const m of s.matchAll(/[\x20-\x7e\t]{6,}/g)) runs.push(m[0]);
  };
  take(buf);
  // UTF-16 written as one byte of text and one zero: drop the zeros and read again.
  const noZeros = Buffer.from(buf.filter((b) => b !== 0));
  if (noZeros.length !== buf.length) take(noZeros);
  return runs.join("\n");
}

/** Whether the bytes are a gzip stream or a zip file, by their first bytes. */
export const isGzip = (buf: Buffer) =>
  buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
export const isZip = (buf: Buffer) =>
  buf.length > 4 &&
  buf[0] === 0x50 &&
  buf[1] === 0x4b &&
  (buf[2] === 0x03 || buf[2] === 0x05) &&
  (buf[3] === 0x04 || buf[3] === 0x06);

/** A file, or a member of one, with its compression undone. */
export interface Part {
  name: string;
  buf: Buffer;
}

/** The members of a zip file. Throws when the file cannot be read. */
function zipMembers(buf: Buffer): Part[] {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error("no end of central directory");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: Part[] = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLength = buf.readUInt16LE(p + 28);
    const extraLength = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLength);
    p += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    const start =
      local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) out.push({ name, buf: data });
    else if (method === 8)
      out.push({
        name,
        buf: inflateRawSync(data, { maxOutputLength: MAX_OUTPUT }),
      });
    else throw new Error(`method ${method}`);
  }
  return out;
}

/**
 * Everything a file holds once its compression is undone: a part for the file itself and every
 * member of a gzip stream or a zip file, to a depth of three. `unreadable` is true when a stream the file
 * says is compressed could not be read (a member the gate cannot see is a failure, not a pass).
 */
export function expand(
  buf: Buffer,
  name = "",
  depth = 0,
): { parts: Part[]; unreadable: boolean } {
  const out: Part[] = [{ name, buf }];
  let unreadable = false;
  if (depth >= MAX_DEPTH)
    return { parts: out, unreadable: isGzip(buf) || isZip(buf) };
  try {
    if (isGzip(buf)) {
      const inner = expand(
        gunzipSync(buf, { maxOutputLength: MAX_OUTPUT }),
        `${name}!gz`,
        depth + 1,
      );
      out.push(...inner.parts);
      unreadable ||= inner.unreadable;
    } else if (isZip(buf)) {
      for (const member of zipMembers(buf)) {
        const inner = expand(member.buf, `${name}!${member.name}`, depth + 1);
        out.push(...inner.parts);
        unreadable ||= inner.unreadable;
      }
    }
  } catch {
    unreadable = true;
  }
  return { parts: out, unreadable };
}
