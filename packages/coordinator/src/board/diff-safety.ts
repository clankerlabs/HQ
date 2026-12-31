// What may leave a pod in a diff, a log line or a message. A path that looks like a secret is listed with its
// counts and never diffed; credential-shaped text is redacted wherever it appears. Pure: no git, no
// file reads. The runner's log uses `redactText` (agent/text.ts redactLine), which would rather take a word
// too many; what an agent writes on a board uses `redactCredentials`, which takes a real key and nothing
// else (the runner's answer in agent/answer.ts, and every agent's write in apps/gateway/src/board/backend.ts).

// A path whose content must never leave the pod, even as a diff: listed with
// its counts, its lines withheld.
const SECRET_PATH =
  /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^/]*\.(pem|key|p12|pfx|keystore|jks)|[^/]*credentials[^/]*|[^/]*secrets?\.[a-z]+)$/i;

/** True for a path whose content is withheld (`.env`, a private key, a credentials file). */
export function isSecretPath(p: unknown): boolean {
  return SECRET_PATH.test(String(p ?? ""));
}

/** Credential-shaped text in anything that leaves the pod (a diff, a log line), redacted. */
export function redactText(s: unknown): string {
  return (
    String(s ?? "")
      .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
      // A gateway token is base64url: it may hold a `-`, where the others end.
      .replace(/\bcbt_[A-Za-z0-9_-]{8,}/g, "cbt_[redacted]")
      .replace(
        /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}/g,
        "$1_[redacted]",
      )
      .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "sk-[redacted]")
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[redacted]")
      .replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
        "[redacted private key]",
      )
      .replace(/([?&](?:code|token|secret|state)=)[^&\s]+/gi, "$1[redacted]")
  );
}

