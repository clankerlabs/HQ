// The names a public copy must not carry, DERIVED from the files of this repository, and the matcher that
// finds them. Nothing here is a list of today's names: a repository added to the fleet file, a host spec
// under hosts/, a value of the house set or a repository named in a page is denied the day it is added.
//
// `compileNames` turns the names into one matcher that is case-insensitive and finds each name
// written the other ways it travels: with a backslash before the dot, with a dash, an underscore or a
// space (or nothing) instead of the dot, in a URL, behind a hash and as a JSON key.
//
// Plain Node, no dependency, no `import.meta`: the guard tests of this repository load it too.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { escapeRegExp } from "./values.ts";
import { FLEET_FILE, fleetFileIn, hostsDirIn } from "./fleet-file.ts";
import { globToRegExp, type Manifest } from "./classify.ts";
import { REPLICA_FILE, readReplica } from "./config.ts";

/** The classes of a name: the id a finding carries, and the sentence that names the rule. */
export const NAME_CLASSES = {
  owner: "the source organisation",
  "source-repository": "the source repository",
  domain: "the source brand domain",
  sister: "the sister project",
  "fleet-repository": "a private repository of this fleet",
  login: "the maintainer's login",
  account: "the operator's account id",
  deployment: "a host, store or project name of this deployment",
  contact: "the source's contact address",
};
export type NameClass = keyof typeof NAME_CLASSES;

/** A name a copy must not carry. */
export interface Name {
  text: string;
  /** The rule that reports it. */
  cls: NameClass;
  /** The file it came from. */
  from: string;
}

/** A name as it is read, before the stems of the deployment's names are known. */
interface Candidate extends Name {
  /** It counts only when it carries one of those stems. */
  needsStem?: true;
}

/** A name the project publishes under; `exact` means the case is part of it. */
export interface PublicName {
  text: string;
  exact: boolean;
}

/**
 * The names that appear in no file of this repository, so no derivation can find them: the sister
 * service's own names. (The matcher finds each written without its dot too, as its repository is.)
 */
export const LITERAL_NAMES: readonly Name[] = [
  { text: ["clanker", "engineer"].join("."), cls: "sister", from: "literal" },
  { text: ["Clanker", "Engineer"].join(" "), cls: "sister", from: "literal" },
];

const HEX_ID = /^[0-9a-f]{32}$/i;
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Words too common to be a name, whatever file they come from. */
const GENERIC = new Set([
  "production",
  "staging",
  "preview",
  "main",
  "master",
  "default",
  "hosts",
  "github",
  "example",
]);

/**
 * Hosts that are no one's identity: where a copy's own documentation and schemas are served from, whoever owns
 * the copy (a copy's `docsUrl` and `schemaBase` are paths on them). A copy that is itself a source for a
 * copy would otherwise refuse the next copy for naming them.
 */
const PUBLIC_HOSTS = new Set(["github.com", "githubusercontent.com"]);

