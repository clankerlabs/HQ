// The shapes of credentials a public copy must not carry. A finding names the rule and the place, never the
// text it matched. A documented placeholder (a body of one repeated character, a run of x's, the word
// example) is not a credential and is let through; a made-up token of the real shape is refused.
// Plain Node, no dependency.

/**
 * How many characters of `body` lie in a run of at least 8 that is one character repeated or counts up one
 * step (abcdefgh, 0123456789): the part of it a person typed to make a sample.
 */
function patterned(body: string): number {
  const covered = new Array<boolean>(body.length).fill(false);
  for (const step of [0, 1]) {
    let start = 0;
    for (let i = 1; i <= body.length; i++) {
      const goes =
        i < body.length && body.charCodeAt(i) - body.charCodeAt(i - 1) === step;
      if (goes) continue;
      if (i - start >= 8) for (let k = start; k < i; k++) covered[k] = true;
      start = i;
    }
  }
  return covered.filter(Boolean).length;
}

/** Whether the whole body is one short unit written over and over (a typed sample, never a random key). */
function isPeriodic(body: string): boolean {
  for (let p = 1; p <= 12 && p * 2 <= body.length; p++)
    if (body.slice(p) === body.slice(0, body.length - p)) return true;
  return false;
}

/** A body that is obviously not a credential. */
export function isPlaceholder(body: string): boolean {
  // A mask, an ellipsis, a template slot: a sample written by a person.
  if (/\.{3}|…|<[^>]*>|\{\{|\$\{/.test(body)) return true;
  if (
    /example|placeholder|dummy|fake|redacted|changeme|your[-_]?(?:token|key)/i.test(
      body,
    )
  )
    return true;
  // One character over and over, a run of x's or stars, or a run of the alphabet or the digits is what a
  // person types to make a sample. It is a sample when it is most of the body: a real key that happens to
  // hold such a run somewhere inside it is still a key.
  const mask = body.match(/[xX*]{6,}/g) ?? [];
  const masked = Math.max(0, ...mask.map((m) => m.length));
  if (masked * 2 >= body.length) return true;
  if (patterned(body) * 2 >= body.length) return true;
  return isPeriodic(body);
}

/** The distinct kinds of character a body holds: lower, upper, digit. */
function mixed(body: string): boolean {
  return /[a-z]/.test(body) && /[A-Z]/.test(body) && /\d/.test(body);
}

/** Shannon entropy of a string, in bits per character. A random key is high; a word or a name is low. */
export function entropy(body: string): number {
  const counts = new Map<string, number>();
  for (const c of body) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values())
    h -= (n / body.length) * Math.log2(n / body.length);
  return h;
}

/** A body that reads as random: letters and digits both, and spread over many characters. */
function randomBody(body: string): boolean {
  if (!/\d/.test(body) || !/[A-Za-z]/.test(body)) return false;
  // Hex is limited to 4 bits a character, anything wider can reach 5 or more.
  return entropy(body) >= (/^[0-9a-fA-F]+$/.test(body) ? 3.3 : 4.0);
}

/**
 * A value assigned to a name that holds a secret reads as random. A hex value shorter than 40 characters is
 * not read as a secret: that is the size of a digest or of a marker a test plants, and a token of that size
 * has a prefix of its own (its shape is above).
 */
function random(body: string): boolean {
  if (/^[0-9a-fA-F]+$/.test(body) && body.length < 40) return false;
  return randomBody(body);
}

export interface TokenShape {
  id: string;
  rule: string;
  /** Finds the token; its body is capture group 1, else 2. */
  re: RegExp;
  /** An extra test on the body. */
  check?: (body: string) => boolean;
  /** The body cannot be a sample, so it is not tested for one. */
  noPlaceholder?: true;
}

export const TOKEN_SHAPES: readonly TokenShape[] = [
  {
    id: "token-github",
    rule: "a GitHub token",
    re: /\b(?:gh[pousr]_|github_pat_)([A-Za-z0-9_]{20,})/g,
  },
  {
    id: "token-aws",
    rule: "an AWS access key id",
    re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)([A-Z0-9]{16})\b/g,
  },
  {
    id: "token-cloudflare",
    rule: "a Cloudflare API token",
    // 40 characters of both cases and digits, on a line that names Cloudflare.
    re: /(?:cloudflare|cf[_-]?api)[^\n]{0,80}?(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{40})(?![A-Za-z0-9_-])/gi,
    check: mixed,
  },
  {
    id: "token-slack",
    rule: "a Slack token",
    re: /\b(?:xox[abprs]-|xapp-\d-)([A-Za-z0-9-]{10,})|hooks\.slack\.com\/services\/(T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,})/g,
  },
  {
    id: "token-stripe",
    rule: "a Stripe key",
    re: /\b(?:[sr]k_(?:live|test)_|whsec_)([A-Za-z0-9]{16,})/g,
  },
  {
    id: "token-anthropic",
    rule: "an Anthropic API key",
    re: /\bsk-ant-([A-Za-z0-9_-]{20,})/g,
  },
  {
    id: "token-openai",
    rule: "an OpenAI API key",
    re: /\bsk-(?!ant-)(?:proj-|svcacct-)?([A-Za-z0-9_-]{32,})/g,
    check: (body) => /\d/.test(body) && /[A-Za-z]/.test(body),
  },
  {
    id: "token-npm",
    rule: "an npm token",
    re: /\bnpm_([A-Za-z0-9]{36})\b/g,
  },
  {
    id: "token-jwt",
    rule: "a signed JSON web token",
    re: /\beyJ([A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
  },
  {
    id: "token-cloudflare-prefixed",
    rule: "a Cloudflare API token",
    re: /\bcf(?:ut|at|k)_([A-Za-z0-9]{36,})/g,
  },
  {
    id: "token-google",
    rule: "a Google API key or OAuth client secret",
    re: /\b(?:AIza([0-9A-Za-z_-]{35})|GOCSPX-([0-9A-Za-z_-]{28}))(?![0-9A-Za-z_-])/g,
  },
  {
    id: "token-hetzner",
    rule: "a Hetzner Cloud token",
    // 64 characters of both cases and digits, on a line that names Hetzner or hcloud.
    re: /(?:hetzner|hcloud)[^\n]{0,80}?(?<![A-Za-z0-9_-])([A-Za-z0-9]{64})(?![A-Za-z0-9_-])/gi,
    check: mixed,
  },
  {
    id: "token-neon",
    rule: "a Neon API key",
    re: /\bnapi_([a-z0-9]{40,})/g,
  },
  {
    id: "token-sentry",
    rule: "a Sentry token",
    re: /\b(?:sntrys_|sntryu_)([A-Za-z0-9+/=_-]{40,})/g,
  },
  {
    id: "token-sendgrid",
    rule: "a SendGrid API key",
    re: /\bSG\.([A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g,
  },
  {
    id: "token-twilio",
    rule: "a Twilio API key",
    re: /\bSK([0-9a-f]{32})\b/g,
    check: randomBody,
  },
  {
    id: "token-mailgun",
    rule: "a Mailgun API key",
    re: /\bkey-([0-9a-f]{32})\b/g,
    check: randomBody,
  },
  {
    id: "token-digitalocean",
    rule: "a DigitalOcean token",
    re: /\bdo[por]_v1_([a-f0-9]{64})\b/g,
  },
  {
    id: "token-docker",
    rule: "a Docker Hub token",
    re: /\bdckr_pat_([A-Za-z0-9_-]{20,})/g,
  },
  {
    id: "token-pypi",
    rule: "a PyPI token",
    re: /\bpypi-([A-Za-z0-9_-]{50,})/g,
  },
  {
    id: "token-gitlab",
    rule: "a GitLab token",
    re: /\bgl(?:pat|ptt|rt|dt|soat|cbt|ft|imt|agent)-([A-Za-z0-9_-]{20,})/g,
  },
  {
    id: "token-azure",
    rule: "an Azure storage key",
    re: /\bAccountKey=([A-Za-z0-9+/]{60,}={0,2})/g,
  },
  {
    id: "credential-in-url",
    rule: "a user name and password written into a URL",
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/?#@"'<>`]+:([^\s@/?#"'<>`]{8,})@[A-Za-z0-9[.-]/gi,
    // A password that names a variable or says what it is, or a short word, is a documented shape.
    check: (body) =>
      !/^[$%{(*]|^(?:password|passwd|secret|token|x-oauth-basic|pass(?:word)?[-_]?here)$/i.test(
        body,
      ) &&
      /[A-Za-z]/.test(body) &&
      /[\d\W]|[A-Z]/.test(body),
  },
  {
    id: "secret-assignment",
    rule: "a long random value assigned to a name that holds a key, token, secret or password",
    // key = value, "key": "value", KEY: value; the name says what it holds. The value is 24 or more
    // characters of one token alphabet and reads as random (a hash, an id or a reference does not: the
    // name of a hash or a digest is left out, and a reference to a stored value has a colon).
    re: /(?<![A-Za-z0-9])(?:[A-Za-z0-9_.-]*?)(?:api[_-]?key|token|secret|passw(?:or)?d|passwd|credential|private[_-]?key|access[_-]?key)(?![A-Za-z0-9_.-]*(?:hash|sha\d|digest|checksum|fingerprint|integrity|salt|from|file|name|path|url|ttl|count|days|seconds|limit|length|expiry|epoch)|[A-Za-z0-9_.-]*(?:id|ref|env)\b)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?([A-Za-z0-9+/_=-]{24,})(?![A-Za-z0-9+/_=-])/gi,
    check: random,
  },
  {
    id: "private-key",
    rule: "a private key",
    // A key is its body, not its header: a bare header (a one-line PEM stub in a test) does not count. The
    // body is at least about 40 base64 characters over one or more lines of any width (PKCS8, EC and
    // OpenSSH keys wrap differently), with a real newline or a written `\n` between them (a key in a JSON
    // string or an environment value).
    re: /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:\s|\\n)*((?:[A-Za-z0-9+/=]{20,}(?:\s|\\n)*){2,})/g,
    noPlaceholder: true,
  },
  {
    id: "encrypted-blob",
    rule: "an encrypted store blob",
    re: /\bsecure:([A-Za-z0-9+/=]{40,})/g,
    noPlaceholder: true,
  },
];

/** The token findings of a text; the matched text is never kept. */
export function findTokens(
  text: string,
): { shape: TokenShape; index: number }[] {
  const found: { shape: TokenShape; index: number }[] = [];
  for (const s of TOKEN_SHAPES) {
    for (const m of text.matchAll(s.re)) {
      const body = m[1] ?? m[2] ?? "";
      if (!s.noPlaceholder && isPlaceholder(body)) continue;
      if (s.check && !s.check(body)) continue;
      found.push({ shape: s, index: m.index });
    }
  }
  return found;
}
