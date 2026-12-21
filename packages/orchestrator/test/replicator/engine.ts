/**
 * The replicator's plain Node files (`../../replicator/*.mjs`), loaded for the tests with Node's own
 * `require`: the jest runtime of this package is CommonJS and cannot load an ES module, and Node 22 can
 * `require` one. The types are written here, as the files have no declarations of their own.
 */
import * as path from "node:path";

// Node's own module loader, not the test runner's: the runner's `createRequire` is its own `require`.
const native = process
  .getBuiltinModule("node:module")
  .createRequire(__filename);

/**
 * Rebuilds a value the files returned out of this test's own arrays, objects, maps and sets. A value made
 * by Node's loader has the prototypes of Node's realm, and the tests compare with `assert.deepEqual`, which
 * refuses two values whose prototypes are another realm's. Everything else (a buffer, an expression) is
 * kept.
 */
function rehome(value: unknown): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(rehome(item));
    return out;
  }
  if (
    value instanceof Map ||
    Object.prototype.toString.call(value) === "[object Map]"
  ) {
    const out = new Map<unknown, unknown>();
    for (const [k, v] of value as Map<unknown, unknown>)
      out.set(rehome(k), rehome(v));
    return out;
  }
  if (Object.prototype.toString.call(value) === "[object Set]") {
    const out = new Set<unknown>();
    for (const v of value as Set<unknown>) out.add(rehome(v));
    return out;
  }
  if (typeof value === "object" && value !== null) {
    const proto: unknown = Object.getPrototypeOf(value);
    const plain =
      proto === null ||
      (typeof proto === "object" &&
        Object.getPrototypeOf(proto) === null &&
        Object.prototype.toString.call(value) === "[object Object]");
    if (!plain) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = rehome(v);
    return out;
  }
  return value;
}

const load = <T>(rel: string): T => {
  const mod = native(
    path.join(__dirname, "..", "..", "replicator", rel),
  ) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(mod)) {
    if (typeof member !== "function") {
      out[name] = rehome(member);
      continue;
    }
    const fn = member as (...args: unknown[]) => unknown;
    out[name] = (...args: unknown[]) => {
      const result = fn(...args) as { then?: unknown } | null;
      return result && typeof result.then === "function"
        ? (result as Promise<unknown>).then(rehome)
        : rehome(result);
    };
  }
  return out as T;
};

/** One finding of the gate. */
export interface Finding {
  id: string;
  rule: string;
  severity: string;
  path: string;
  line: number | null;
  detail: string;
}

/** A name the gate refuses: its text, its class and the file it came from. */
export interface Name {
  text: string;
  cls: string;
  from?: string;
}

export interface GateConfig {
  manifest: Record<string, unknown> | null;
  shapes: string;
  allow: { path: string; rule: string; reason?: string }[];
  binaries: { path: string; sha256: string; reason?: string }[];
  manifestFile?: string;
}

export interface Compiled {
  entries: (Name & { source: string; re: RegExp })[];
  all: RegExp | null;
  allowed: { text: string; exact: boolean }[];
  declared: RegExp[];
}

export interface CheckOptions {
  source?: string;
  targetOwner?: string;
  allowValues?: string[];
  config?: Partial<GateConfig>;
  /** The export manifest of the replica this copy is for; the default is this repository's own. */
  manifest?: string;
}

