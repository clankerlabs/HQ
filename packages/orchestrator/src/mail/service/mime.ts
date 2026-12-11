/**
 * Raw RFC 5322 messages for providers that take one (the `send_email`
 * binding). Every header value goes through one of three encoders, none of
 * which can emit a CR or LF outside a fold it wrote itself, so no input (a
 * display name, a subject, an address) can add a header.
 */
import type { OutboundMessage } from "./types.js";

const CRLF = "\r\n";

/** The address shape a header may carry: no spaces, quotes, brackets, commas or controls. */
const SAFE_ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export class MimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MimeError";
  }
}

function headerAddress(address: string): string {
  if (address.length > 254 || !SAFE_ADDRESS.test(address))
    throw new MimeError("an address a header cannot carry");
  return address;
}

// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f]+/g;

/** Remove every control character (CR and LF included) and collapse whitespace. */
export function plainHeaderText(s: string): string {
  return s.replace(CONTROLS, " ").replace(/\s+/g, " ").trim();
}

const utf8 = (s: string) => new TextEncoder().encode(s);

function base64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** RFC 2047 `B` encoded words, each at most 75 characters, split on code points. */
export function encodedWords(s: string): string[] {
  const words: string[] = [];
  let chunk: number[] = [];
  for (const ch of s) {
    const b = utf8(ch);
    if (chunk.length + b.length > 45) {
      words.push(`=?utf-8?B?${base64(Uint8Array.from(chunk))}?=`);
      chunk = [];
    }
    chunk.push(...b);
  }
  if (chunk.length) words.push(`=?utf-8?B?${base64(Uint8Array.from(chunk))}?=`);
  return words;
}

const isAscii = (s: string) => /^[\u0020-\u007e]*$/.test(s);

/** An unstructured header value (Subject): plain when ASCII, encoded words otherwise. */
export function unstructured(s: string): string {
  const text = plainHeaderText(s);
  if (isAscii(text) && !/=\?/.test(text)) return text;
  return encodedWords(text).join(`${CRLF} `);
}

/** `"Display Name" <address>`, the name quoted or encoded. */
export function mailbox(name: string, address: string): string {
  const addr = headerAddress(address);
  const text = plainHeaderText(name);
  if (!text) return addr;
  if (isAscii(text) && !/=\?/.test(text))
    return `"${text.replace(/["\\]/g, "\\$&")}" <${addr}>`;
  return `${encodedWords(text).join(" ")} <${addr}>`;
}

/** Quoted-printable over UTF-8 with CRLF line ends and 76-character lines. */
export function quotedPrintable(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines
    .map((line) => {
      const bytes = utf8(line);
      const tokens: string[] = [];
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i]!;
        const last = i === bytes.length - 1;
        const literal =
          (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last);
        tokens.push(
          literal
            ? String.fromCharCode(b)
            : `=${b.toString(16).toUpperCase().padStart(2, "0")}`,
        );
      }
      const out: string[] = [];
      let cur = "";
      for (const t of tokens) {
        if (cur.length + t.length > 75) {
          out.push(`${cur}=`);
          cur = "";
        }
        cur += t;
      }
      out.push(cur);
      return out.join(CRLF);
    })
    .join(CRLF);
}

/** RFC 5322 date in UTC (`Sat, 21 Nov 2026 10:00:00 +0000`). */
function rfc5322Date(d: Date): string {
  return d.toUTCString().replace(/GMT$/, "+0000");
}

/** An unsubscribe link a header can carry: https, no space, bracket, quote or control. */
function unsubscribeLink(url: string): string {
  if (url.length > 1000 || !/^https:\/\/[^\s<>"\\]+$/.test(url))
    throw new MimeError("an unsubscribe link a header cannot carry");
  return url;
}

/** The two headers of a one-click unsubscribe (RFC 8058), as name and value pairs. */
export function unsubscribeHeaders(url: string): [string, string][] {
  return [
    ["List-Unsubscribe", `<${unsubscribeLink(url)}>`],
    ["List-Unsubscribe-Post", "List-Unsubscribe=One-Click"],
  ];
}

/** The whole message: headers and a quoted-printable UTF-8 text body, or text and HTML as alternatives. */
export function buildMime(m: OutboundMessage): string {
  const msgId = m.messageId;
  if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(msgId))
    throw new MimeError("a message id a header cannot carry");
  const boundary = `alt-${msgId.split("@")[0]!.replace(/[^A-Za-z0-9]/g, "")}`;
  const headers = [
    `From: ${mailbox(m.from.name, m.from.address)}`,
    `To: ${headerAddress(m.to)}`,
    ...(m.replyTo ? [`Reply-To: ${headerAddress(m.replyTo)}`] : []),
    `Subject: ${unstructured(m.subject)}`,
    `Date: ${rfc5322Date(m.date)}`,
    `Message-ID: <${msgId}>`,
    ...(m.unsubscribeUrl
      ? unsubscribeHeaders(m.unsubscribeUrl).map(([k, v]) => `${k}: ${v}`)
      : []),
    "MIME-Version: 1.0",
  ];
  if (m.html === undefined) {
    headers.push(
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
    );
    return `${headers.join(CRLF)}${CRLF}${CRLF}${quotedPrintable(m.text)}${CRLF}`;
  }
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  const part = (type: string, body: string) =>
    [
      `--${boundary}`,
      `Content-Type: ${type}; charset=utf-8`,
      "Content-Transfer-Encoding: quoted-printable",
      "",
      quotedPrintable(body),
    ].join(CRLF);
  return [
    headers.join(CRLF),
    "",
    part("text/plain", m.text),
    part("text/html", m.html),
    `--${boundary}--`,
    "",
  ].join(CRLF);
}