const read = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, "$2");
const stripComment = (v: string) => v.replace(/\s+#.*$/, "").trim();

/** The registrable domain of a host name (its last two labels), or null. */
function registrable(host: string): string | null {
  const labels = host.toLowerCase().split(".");
  return labels.length >= 2 ? labels.slice(-2).join(".") : null;
}

/** Every file under `dir` with the extension, relative paths (a folder that is not there has none). */
function listFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const n of entries) {
      if (n === "node_modules" || n === ".git") continue;
      const p = path.join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith(ext)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * The names the project publishes under: the brand's name and package, read from the SOURCE's own
 * `replica.json` (the copy's file carries no brand). They are the project's public names, so the derived
 * names that equal them are not leaks.
 */
export function publicNames(source: string): PublicName[] {
  const { brand } = readReplica(source);
  const names: PublicName[] = [];
  if (brand?.name) names.push({ text: brand.name, exact: true });
  if (brand?.package) names.push({ text: brand.package, exact: false });
  return names;
}

/**
 * The house sets: the standard sets (under `standardSets` of replica.json) that the export manifest
 * leaves out of the copy. Their values are the house's own accounts and stores.
 */
function houseSetValues(
  source: string,
  manifest: Manifest | null,
): { value: string; from: string }[] {
  const { standardSets = ["packages/common/standards"] } = readReplica(source);
  const excludes = (manifest?.exclude ?? []).map(globToRegExp);
  const out: { value: string; from: string }[] = [];
  for (const dir of standardSets) {
    for (const file of listFiles(path.join(source, dir), ".json")) {
      const rel = path.relative(source, file).split(path.sep).join("/");
      if (!excludes.some((re) => re.test(rel))) continue;
      let set: { values?: Record<string, { default?: unknown } | null> };
      try {
        set = JSON.parse(read(file) ?? "{}");
      } catch {
        continue;
      }
      for (const v of Object.values(set.values ?? {}))
        if (typeof v?.default === "string" && v.default)
          out.push({ value: v.default, from: rel });
    }
  }
  return out;
}

/** The scalars a YAML line holds: `key: value`, `key: [a, b]`, `key: { a: b }` (values only). */
function scalars(rest: string): string[] {
  const v = stripComment(rest);
  if (!v || v === "|" || v === ">") return [];
  if (v.startsWith("[") && v.endsWith("]"))
    return v
      .slice(1, -1)
      .split(",")
      .map((x) => unquote(x))
      .filter(Boolean);
  if (v.startsWith("{")) return [];
  return [unquote(v)];
}

/** The name a scalar is, or null when it is not an identity of the deployment. */
function identityOf(
  value: string,
  from: string,
  { hostKey = false }: { hostKey?: boolean } = {},
): Candidate | null {
  if (!value || /^(secret:|\.{0,2}\/|\{|<|\$|true$|false$|\d+$)/i.test(value))
    return null;
  if (HEX_ID.test(value)) return { text: value, cls: "account", from };
  if (HOSTNAME.test(value)) {
    const domain = registrable(value);
    return domain ? { text: domain, cls: "domain", from } : null;
  }
  // A bare name is the deployment's only when it carries one of the stems the deployment's names start with.
  if (hostKey && value.length >= 5 && /[-_]/.test(value))
    return { text: value, cls: "deployment", from, needsStem: true };
  return null;
}

/** The names of the fleet file: repositories, organisations, logins, the pod's default. */
function fleetNames(source: string): { names: Candidate[]; egress: string[] } {
  const names: Candidate[] = [];
  const egress: string[] = [];
  const text = read(fleetFileIn(source)) ?? "";
  let usersIndent = -1;
  let loginIndent = -1;
  let egressIndent = -1;
  for (const line of text.split("\n")) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (usersIndent >= 0 && indent <= usersIndent) {
      usersIndent = -1;
      loginIndent = -1;
    }
    if (egressIndent >= 0 && indent <= egressIndent) egressIndent = -1;
    const m = /^\s*(?:-\s+)?([A-Za-z][A-Za-z0-9_-]*|"[^"]+"):\s*(.*)$/.exec(
      line,
    );
    if (!m) continue;
    const key = m[1]!.replace(/"/g, "");
    const rest = m[2]!;
    // The keys of the `users:` block, one level deep: a login.
    if (usersIndent >= 0 && indent > usersIndent) {
      if (loginIndent < 0) loginIndent = indent;
      if (indent === loginIndent)
        names.push({ text: key, cls: "login", from: FLEET_FILE });
    }
    if (egressIndent >= 0 && indent > egressIndent)
      for (const h of scalars(rest)) egress.push(h.replace(/^\*\./, ""));
    if (key === "users") usersIndent = indent;
    if (key === "egressSecrets") egressIndent = indent;
    if (key === "url") {
      const g = /github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(
        unquote(stripComment(rest)),
      );
      if (g) {
        names.push({ text: g[1]!, cls: "owner", from: FLEET_FILE });
        names.push({
          text: `${g[1]}/${g[2]}`,
          cls: "fleet-repository",
          from: FLEET_FILE,
        });
        names.push({
          text: g[2]!,
          cls: "fleet-repository",
          from: FLEET_FILE,
          needsStem: true,
        });
      }
    }
    if (key === "org")
      for (const v of scalars(rest))
        names.push({ text: v, cls: "owner", from: FLEET_FILE });
    if (key === "default")
      for (const v of scalars(rest))
        if (SLUG.test(v))
          names.push({ text: v, cls: "fleet-repository", from: FLEET_FILE });
  }
  return { names, egress };
}

/** The names of the host specs: accounts, zones, name prefixes, state apps, gateway hosts. */
function hostNames(source: string): Candidate[] {
  const names: Candidate[] = [];
  const KEYS = new Set([
    "accountId",
    "zoneId",
    "zoneIds",
    "namePrefix",
    "app",
    "host",
    "zones",
    "domain",
    "domains",
    "hostname",
  ]);
  for (const file of listFiles(hostsDirIn(source), ".yml")) {
    const rel = path.relative(source, file).split(path.sep).join("/");
    for (const line of (read(file) ?? "").split("\n")) {
      if (/^\s*#/.test(line)) continue;
      const m = /^\s*(?:-\s+)?([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
      if (!m || !KEYS.has(m[1]!)) continue;
      const hostKey = m[1] === "namePrefix" || m[1] === "app";
      for (const v of scalars(m[2]!)) {
        const n = identityOf(v, rel, { hostKey });
        if (n) names.push(n);
      }
    }
  }
  return names;
}

/** The quoted literals of the environment file that name the house (a project, a mailbox, a host). */
function configNames(
  source: string,
  stems: readonly string[],
  publicNorm: ReadonlySet<string>,
): Candidate[] {
  const text = read(path.join(source, "orchestrator.config.ts"));
  const names: Candidate[] = [];
  if (!text) return names;
  for (const m of text.matchAll(/"([^"\s\n]{5,80})"/g)) {
    const lit = m[1]!;
    if (lit.startsWith("@") || lit.startsWith(".")) continue;
    const mail = /^[^@/]+@([A-Za-z0-9.-]+\.[a-z]{2,})$/i.exec(lit);
    const url = /^https?:\/\/([^/:]+)/i.exec(lit);
    const candidate = url && !mail ? url[1]! : lit;
    const n = norm(candidate);
    if (!stems.some((s) => n.includes(s))) continue;
    if (publicNorm.has(n)) continue;
    if (mail)
      names.push({ text: lit, cls: "contact", from: "orchestrator.config.ts" });
    else if (HOSTNAME.test(candidate)) {
      const d = registrable(candidate);
      if (d)
        names.push({ text: d, cls: "domain", from: "orchestrator.config.ts" });
    } else
      names.push({
        text: lit,
        cls: "deployment",
        from: "orchestrator.config.ts",
      });
  }
  return names;
}

/** The repositories of a source organisation that pages name (`owner/name`, never a package or an image path). */
function pageNames(source: string, owners: readonly string[]): Candidate[] {
  const names: Candidate[] = [];
  const files = [
    ...listFiles(path.join(source, "docs"), ".md"),
    path.join(source, "README.md"),
    path.join(source, "CLAUDE.md"),
  ];
  for (const owner of owners) {
    const re = new RegExp(
      `(?<![@\\w./-])${escapeRegExp(owner)}/([A-Za-z0-9][A-Za-z0-9._-]{4,})`,
      "gi",
    );
    for (const file of files) {
      const text = read(file);
      if (!text) continue;
      const rel = path.relative(source, file).split(path.sep).join("/");
      for (const m of text.matchAll(re)) {
        const repo = m[1]!
          .replace(/[.,;:]+$/, "")
          .replace(/\.(git|md|ya?ml|json|ts|mjs|sh)$/i, "");
        if (/^\.?github$/i.test(repo) || repo.length < 5) continue;
        names.push({
          text: `${owner}/${repo}`,
          cls: "fleet-repository",
          from: rel,
        });
      }
    }
  }
  return names;
}

/** The characters two normalised names start with in common. */
function commonPrefix(a: string, b: string): number {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  return k;
}

/** Whether a bare name carries a stem of the deployment's names: holds one, or starts like one (5 characters). */
function carriesStem(text: string, stems: readonly string[]): boolean {
  const n = norm(text);
  return stems.some((s) => n.includes(s) || commonPrefix(n, s) >= 5);
}

/**
 * Splits a name into its words: at a separator, and at a lower-to-upper change. A name with a prefix in
 * common with another name (acmelabs, acmenet, acmeworks) is also split after that prefix, so
 * `acme.works` and `Acme Labs` are found beside `acmeworks` and `acmelabs`.
 */
function wordsOf(name: string, prefixes: readonly string[] = []): string[] {
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s._\-/:\\@]+/)
    .filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    const prefix = prefixes.find(
      (p) => lower.length > p.length && lower.startsWith(p),
    );
    if (prefix) {
      out.push(part.slice(0, prefix.length), part.slice(prefix.length));
    } else out.push(part);
  }
  return out;
}

/**
 * The prefixes (at least 5 characters) the names of a repository start with in common: the longest prefix
 * two single-word names share, and the first word of a name written in words (`acme.net`) when a
 * single-word name starts with it (`acmelabs`). The second kind is what lets a one-word name be found
 * written in words, whatever the other names of the fleet are.
 */
function sharedPrefixes(texts: readonly string[]): string[] {
  const singles = [
    ...new Set(
      texts.filter((t) => /^[A-Za-z]+$/.test(t)).map((t) => t.toLowerCase()),
    ),
  ];
  const found = new Set<string>();
  for (const [i, a] of singles.entries())
    for (const b of singles.slice(i + 1)) {
      const shared = commonPrefix(a, b);
      if (shared >= 5) found.add(a.slice(0, shared));
    }
  for (const text of texts) {
    const word = wordsOf(text)[0];
    if (!word || !/^[A-Za-z]{5,}$/.test(word) || word.length === text.length)
      continue;
    const lower = word.toLowerCase();
    if (singles.some((t) => t.length > lower.length && t.startsWith(lower)))
      found.add(lower);
  }
  return [...found];
}

/** What can sit between two words of a name: a dot, escaped or not, a dash, an underscore, a space, a slash, an encoded one, or nothing. */
const SEPARATOR = String.raw`(?:\\{0,2}[._\- /:]|%2[eE]|%20|\\{1,2}u002[eE])?`;

/** The regular expression source of one name: its words, joined by any separator, any case. */
function nameSource(words: readonly string[]): string {
  return words.map(escapeRegExp).join(SEPARATOR);
}

/**
 * The names of this repository that a public copy must not carry. `source` is the repository root;
 * `manifest` its export manifest (which says which standard sets the copy leaves out).
 * One per distinct name and class.
 */
export function deriveNames(source: string, manifest: Manifest | null): Name[] {
  const out: Candidate[] = [];
  const add = (n: Candidate) => out.push(n);

  const replica = readReplica(source);
  const slug = replica.engineRepository ?? "";
  const [engineOwner, engineRepo] = slug.split("/");
  if (engineOwner) add({ text: engineOwner, cls: "owner", from: REPLICA_FILE });
  if (slug.includes("/"))
    add({ text: slug, cls: "source-repository", from: REPLICA_FILE });
  if (engineRepo)
    add({
      text: engineRepo,
      cls: "fleet-repository",
      from: REPLICA_FILE,
      needsStem: true,
    });
  const ns = /^(?:[a-z0-9.-]+\/)?([^/]+)/i.exec(replica.imageNamespace ?? "");
  if (ns) add({ text: ns[1]!, cls: "owner", from: REPLICA_FILE });
  for (const key of ["docsUrl", "schemaBase", "defaultApiOrigin"] as const) {
    const h = /^https?:\/\/([^/:]+)/i.exec(replica[key] ?? "");
    const d = h && registrable(h[1]!);
    if (d && !PUBLIC_HOSTS.has(d))
      add({ text: d, cls: "domain", from: REPLICA_FILE });
  }

  for (const v of houseSetValues(source, manifest)) {
    const n = identityOf(v.value, v.from, { hostKey: true });
    if (n) add(n);
  }

  const fleet = fleetNames(source);
  fleet.names.forEach(add);
  hostNames(source).forEach(add);

  // The stems the house's own names start with: a literal or a host that carries one is the house's.
  const base = out
    .filter((n) => !n.needsStem && n.cls !== "account")
    .map((n) => n.text);
  const stems = [
    ...new Set([
      ...base.map(norm).filter((n) => n.length >= 6),
      ...sharedPrefixes(
        out.filter((n) => n.cls !== "account").map((n) => n.text),
      ).map(norm),
    ]),
  ];
  for (const host of fleet.egress) {
    const d = registrable(host);
    const label = norm(d?.split(".")[0] ?? "");
    if (d && label.length >= 5 && stems.some((s) => s.startsWith(label)))
      add({ text: d, cls: "sister", from: FLEET_FILE });
  }
  configNames(
    source,
    stems,
    new Set(publicNames(source).map((p) => norm(p.text))),
  ).forEach(add);
  const owners = [
    ...new Set(out.filter((n) => n.cls === "owner").map((n) => n.text)),
  ];
  pageNames(source, owners).forEach(add);
  LITERAL_NAMES.forEach(add);

  // One name written two ways is one name; the class that says most about it names it.
  const order = Object.keys(NAME_CLASSES);
  out.sort((a, b) => order.indexOf(a.cls) - order.indexOf(b.cls));
  const seen = new Set<string>();
  return out
    .filter((n) => !n.needsStem || carriesStem(n.text, stems))
    .map(({ text, cls, from }) => ({ text, cls, from }))
    .filter((n) => {
      const key = `${norm(n.text)}\0${/[/@]/.test(n.text) ? n.text.toLowerCase() : ""}`;
      if (!n.text || seen.has(key) || n.text.length < 4) return false;
      if (GENERIC.has(norm(n.text))) return false;
      seen.add(key);
      return true;
    });
}

/**
 * The declared deployment values of ONE target (its domain, its project: the `values` of the source's
 * `replicas` entry), checked before the gate lifts them. A value is a literal of at least 4 characters with
 * no space and no control character, and a value is never a pattern: it lifts the text it is and nothing
 * else. Returns the list without duplicates; throws on anything else, never naming the value.
 */
export function declaredValues(values: unknown = []): string[] {
  if (!Array.isArray(values))
    throw new Error("the declared values of a target are a list of literals");
  const out: string[] = [];
  values.forEach((v: unknown, i) => {
    if (
      typeof v !== "string" ||
      v.length < 4 ||
      v.length > 253 ||
      /\s/.test(v) ||
      [...v].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    )
      throw new Error(
        `declared value #${i + 1} is not a literal of 4 to 253 characters with no space`,
      );
    if (!out.includes(v)) out.push(v);
  });
  return out;
}

/** The names of a copy as one matcher (`compileNames`). */
export interface CompiledNames {
  entries: (Name & { re: RegExp })[];
  /** Any of the names, or null when there is none. */
  all: RegExp | null;
  allowed: readonly PublicName[];
  /** The literals the target declares. */
  declared: RegExp[];
}

/** What of the names a target may carry. */
export interface NameExceptions {
  allowed?: readonly PublicName[];
  targetOwner?: string | undefined;
  allowValues?: readonly string[] | undefined;
}

/**
 * Compiles names into one matcher. `allowed` is the public names (`publicNames`); a match that is exactly
 * one of them, at a word boundary, is the project's own name and not a finding. `targetOwner` lifts the
 * names of the organisation the copy is published under, and only those: the source repository stays
 * refused by its full path. `allowValues` (`declaredValues`) lifts the literals one target declares: a
 * match lying wholly inside an occurrence of one of them (any case, not part of a longer word) is that
 * target's own value and not a finding; every other occurrence of the same name stays one.
 */
export function compileNames(
  names: readonly Name[],
  { allowed = [], targetOwner, allowValues = [] }: NameExceptions = {},
): CompiledNames {
  const lifted = targetOwner ? norm(targetOwner) : null;
  const kept = names.filter(
    (n) => !(n.cls === "owner" && lifted && norm(n.text) === lifted),
  );
  const declared = declaredValues(allowValues).map(
    (v) =>
      new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(v)}(?![A-Za-z0-9])`, "gi"),
  );
  const prefixes = sharedPrefixes(kept.map((n) => n.text));
  // The longest name first, so a name that holds another is found whole.
  const spelled = kept
    .map((n) => ({
      name: n,
      pattern: `(?:${nameSource(wordsOf(n.text, prefixes))})`,
    }))
    .sort((a, b) => norm(b.name.text).length - norm(a.name.text).length);
  const entries = spelled.map(({ name, pattern }) => ({
    ...name,
    re: new RegExp(`^${pattern}$`, "i"),
  }));
  const all = spelled.length
    ? new RegExp(spelled.map((s) => s.pattern).join("|"), "gi")
    : null;
  return { entries, all, allowed, declared };
}

const ALNUM = /[A-Za-z0-9]/;

/** Whether the match at [start, end) is one of the project's own public names, bounded as a word. */
function isPublicName(
  text: string,
  start: number,
  end: number,
  allowed: readonly PublicName[],
): boolean {
  const m = text.slice(start, end);
  const before = text[start - 1] ?? "";
  const after = text[end] ?? "";
  for (const a of allowed) {
    if (a.exact ? m !== a.text : m.toLowerCase() !== a.text.toLowerCase())
      continue;
    const camel = /[a-z]/.test(m) && /[A-Z]/.test(after);
    const camelBefore = /^[A-Z]/.test(m) && /[a-z]/.test(before);
    if (ALNUM.test(before) && !camelBefore) continue;
    if (ALNUM.test(after) && !camel) continue;
    // A name with a dot in it is a brand, not an address: not behind a slash, an at sign or a dot, not before a path.
    if (/\./.test(a.text)) {
      if (/[/@.]/.test(before)) continue;
      if (/^\/|^\.[A-Za-z0-9]/.test(text.slice(end, end + 2))) continue;
    }
    return true;
  }
  return false;
}

/** Replaces `@scope/name` (a package of the owner's namespace, rewritten by the export) with spaces. */
export function withoutScopes(text: string, owners: readonly string[]): string {
  let out = text;
  for (const o of owners)
    out = out.replace(
      new RegExp(`@${escapeRegExp(o)}/[a-z0-9][a-z0-9-]*`, "gi"),
      (m) => " ".repeat(m.length),
    );
  return out;
}

/** Where a name stands in a text, and its class. Never the text itself. */
export interface NameFinding {
  index: number;
  length: number;
  cls: NameClass;
}

/** The names found in a text. */
export function findNames(
  text: string,
  compiled: CompiledNames,
): NameFinding[] {
  const found: NameFinding[] = [];
  if (!compiled.all) return found;
  // Where the target's own declared values stand in this text, found only when there is a match to judge.
  let declared: { from: number; to: number }[] | undefined;
  for (const m of text.matchAll(compiled.all)) {
    const start = m.index;
    const end = start + m[0].length;
    if (m[0].length === 0) continue;
    const entry = compiled.entries.find((e) => e.re.test(m[0]));
    if (!entry) continue;
    if (isPublicName(text, start, end, compiled.allowed)) continue;
    if (compiled.declared.length) {
      declared ??= compiled.declared.flatMap((re) =>
        [...text.matchAll(re)].map((d) => ({
          from: d.index,
          to: d.index + d[0].length,
        })),
      );
      if (declared.some(({ from, to }) => start >= from && end <= to)) continue;
    }
    found.push({ index: start, length: m[0].length, cls: entry.cls });
  }
  return found;
}

/** The whole word, address or host a match at [start, end) sits in. */
function tokenAround(text: string, start: number, end: number): string {
  const inWord = /[A-Za-z0-9._@-]/;
  let a = start;
  let b = end;
  while (a > 0 && inWord.test(text.charAt(a - 1))) a--;
  while (b < text.length && inWord.test(text.charAt(b))) b++;
  return text.slice(a, b);
}

/**
 * The names of the deployment found in a SOURCE text (before any rewrite) that sit inside a longer word or
 * host: as `name-embedded` findings. A name that stands alone (`@scope`,
 * `name`, `name.git`, a host written under a wildcard) is what the reviewed rewrites exist for, and what the
 * gate finds in the copy if one is missed; a name that is a PART of another token is replaced inside it, and
 * the other part (a subdomain, a prefix) would vanish from the copy with it. `rewritten` is the tokens the manifest has reviewed (`used` says
 * which of them this text held, so a list entry that matches nothing can be refused). `phrases` is what the
 * manifest's own reviewed rewrites replace: a name inside one of those phrases is reviewed already.
 */
export function findEmbedded(
  text: string,
  compiled: CompiledNames,
  rewritten: readonly string[] = [],
  phrases: readonly string[] = [],
): { found: { id: string; index: number }[]; used: Set<string> } {
  const reviewed = new Set(rewritten.map((t) => t.toLowerCase()));
  const found: { id: string; index: number }[] = [];
  const used = new Set<string>();
  const lower = text.toLowerCase();
  const inPhrase = (start: number, end: number) =>
    phrases.some((p) => {
      const q = p.toLowerCase();
      for (let at = lower.indexOf(q); at >= 0; at = lower.indexOf(q, at + 1))
        if (at <= start && end <= at + q.length) return true;
      return false;
    });
  for (const f of findNames(text, compiled)) {
    const token = tokenAround(text, f.index, f.index + f.length);
    const bare = token
      .replace(/^[@.]+/, "")
      .replace(/\.+$/, "")
      .replace(/\.git$/i, "");
    if (norm(bare) === norm(text.slice(f.index, f.index + f.length))) continue;
    // A name that starts a camelCase identifier (`clankerSpec`) is rewritten whole, by design: what vanishes
    // is the part of a token a separator joins to it (`api.name.test`, `name-prod`, `user@name.test`).
    if (!/[._@-]/.test(bare)) continue;
    if (reviewed.has(bare.toLowerCase())) used.add(bare.toLowerCase());
    else if (inPhrase(f.index, f.index + f.length)) continue;
    else found.push({ id: "name-embedded", index: f.index });
  }
  return { found, used };
}