// Keys whose own prefix says what they are: [the prefix, which stays; the body, which goes]. Each body is as
// long as the real thing, and longer than the word that takes its place, so a text never grows. A third entry
// is what the body must also hold (read once it is matched, so a long text is read once).
const KEYS: readonly (readonly [
  prefix: RegExp,
  body: RegExp,
  holds?: readonly RegExp[],
])[] = [
  [/gh[pousr]_|github_pat_/, /[A-Za-z0-9_]{20,}/],
  [/cbt_/, /[A-Za-z0-9_-]{40,}/],
  [/sk-ant-/, /[A-Za-z0-9_-]{20,}/],
  // Letters of both cases and a digit: `sk-` also starts package names and CSS classes.
  [/sk-(?:proj-|svcacct-)?/, /[A-Za-z0-9_-]{32,}/, [/[a-z]/, /[A-Z]/, /\d/]],
  [/AKIA|ASIA/, /[0-9A-Z]{16}(?![0-9A-Za-z])/],
  [/tskey-[a-z]+-/, /[A-Za-z0-9-]{16,}/],
  [/npm_/, /[A-Za-z0-9]{36}(?![A-Za-z0-9])/],
  [/xox[abprs]-|xapp-\d-/, /[A-Za-z0-9-]{20,}/, [/\d/]],
  [/[sr]k_(?:live|test)_|whsec_/, /[A-Za-z0-9]{16,}/],
  [/cf(?:ut|at|k)_/, /[A-Za-z0-9]{36,}/],
  [/AIza/, /[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/],
  [/napi_/, /[a-z0-9]{40,}/],
  [/e2b_/, /[a-f0-9]{40}(?![A-Za-z0-9])/],
];
const KEY_SHAPES = KEYS.map(([prefix, body, holds = []]) => ({
  prefix: prefix.source,
  re: new RegExp(`(?<![A-Za-z0-9])(${prefix.source})(${body.source})`, "g"),
  holds,
}));
/** `xxxxxxxx`, `00000000`: one character over and over is a sample a person typed, never a key. */
const isSample = (body: string) => /^(.)\1*$/.test(body);

const KEY_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
// What a private key is made of, read one piece at a time from where the last one ended: white space (or its
// `\n` in a JSON string), a header line, base64, and its end line.
const KEY_PIECE =
  /\s+|\\[nr]|(?:Proc-Type|DEK-Info):[^\n\\]*|-----END [A-Z ]{0,40}PRIVATE KEY-----|[A-Za-z0-9+/]+={0,2}/y;

/** Where the private key that begins at `at` ends (0: there is none, only its first line), and whether more of it may still come. */
function privateKeyAt(
  text: string,
  at: number,
): { end: number; open: boolean } {
  let pos = at;
  let end = 0;
  let long = false; // a line only a key has: a sample's `...` or a sentence is not one
  let words = 0; // plain words: one may be a key's last line, two are a sentence
  KEY_PIECE.lastIndex = at;
  for (let piece: RegExpExecArray | null; (piece = KEY_PIECE.exec(text)); ) {
    const word = piece[0];
    pos = KEY_PIECE.lastIndex;
    if (word.startsWith("-----END"))
      return { end: long ? pos : 0, open: false };
    if (/^[A-Za-z0-9+/]{40}/.test(word)) long = true;
    else if (/^[A-Za-z]+$/.test(word)) {
      if (++words > 1) return { end, open: false };
      continue;
    }
    if (long && /^[A-Za-z0-9+/]{4}/.test(word)) end = pos;
  }
  return {
    end,
    open:
      text.length - pos < 60 &&
      /^(?:-{1,5}|-----E[A-Z -]*|\\)?$/.test(text.slice(pos)),
  };
}

/** Private keys, whole or cut short: from the first line to the last piece that is still key, never the words after it. */
function withoutPrivateKeys(text: string): string {
  let out = "";
  let from = 0;
  for (const begin of text.matchAll(KEY_BEGIN)) {
    if (begin.index < from) continue;
    const { end } = privateKeyAt(text, begin.index + begin[0].length);
    if (!end) continue;
    out += `${text.slice(from, begin.index)}[redacted private key]`;
    from = end;
  }
  return out + text.slice(from);
}

/**
 * `text` with every credential in it redacted and everything else as it was: an exact key shape goes, and
 * prose about tokens, code, hashes, ids and addresses stays. A secret with no shape of its own (a password)
 * is not recognised. The answer is never longer than `text`.
 */
export function redactCredentials(text: unknown): string {
  let out = withoutPrivateKeys(String(text ?? ""));
  for (const { re, holds } of KEY_SHAPES)
    out = out.replace(re, (all: string, prefix: string, body: string) =>
      isSample(body) || !holds.every((h) => h.test(body))
        ? all
        : `${prefix}[redacted]`,
    );
  return out;
}

const KEY_STARTED = new RegExp(
  `(?<![A-Za-z0-9])(${KEY_SHAPES.map((k) => k.prefix).join("|")})[A-Za-z0-9_-]*$`,
);
/** The first line of a private key, not whole yet. */
const BEGIN_STARTED = /(?<![A-Z-])(?:-{1,5}|-----B[A-Z ]{0,60}-{0,4})$/;

/**
 * The part of a text still being written that can be shown now: all of it, or up to where a key has begun
 * and may not be whole yet (its prefix is shown, as it is once redacted). A board keeps every edit of a
 * message, so half a key would be kept too. What is shown of a growing text, redacted, only ever grows.
 */
export function settledText(text: string): string {
  const begin = [...text.matchAll(KEY_BEGIN)].at(-1);
  if (begin && privateKeyAt(text, begin.index + begin[0].length).open)
    return text.slice(0, begin.index);
  // Only the last word can be a key that has begun: no key is longer than this.
  const tail = Math.max(0, text.length - 400);
  const last = text.slice(tail);
  const started = KEY_STARTED.exec(last);
  if (started)
    return text.slice(0, tail + started.index + (started[1] ?? "").length);
  const line = BEGIN_STARTED.exec(last);
  return line ? text.slice(0, tail + line.index) : text;
}