export interface Manifest {
  version: number;
  export: string[];
  exclude: string[];
  replace: Record<string, string>;
  add?: Record<string, string>;
  rewrite?: { from: string; to: string; reason?: string }[];
  gate?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A line of release notes' deny list: `[what it names, a matcher]`. */
export type Deny = (string | { test: (text: string) => boolean })[][];

export interface Classified {
  entries: Map<string, { action: string; template?: string }>;
  errors: string[];
  stale: string[];
}

export const check = load<{
  checkCopy: (root: string, options?: CheckOptions) => Finding[];
  summarize: (findings: Finding[]) => {
    id: string;
    rule: string;
    severity: string;
    hits: number;
    files: Map<string, number>;
  }[];
  runSteps: (root: string) => [string, string, string[], string][];
  FORBIDDEN_PATHS: string[];
  RULES: Record<string, string>;
}>("lib/check.mjs");

export const exporter = load<{
  exportRevision: (options: {
    cwd: string;
    rev: string;
    owner: string;
    ownerName?: string;
    apiOrigin: string;
    out: string;
    name?: string;
    tag?: string;
    declared?: Record<string, string>;
    /** The export manifest of the replica; the default is this repository's own. */
    manifest?: string;
  }) => {
    files: number;
    links: string[];
    treeSha256: string;
    source: string;
    template: string;
    identityRewrites: Record<string, number>;
  };
  DECLARED_VALUES: Record<string, RegExp>;
}>("lib/export.mjs");

export const renderer = load<{
  render: (text: string, values: Record<string, string>) => string;
}>("lib/render.mjs");

export const config = load<{
  readGateConfig: (source: string, manifestFile?: string) => GateConfig;
}>("lib/config.mjs");

export const classifier = load<{
  classify: (
    manifest: Manifest,
    paths: string[],
    manifestFile?: string,
  ) => Classified;
  globToRegExp: (glob: string) => RegExp;
  parseManifest: (raw: unknown) => Manifest;
}>("lib/classify.mjs");

export const deny = load<{
  compileNames: (
    names: Name[],
    options?: {
      allowed?: { text: string; exact: boolean }[];
      targetOwner?: string;
      allowValues?: string[];
    },
  ) => Compiled;
  declaredValues: (values?: unknown) => string[];
  deriveNames: (
    source: string,
    manifest: Record<string, unknown> | null,
  ) => Name[];
  findNames: (
    text: string,
    compiled: Compiled,
  ) => { index: number; length: number; cls: string }[];
  publicNames: (source: string) => { text: string; exact: boolean }[];
}>("lib/deny.mjs");

export const tokens = load<{
  isPlaceholder: (body: string) => boolean;
}>("lib/tokens.mjs");

export const notes = load<{
  PUBLIC_SCOPES: Set<string>;
  assertNotes: (notes: string, deny?: Deny) => string;
  assertPublicText: (text: string, what: string, deny?: Deny) => string;
  changelogSection: (o: { tag: string; date: string; notes: string }) => string;
  commitMessage: (o: { tag: string; notes: string }) => string;
  commitSubjects: (cwd: string, from: string | null, to: string) => string[];
  /** The commits of a range with their subjects and whether they opted in to the public notes (`Public: yes`). */
  commitEntries: (
    cwd: string,
    from: string | null,
    to: string,
  ) => { subject: string; public: boolean }[];
  /** Whether a subject (or entry) opted in to the public notes: `public:` in its subject or a trailer. */
  optedIn: (item: string | { subject: string; public?: boolean }) => {
    optIn: boolean;
    subject: string;
  };
  /** What the notes say when no commit opted in. */
  NO_OPT_IN_NOTE: string;
  denyFor: (
    owner?: string,
    source?: string,
    allowValues?: string[],
    manifestFile?: string,
  ) => Promise<Deny>;
  noteList: (kept: string[]) => string;
  prependChangelog: (o: {
    header: string;
    previous: string | null;
    section: string;
    tag: string;
  }) => string;
  previousTag: (tag: string, tags: string[]) => string | null;
  releaseTags: (cwd: string) => string[];
  scrubChangelog: (text: string, deny?: Deny) => string;
  scrubSubject: (
    subject: string,
    deny?: Deny,
  ) => { text: string | null; reason: string | null };
  selectSubjects: (
    subjects: (string | { subject: string; public?: boolean })[],
    deny?: Deny,
  ) => { kept: string[]; dropped: Record<string, number> };
}>("lib/notes.mjs");

/** What `publish` answers: a status and, by status, the rest. */
export interface PublishResult {
  status: string;
  reason: string;
  commit: string;
  subject: string;
  message: string;
  files: number;
  tag: string;
  branch: string;
}

export const publisher = load<{
  publish: (o: {
    dir: string;
    tag: string;
    remote: string;
    mode?: string;
    notes?: string;
    dryRun?: boolean;
    deny?: Deny;
    env?: NodeJS.ProcessEnv;
  }) => PublishResult;
  releaseMessage: (o: { tag: string; notes?: string; deny?: Deny }) => string;
}>("lib/publish.mjs");

/** The verify plan of this repository, which the copy's own `--run` steps are held to. */
export const verify = load<{
  plan: (
    files: string[] | null,
    all: boolean,
    root: string,
  ) => { run?: boolean; cmds: [string, string[], string?][] }[];
}>(path.join("..", "..", "..", "scripts", "verify.mjs"));
