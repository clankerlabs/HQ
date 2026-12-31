// The positive rules of the leak gate. The rules of `deny.ts` and `tokens.ts` refuse what is KNOWN (the
// names derived from the source's files, the shapes of prefixed credentials); these refuse what is
// UNKNOWN and public-looking: an email address, a public IPv4 address, a 32-character hex id, a long random
// literal with no prefix, and the host names of a tailnet or a database service. A file that carries one
// is refused unless the manifest lists that exact literal (`gate.allow`, one reviewed entry each), so a new
// file under a broad export glob cannot publish a person, a machine or a key nobody named.
//
// A finding names the rule and the place, never the text it matched. What the manifest lists is matched by
// the SHA-256 of the literal (`fingerprint`), so the gate holds no list of the values it protects: an entry
// for a random literal carries the hash and not the literal. Plain Node, no dependency, no `import.meta`.
import { sha256 } from "./values.ts";
import type { AllowEntry } from "./classify.ts";
import { entropy, isPlaceholder } from "./tokens.ts";

/** The positive rules: id, and the sentence a finding carries (what it is, and how to fix it). */
export const POSITIVE_SHAPES = [
  {
    id: "public-email",
    rule: "an email address outside the example domains (write name@example.com, or list the reviewed address in gate.allow with its value)",
  },
  {
    id: "public-ip",
    rule: "a public IPv4 address (write a documentation address, 192.0.2.x, 198.51.100.x or 203.0.113.x, or list the reviewed address in gate.allow with its value)",
  },
  {
    id: "hex-id",
    rule: "a 32-character hex id, such as an account, zone or trace id (write an obvious placeholder, 0123456789abcdef0123456789abcdef, or list the reviewed literal in gate.allow with the sha256 the finding prints)",
  },
  {
    id: "hex-digest",
    rule: "a 40- or 64-character hex string that its line does not call a digest (say what it is on its line: sha, digest, checksum, commit; or list the file, or the literal's sha256, in gate.allow)",
  },
  {
    id: "random-literal",
    rule: "a random-looking literal of 40 characters or more with no prefix, which may be a key (remove it, or list the reviewed literal in gate.allow with the sha256 the finding prints)",
  },
  {
    id: "host-tailnet",
    rule: "a tailnet host name, *.ts.net (write <your-tailnet>.ts.net, or list the reviewed placeholder in gate.allow with its value)",
  },
  {
    id: "host-neon",
    rule: "a Neon database host name, *.neon.tech (write <your-endpoint>.neon.tech, or list the reviewed placeholder in gate.allow with its value)",
  },
  {
    id: "name-embedded",
    rule: "a name of this deployment inside a longer word or host name, which the export's reviewed rewrites would turn into another and hide (rename it, or list the whole token in gate.rewritten)",
  },
];

/**
 * How an `allow` entry for a rule names what it lifts: `value` (a literal that is public by nature: an
 * address, a host name), `sha256` (a literal that may be a secret, kept as its hash) or, for the digests of
 * a file, a `path`. A rule not here has no literal to name: its
 * entry is one file and one rule.
 */
export const ALLOW_FORM: Readonly<
  Record<string, "value" | "sha256" | "path-or-sha256" | undefined>
> = {
  "public-email": "value",
  "public-ip": "value",
  "host-tailnet": "value",
  "host-neon": "value",
  "hex-id": "sha256",
  "random-literal": "sha256",
  "hex-digest": "path-or-sha256",
};

/** The SHA-256 of a literal as the rule reads it: lower case for everything but a random literal. */
export function fingerprint(rule: string, literal: string): string {
  const text = rule === "random-literal" ? literal : literal.toLowerCase();
  return sha256(text);
}

// ---- email --------------------------------------------------------------------------------------------

const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])/g;

/** Top-level names the standards keep for examples and tests (RFC 2606, 6761). */
const RESERVED_TLDS = new Set(["example", "test", "invalid", "localhost"]);
/** Registered names that exist to be used in examples (RFC 2606), and GitHub's own no-reply names. */
const EXAMPLE_DOMAINS = [
  "example.com",
  "example.org",
  "example.net",
  "users.noreply.github.com",
];

