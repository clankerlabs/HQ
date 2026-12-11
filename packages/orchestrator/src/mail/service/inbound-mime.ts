/**
 * Just enough MIME to hand a client's webhook the sender, the subject and the
 * first plain-text part of an inbound mail: headers (unfolded), nested
 * multiparts, quoted-printable and base64, RFC 2047 words. No dependency.
 * Works on a "binary string" (one char per byte) so offsets are byte offsets.
 */

/** Read at most `max` bytes of a stream; the rest is never pulled. */
export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  max: number,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, max - total);
      parts.push(take);
      total += take.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function binaryString(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}

function bytesOf(binary: string): Uint8Array {
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i) & 0xff;
  return out;
}

function decodeCharset(bytes: Uint8Array, charset: string | undefined): string {
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

interface MimePart {
  headers: Map<string, string>;
  body: string;
}

/** Split a binary string into its headers (lower-case names, unfolded) and body. */
function splitPart(raw: string): MimePart {
  const m = /\r?\n\r?\n/.exec(raw);
  const head = m ? raw.slice(0, m.index) : raw;
  const body = m ? raw.slice(m.index + m[0].length) : "";
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    if (!headers.has(name)) headers.set(name, line.slice(i + 1).trim());
  }
  return { headers, body };
}

/** `text/plain; charset="utf-8"` → `{ type: "text/plain", params: { charset: "utf-8" } }`. */
function contentType(value: string | undefined): {
  type: string;
  params: Record<string, string>;
} {
  const [type, ...rest] = (value ?? "text/plain").split(";");
  const params: Record<string, string> = {};
  for (const p of rest) {
    const i = p.indexOf("=");
    if (i < 0) continue;
    params[p.slice(0, i).trim().toLowerCase()] = p
      .slice(i + 1)
      .trim()
      .replace(/^"(.*)"$/, "$1");
  }
  return { type: type!.trim().toLowerCase(), params };
}

export function decodeQuotedPrintable(binary: string): Uint8Array {
  const s = binary.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const hex = s.slice(i + 1, i + 3);
    if (c === "=" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 2;
    } else out.push(c.charCodeAt(0) & 0xff);
  }
  return Uint8Array.from(out);
}

function decodeBase64(binary: string): Uint8Array {
  let clean = binary.replace(/[^A-Za-z0-9+/]/g, "");
  if (clean.length % 4 === 1) clean = clean.slice(0, -1);
  try {
    return bytesOf(atob(clean + "=".repeat((4 - (clean.length % 4)) % 4)));
  } catch {
    return new Uint8Array();
  }
}

function decodeBody(part: MimePart): string {
  const enc = (part.headers.get("content-transfer-encoding") ?? "")
    .trim()
    .toLowerCase();
  const bytes =
    enc === "base64"
      ? decodeBase64(part.body)
      : enc === "quoted-printable"
        ? decodeQuotedPrintable(part.body)
        : bytesOf(part.body);
  return decodeCharset(
    bytes,
    contentType(part.headers.get("content-type")).params.charset,
  );
}

/** RFC 2047 words in a header (`=?utf-8?B?…?=`, `=?iso-8859-1?Q?…?=`). */
export function decodeWords(value: string): string {
  return value
    .replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, "$1")
    .replace(
      /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g,
      (_, charset: string, enc: string, text: string) => {
        const bytes =
          enc.toUpperCase() === "B"
            ? decodeBase64(text)
            : decodeQuotedPrintable(text.replace(/_/g, " "));
        return decodeCharset(bytes, charset.replace(/\*.*$/, ""));
      },
    );
}

function findText(
  part: MimePart,
  depth: number,
): { text?: string; html?: string } {
  const ct = contentType(part.headers.get("content-type"));
  if (ct.type.startsWith("multipart/") && ct.params.boundary && depth < 5) {
    const delim = `--${ct.params.boundary}`;
    const pieces = part.body.split(delim).slice(1);
    let html: string | undefined;
    for (const piece of pieces) {
      if (piece.startsWith("--")) break;
      const sub = splitPart(piece.replace(/^\r?\n/, ""));
      const found = findText(sub, depth + 1);
      if (found.text !== undefined) return found;
      html ??= found.html;
    }
    return html === undefined ? {} : { html };
  }
  if (ct.type === "text/plain") return { text: decodeBody(part) };
  if (ct.type === "text/html") return { html: decodeBody(part) };
  return {};
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** A header value: raw UTF-8 (RFC 6532) decoded, then its encoded words. */
function headerText(binary: string): string {
  return decodeWords(decodeCharset(bytesOf(binary), "utf-8"));
}

export interface ParsedInbound {
  from?: string;
  subject?: string;
  text: string;
}

/** Sender, subject and the first plain-text part (else the first HTML part, tags removed). */
export function parseInbound(raw: Uint8Array, maxText: number): ParsedInbound {
  const top = splitPart(binaryString(raw));
  const found = findText(top, 0);
  const text = (found.text ?? (found.html ? stripHtml(found.html) : ""))
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, maxText);
  const from = top.headers.get("from");
  const subject = top.headers.get("subject");
  return {
    ...(from ? { from: headerText(from) } : {}),
    ...(subject ? { subject: headerText(subject) } : {}),
    text,
  };
}