/** Whether a mail domain is one an example may use. */
function isExampleDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  const tld = d.slice(d.lastIndexOf(".") + 1);
  if (RESERVED_TLDS.has(tld)) return true;
  return EXAMPLE_DOMAINS.some((e) => d === e || d.endsWith(`.${e}`));
}

// ---- IPv4 ---------------------------------------------------------------------------------------------

const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV4 = new RegExp(
  String.raw`(?<![0-9A-Za-z.])${OCTET}(?:\.${OCTET}){3}(?![0-9A-Za-z]|\.\d)`,
  "g",
);

/**
 * The ranges an example, a test or a network plan may name without naming a machine: this network, private,
 * shared (carrier-grade NAT, which a tailnet uses), loopback, link-local, the documentation ranges, the
 * benchmarking range, and everything from 224 up (multicast, reserved, the broadcast address, a netmask).
 */
const NON_PUBLIC: readonly (readonly [prefix: number[], bits: number])[] = [
  [[0], 8],
  [[10], 8],
  [[100, 64], 10],
  [[127], 8],
  [[169, 254], 16],
  [[172, 16], 12],
  [[192, 0, 2], 24],
  [[192, 168], 16],
  [[198, 18], 15],
  [[198, 51, 100], 24],
  [[203, 0, 113], 24],
  [[224], 4],
];

/** Whether a dotted address lies in a range an example may name. */
function isNonPublicIp(address: string): boolean {
  const n =
    address.split(".").reduce((sum, octet) => (sum << 8) | Number(octet), 0) >>>
    0;
  return NON_PUBLIC.some(([prefix, bits]) => {
    const base = prefix.reduce((a, b, i) => a | (b << (24 - 8 * i)), 0) >>> 0;
    const mask = (~0 << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === (base & mask) >>> 0;
  });
}

// ---- hex, random --------------------------------------------------------------------------------------

const HEX_ID = /(?<![A-Za-z0-9])[0-9A-Fa-f]{32}(?![A-Za-z0-9])/g;
const HEX_DIGEST =
  /(?<![A-Za-z0-9])(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})(?![A-Za-z0-9])/g;
const LONG_RUN = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{40,}(?![A-Za-z0-9+/_-])/g;

/** Files whose hashes are the point: the lockfiles of the package managers. Their digests are never a finding. */
const LOCKFILE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|flake\.lock)$/;
/** A line that says what a hex string is: a digest, a pinned commit, a key's fingerprint. */
const DIGEST_WORD =
  /sha\d*|digest|checksum|integrity|fingerprint|commit|checkout|\buses:|\boid\b|\brev\b|pinned?|hash|\btree\b|\bref\b/i;
/** The prefix of a hex digest: after an `@` (`uses: x@<sha>`), or `sha256:`, `sha1-`. */
const DIGEST_PREFIX = /(?:@|sha\d*[:=-])$/i;
/** A subresource-integrity or content digest written with its algorithm: `sha256-<base64>`. */
const ALGORITHM_PREFIX = /^sha(?:1|224|256|384|512)[-:]/i;

/**
 * Whether a run of token characters reads as a random key: letters and at least one other kind of
 * character class (mixed case, or digits with letters), spread over many characters, and not a sample a
 * person typed. A word, a path, a kebab-case name or a hash of a lockfile entry has a low entropy or one
 * class only. Hex is never read here (it is a digest or an id: `hex-id`, `hex-digest`).
 */
function looksRandom(body: string): boolean {
  if (/^[0-9A-Fa-f]+$/.test(body)) return false;
  if (ALGORITHM_PREFIX.test(body)) return false;
  const lower = /[a-z]/.test(body);
  const upper = /[A-Z]/.test(body);
  const digit = /\d/.test(body);
  if (!(lower || upper) || [lower, upper, digit].filter(Boolean).length < 2)
    return false;
  if (isPlaceholder(body)) return false;
  // A path (`com/client/v4/accounts/...`) is words between slashes; a key with slashes has no such parts.
  const parts = body.split("/");
  if (parts.length > 2 && parts.every((p) => p.length <= 24)) return false;
  return entropy(body) >= 4.3;
}

// ---- hosts --------------------------------------------------------------------------------------------

const HOST_TAILNET =
  /(?<![A-Za-z0-9-])(?:[A-Za-z0-9-]+\.)+ts\.net(?![A-Za-z0-9-])/gi;
const HOST_NEON =
  /(?<![A-Za-z0-9-])(?:[A-Za-z0-9-]+\.)+neon\.tech(?![A-Za-z0-9-])/gi;

export interface PositiveFinding {
  id: string;
  index: number;
  /** The SHA-256 of the literal: how an allow entry names it. */
  fp: string;
  detail: string;
}

/**
 * The positive findings of a text. `detail` carries the hash only where the literal may be a secret (the
 * maintainer needs it to write the entry, and a hash of a random literal gives nothing away). The matched
 * text is never kept. `file` is the path of the text: a lockfile is read for nothing but hosts.
 */
export function findPositive(
  text: string,
  { file = "" }: { file?: string } = {},
): PositiveFinding[] {
  const found: PositiveFinding[] = [];
  const add = (
    id: string,
    index: number,
    literal: string,
    withHash = false,
  ) => {
    const fp = fingerprint(id, literal);
    found.push({ id, index, fp, detail: withHash ? `sha256 ${fp}` : "" });
  };
  const lockfile = LOCKFILE.test(file);
  for (const m of text.matchAll(EMAIL)) {
    if (lockfile) continue;
    const [local = "", domain = ""] = m[0].split("@");
    if (isExampleDomain(domain)) continue;
    add("public-email", m.index, `${local.replace(/^[._%+-]+/, "")}@${domain}`);
  }
  for (const m of text.matchAll(IPV4)) {
    if (!isNonPublicIp(m[0])) add("public-ip", m.index, m[0]);
  }
  // The tailnet is the name before `.ts.net`; the machine names in front of it are not read.
  for (const m of text.matchAll(HOST_TAILNET))
    add("host-tailnet", m.index, m[0].split(".").slice(-3).join("."));
  for (const m of text.matchAll(HOST_NEON)) add("host-neon", m.index, m[0]);
  if (lockfile) return found;
  for (const m of text.matchAll(HEX_ID)) {
    if (!isPlaceholder(m[0])) add("hex-id", m.index, m[0], true);
  }
  for (const m of text.matchAll(HEX_DIGEST)) {
    if (isPlaceholder(m[0])) continue;
    const start = text.lastIndexOf("\n", m.index) + 1;
    const end = text.indexOf("\n", m.index);
    const line = text.slice(start, end < 0 ? undefined : end);
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    if (DIGEST_PREFIX.test(before) || DIGEST_WORD.test(line)) continue;
    add("hex-digest", m.index, m[0], true);
  }
  for (const m of text.matchAll(LONG_RUN)) {
    if (looksRandom(m[0])) add("random-literal", m.index, m[0], true);
  }
  return found;
}

/**
 * Whether an allow entry covers a finding `{ id, path, fp }`. An entry for a
 * rule with no literal lifts it in one file. An entry for a positive rule lifts one literal (its `value`, or the `sha256` of it) in every file, or
 * in the `path` / `paths` it names; a digest entry without a literal lifts the hex digests of its file. A
 * positive rule's entry that names no literal covers nothing: the manifest reader refuses it, and so does this.
 */
export function covers(
  a: AllowEntry,
  f: { id: string; path: string; fp?: string | undefined },
): boolean {
  if (a.rule !== f.id) return false;
  if (a.path !== undefined && a.path !== f.path) return false;
  if (a.paths && !a.paths.includes(f.path)) return false;
  if (a.value !== undefined) return fingerprint(a.rule, a.value) === f.fp;
  if (a.sha256 !== undefined) return a.sha256 === f.fp;
  const form = ALLOW_FORM[a.rule];
  return (!form || form === "path-or-sha256") && a.path !== undefined;
}
