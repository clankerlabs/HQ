// The leak gate and the checks a copy runs, as functions: what `hq replicator check` (`../check.ts`) and the
// tests of the engine call. The rules are described in `../check.ts`. Plain Node, no dependency, no
// `import.meta`.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { sha256 } from "./values.ts";
import {
  LITERAL_NAMES,
  NAME_CLASSES,
  compileNames,
  deriveNames,
  findNames,
  publicNames,
  withoutScopes,
  type NameClass,
} from "./deny.ts";
import {
  MANIFEST_FILE,
  REPLICA_FILE,
  SOURCE_MARKER,
  readGateConfig,
  readReplica,
  type GateConfig,
} from "./config.ts";
import {
  FLEET_DIR,
  FLEET_FILE,
  fleetFileIn,
  hostsDirIn,
} from "./fleet-file.ts";
import {
  base64Pieces,
  expand,
  isGzip,
  isZip,
  normalized,
  printableRuns,
} from "./hidden.ts";
import type { AllowEntry } from "./classify.ts";
import { lineAt, lineStarts } from "./lines.ts";
import { findPointers } from "./pointers.ts";
import {
  POSITIVE_SHAPES,
  covers,
  findPositive,
  fingerprint,
} from "./positive.ts";
import { SHAPES, findShapes } from "./shapes.ts";
import { TOKEN_SHAPES, findTokens } from "./tokens.ts";

// Files of this deployment that must not be in a copy.
const FORBIDDEN_PATHS: readonly string[] = [
  FLEET_DIR,
  ".devcontainer",
  // `.claude/skills` is carried: it is the link a home's skills are found through.
  ".claude/settings.json",
  ".claude/hooks",
  "Procfile.dev",
  "apps/site",
  "docs/plan",
  "docs/operator",
  ".github/workflows/release.yml",
];

// A copy carries two files of `replicas/`: the starter manifest an owner edits to declare replicas of their own,
// and the changelog header that manifest adds to the copy of the copy. Every other file of the folder (the
// source's manifests and the templates of its copies) is the source's.
const STARTER_FILES = new Set([
  "replicas/example.json",
  "replicas/example/public/CHANGELOG.md",
]);

// Three files the source has and the copy has its own of (from templates under replicas/hq/public): the
// copy's environment file declares the `hq-repo` standard, and its CI and its release (the last only in a
// copy whose target declares its deployment, `declared.add` of the manifest) are that standard's render. A
// file at any of the paths that is not that one is the source's, and is refused like any file of this
// deployment.
const OWN_FILES: readonly (readonly [path: string, own: RegExp])[] = [
  ["orchestrator.config.ts", /^\s*profile:\s*"hq-repo",?\s*$/m],
  [
    ".github/workflows/ci.yml",
    /^# orchestrator standard hq-repo@\d+, template /,
  ],
  [
    ".github/workflows/deploy.yml",
    /^# orchestrator standard hq-repo@\d+, template /,
  ],
];

/** Every rule the gate has: id -> the sentence a finding carries. */
export const RULES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    Object.entries(NAME_CLASSES).map(([cls, label]) => [`name-${cls}`, label]),
  ),
  ...Object.fromEntries(TOKEN_SHAPES.map((s) => [s.id, s.rule])),
  ...Object.fromEntries(SHAPES.map((s) => [s.id, s.rule])),
  ...Object.fromEntries(POSITIVE_SHAPES.map((s) => [s.id, s.rule])),
  "pointer-excluded":
    "a pointer to a folder the copy has none of (docs/plan, docs/operator, .local)",
  "pointer-link": "a link to a file the copy does not carry",
  "pointer-path": "a repository path the copy does not carry",
  "unpinned-uses": "remote uses: is not a 40-character SHA",
  "deployment-file": "a file of this deployment is carried into the copy",
  "bad-link": "a link that leaves the copy, or points at nothing",
  "source-missing":
    "the gate has no source to derive the names it refuses from (no replica.json)",
  "source-incomplete":
    "the source lacks a file the names are derived from (the fleet file, a host spec, the environment file)",
  "marker-missing": "the source marker is missing",
  "marker-no-tag": "the source marker does not name a tag",
  "replica-missing": "replica.json is missing",
  "binary-unlisted":
    "a file that is not text and is not on the gate's list of reviewed binary files",
  "binary-changed":
    "a reviewed binary file whose bytes are not the ones the gate recorded",
  "binary-stale": "a binary-file entry that matches nothing",
  "binary-unreadable":
    "a compressed file the gate could not read all of (a member it cannot see is a failure)",
  "allow-stale": "an allow-list entry that matches nothing",
  "allow-unknown": "an allow-list entry that names no rule",
};

/** What the gate found: the rule and the place, never the text it matched. */
export interface Finding {
  id: string;
  rule: string;
  severity: "warn" | "error";
  path: string;
  line: number | null;
  detail: string;
  /** The SHA-256 of the literal a positive rule found: how an allow entry names it. */
  fp?: string;
}

/** Stricter than git's rule: a NUL anywhere makes a file one the gate cannot read as text. */
const hasNoNul = (buf: Buffer) => !buf.includes(0);

/** Every file of the copy, and separately its links (never followed: what one points at is walked under its own path). */
function walk(
  root: string,
  dir = root,
  out: { files: string[]; links: string[] } = { files: [], links: [] },
) {
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue;
    const p = path.join(dir, name);
    const rel = path.relative(root, p).split(path.sep).join("/");
    const st = lstatSync(p);
    if (st.isSymbolicLink()) out.links.push(rel);
    else if (st.isDirectory()) walk(root, p, out);
    else out.files.push(rel);
  }
  return out;
}

/** The first segment of a path. */
const topOf = (p: string) => p.split("/", 1)[0]!;

/** The source repository's top-level names (tracked by git; else what is on disk). */
function sourceTopLevel(source: string): Set<string> {
  try {
    return new Set(
      execFileSync("git", ["ls-files", "-z"], {
        cwd: source,
        encoding: "utf8",
        maxBuffer: 1 << 28,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split("\0")
        .filter(Boolean)
        .map(topOf),
    );
  } catch {
    return new Set(
      readdirSync(source).filter((n) => n !== ".git" && n !== "node_modules"),
    );
  }
}

/**
 * The places an adopter keeps its own files, which the engine reads and the examples mirror: a page that
 * names one points at the adopter's repository, not at a file the copy should carry. This is the whole
 * exemption of the pointer rule: any other path a page names must be in the copy, whatever the engine's
 * code quotes.
 */
const ADOPTER_PATHS = [".devcontainer", FLEET_DIR];

/** The files the names are derived from that the source lacks: the fleet file, a host spec, the environment file. */
function missingSourceInputs(source: string): string[] {
  const missing: string[] = [];
  if (!existsSync(fleetFileIn(source)))
    missing.push(`${FLEET_DIR}/${FLEET_FILE}`);
  if (!existsSync(path.join(source, "orchestrator.config.ts")))
    missing.push("orchestrator.config.ts");
  let hosts = false;
  try {
    hosts = readdirSync(hostsDirIn(source)).some((n) => n.endsWith(".yml"));
  } catch {
    // no hosts folder
  }
  if (!hosts) missing.push(`${FLEET_DIR}/hosts/*.yml`);
  return missing;
}

export interface CheckOptions {
  /** The repository the copy came from; the names to refuse are derived from its files. */
  source?: string | undefined;
  /**
   * The account the copy is published under; the names of that organisation are lifted (and only those: the
   * source repository stays refused by its full path).
   */
  targetOwner?: string | undefined;
  /**
   * The deployment values this target declares (`declaredValues` of `deny.ts`); exactly those literals are
   * lifted, for this copy only.
   */
  allowValues?: readonly string[] | undefined;
  /** The gate's settings, over the ones of the source's manifest. */
  config?: Partial<GateConfig>;
  /**
   * The path, in the source, of the manifest that classified the copy (default: this repository's own); a
   * source that exports copies of its own names the manifest of that replica.
   */
  manifest?: string | undefined;
}

/** The findings of a copy. None: the copy passes the static gate. */
export function checkCopy(
  root: string,
  {
    source,
    targetOwner,
    allowValues,
    config,
    manifest: manifestFile = MANIFEST_FILE,
  }: CheckOptions = {},
): Finding[] {
  const findings: Finding[] = [];
  const gate: GateConfig = {
    ...(source
      ? readGateConfig(source, manifestFile)
      : {
          manifest: null,
          manifestFile,
          shapes: "error",
          allow: [],
          binaries: [],
        }),
    ...config,
  };
  const push = (
    id: string,
    file: string,
    line: number | null = null,
    detail = "",
    fp?: string,
  ) =>
    findings.push({
      id,
      rule: RULES[id] ?? id,
      severity: SHAPES.some((s) => s.id === id) ? gate.shapes : "error",
      path: file,
      line,
      detail,
      ...(fp ? { fp } : {}),
    });

  const { files, links } = walk(root);
  // A link is carried only when it stays inside the copy and points at something that is there.
  const top = realpathSync(root);
  for (const rel of links) {
    const target = readlinkSync(path.join(root, rel));
    let resolved: string | undefined;
    try {
      resolved = realpathSync(path.join(root, rel));
    } catch {
      // it points at nothing
    }
    if (
      path.isAbsolute(target) ||
      !resolved ||
      !(resolved + path.sep).startsWith(top + path.sep)
    )
      push("bad-link", rel, null, target);
  }

  // Without the source's own name nothing can be derived, and a pass would mean nothing.
  if (source && !readReplica(source).engineRepository?.includes("/"))
    push("source-missing", REPLICA_FILE);
  // A source checked out without the files the names come from would pass with fewer names: refuse it.
  if (source)
    for (const missing of missingSourceInputs(source))
      push("source-incomplete", missing);
  const names = source ? deriveNames(source, gate.manifest) : LITERAL_NAMES;
  const compiled = compileNames(names, {
    allowed: source ? publicNames(source) : [],
    targetOwner,
    allowValues,
  });
  const topLevel = new Set([...files, ...links].map(topOf));
  if (source) for (const t of sourceTopLevel(source)) topLevel.add(t);
  const there = (p: string) => {
    try {
      lstatSync(path.join(root, p));
      return true;
    } catch {
      return false;
    }
  };
  // The copy has it, or it is a file of an adopter's repository: the examples mirror that layout.
  const exists = (p: string) =>
    there(p) ||
    there(`examples/${p}`) ||
    ADOPTER_PATHS.some((a) => p === a || p.startsWith(`${a}/`));
  // A literal that is one of the derived names is named by the rule of its class; the positive rules do not
  // say it a second time.
  const nameFps = new Set(
    names.flatMap((n) =>
      POSITIVE_SHAPES.map(({ id }) => `${id}\0${fingerprint(id, n.text)}`),
    ),
  );
  const binaries = new Map(gate.binaries.map((b) => [b.path, b]));
  const binarySeen = new Set<string>();
  /** What the compiled names and the credential shapes find in a text. */
  const read = (text: string): [id: string, index: number][] => [
    ...findNames(text, compiled).map((f): [string, number] => [
      `name-${f.cls}`,
      f.index,
    ]),
    ...findTokens(text).map((f): [string, number] => [f.shape.id, f.index]),
  ];
  /** The same text written another way: look-alike letters, escapes and base64 values. */
  const scanHidden = (
    text: string,
    report: (id: string, index: number) => void,
  ) => {
    const plain = normalized(text);
    if (plain) for (const [id, at] of read(plain)) report(id, at);
    for (const piece of base64Pieces(text))
      for (const [id] of read(piece.text)) report(id, piece.index);
  };
  const binaryFile = (rel: string, buf: Buffer) => {
    const listed = binaries.get(rel);
    binarySeen.add(rel);
    const sha = sha256(buf);
    if (!listed) push("binary-unlisted", rel, null, `sha256 ${sha}`);
    else if (listed.sha256 !== sha) push("binary-changed", rel);
    const { parts, unreadable } = expand(buf, rel);
    if (unreadable) push("binary-unreadable", rel);
    for (const part of parts) {
      const inside = part.name === rel ? "" : `inside ${part.name}`;
      if (part.name !== rel)
        for (const [id] of read(part.name.split("!").pop() ?? ""))
          push(id, rel, null, "in a member's name");
      if (isGzip(part.buf) || isZip(part.buf)) continue;
      const text = hasNoNul(part.buf)
        ? part.buf.toString("utf8")
        : printableRuns(part.buf);
      // A part has no lines worth naming: one finding per rule and part.
      const reported = new Set<string>();
      const report = (id: string) => {
        if (reported.has(id)) return;
        reported.add(id);
        push(id, rel, null, inside || "in the file's text");
      };
      for (const [id] of read(text)) report(id);
      scanHidden(text, report);
    }
  };
  for (const rel of files) {
    for (const f of findNames(rel, compiled))
      push(`name-${f.cls}`, rel, null, "in the file's name");
    const buf = readFileSync(path.join(root, rel));
    if (!hasNoNul(buf)) {
      // The gate reads text. A file that is not text is a failure unless it is listed with the hash it was
      // reviewed with, and what it holds (a compressed member, the metadata of an image) is read too.
      binaryFile(rel, buf);
      continue;
    }
    const text = buf.toString("utf8");
    const starts = lineStarts(text);
    const report = (id: string, index: number) =>
      push(id, rel, lineAt(starts, index));
    scanHidden(text, report);
    for (const f of findNames(text, compiled)) report(`name-${f.cls}`, f.index);
    const found = findTokens(text);
    for (const f of found) report(f.shape.id, f.index);
    // The positive rules read the text as it is: what is not named by any list is refused unless reviewed.
    // A line that holds a credential shape already says so, and a derived name is named by its own rule.
    const tokenLines = new Set(found.map((f) => lineAt(starts, f.index)));
    for (const f of findPositive(text, { file: rel })) {
      const line = lineAt(starts, f.index);
      if (tokenLines.has(line) || nameFps.has(`${f.id}\0${f.fp}`)) continue;
      push(f.id, rel, line, f.detail, f.fp);
    }
    for (const f of findShapes(text, { markdown: /\.mdx?$/i.test(rel) }))
      push(f.shape.id, rel, f.line);
    for (const f of findPointers(text, { file: rel, exists, topLevel }))
      push(f.id, rel, f.line);
    if (
      rel.startsWith(".github/workflows/") ||
      rel.startsWith(".github/actions/")
    ) {
      for (const m of text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)) {
        const ref = m[1]!.replace(/^['"]|['"]$/g, "");
        if (ref.startsWith("./") || ref.startsWith(".factory/")) continue;
        const at = ref.lastIndexOf("@");
        const pin = at >= 0 ? ref.slice(at + 1) : "";
        if (!/^[0-9a-f]{40}$/.test(pin))
          push("unpinned-uses", rel, lineAt(starts, m.index), ref);
      }
    }
  }
  for (const b of binaries.values())
    if (!binarySeen.has(b.path))
      push("binary-stale", gate.manifestFile, null, b.path);
  for (const f of FORBIDDEN_PATHS) {
    if (existsSync(path.join(root, f))) push("deployment-file", f);
  }
  for (const rel of files)
    if (rel.startsWith("replicas/") && !STARTER_FILES.has(rel))
      push("deployment-file", rel, null, "not a file of the starter");
  for (const [f, own] of OWN_FILES) {
    if (
      existsSync(path.join(root, f)) &&
      !own.test(readFileSync(path.join(root, f), "utf8"))
    )
      push("deployment-file", f, null, "not the copy's own");
  }
  const marker = path.join(root, SOURCE_MARKER);
  if (!existsSync(marker)) {
    push("marker-missing", SOURCE_MARKER);
  } else {
    const { source: from }: { source?: { tag?: string } } = JSON.parse(
      readFileSync(marker, "utf8"),
    );
    if (!from?.tag) push("marker-no-tag", SOURCE_MARKER);
  }
  if (!existsSync(path.join(root, REPLICA_FILE)))
    push("replica-missing", REPLICA_FILE);

  return applyAllow(findings, gate.allow, new Set(files), gate.manifestFile);
}

/**
 * Takes out the findings an allow-list entry covers (a file and a rule, or a literal), and adds a finding
 * for every entry that covers nothing or names no rule, and for every file of a `paths` list the entry does
 * not cover: an exception that outlived its cause is a defect.
 */
function applyAllow(
  findings: readonly Finding[],
  allow: readonly AllowEntry[],
  fileSet: ReadonlySet<string>,
  manifestPath: string,
): Finding[] {
  const entries = allow.map((entry) => ({ entry, used: new Set<string>() }));
  const kept = findings.filter((f) => {
    const covering = entries.filter(({ entry }) => covers(entry, f));
    for (const { used } of covering) used.add(f.path);
    return !covering.length;
  });
  const refuse = (id: "allow-stale" | "allow-unknown", detail: string) =>
    kept.push({
      id,
      rule: RULES[id]!,
      severity: "error",
      path: manifestPath,
      line: null,
      detail,
    });
  for (const { entry: a, used } of entries) {
    if (!RULES[a.rule]) {
      refuse("allow-unknown", `${a.path} ${a.rule}`);
      continue;
    }
    const name = `${a.path ?? a.value ?? a.sha256?.slice(0, 12) ?? ""} ${a.rule}`;
    if (!used.size)
      refuse(
        "allow-stale",
        `${name}${a.path !== undefined && !fileSet.has(a.path) ? " (no such file)" : ""}`,
      );
    else
      for (const p of a.paths ?? [])
        if (!used.has(p)) refuse("allow-stale", `${name} in ${p}`);
  }
  return kept;
}

/**
 * The names of the source found in files of the SOURCE tree itself (not a copy).
 * The guard tests of this repository use it, so there is one list of names and one reader of them. The
 * package scope (`@<owner>/<package>`, which the export rewrites) is not a finding, as it is not in a copy.
 * `classes` limits the names to those classes.
 */
export function scanNames(
  files: readonly string[],
  {
    source,
    classes,
  }: { source: string; classes?: readonly string[] | undefined },
): { path: string; line: number; cls: NameClass }[] {
  const manifest = readGateConfig(source).manifest;
  const names = deriveNames(source, manifest).filter(
    (n) => !classes || classes.includes(n.cls),
  );
  const compiled = compileNames(names, { allowed: publicNames(source) });
  const owners = names.filter((n) => n.cls === "owner").map((n) => n.text);
  const out: { path: string; line: number; cls: NameClass }[] = [];
  for (const file of files) {
    const abs = path.resolve(source, file);
    const text = withoutScopes(readFileSync(abs, "utf8"), owners);
    const starts = lineStarts(text);
    for (const f of findNames(text, compiled))
      out.push({
        path: path.relative(source, abs).split(path.sep).join("/"),
        line: lineAt(starts, f.index),
        cls: f.cls,
      });
  }
  return out;
}

/** The findings of one rule: how many, and how many in each file. */
export interface RuleSummary extends Pick<Finding, "id" | "rule" | "severity"> {
  hits: number;
  files: Map<string, number>;
}

/** The count of findings per rule, the most first. */
export function summarize(findings: readonly Finding[]): RuleSummary[] {
  const by = new Map<string, RuleSummary>();
  for (const f of findings) {
    const s = by.get(f.id) ?? {
      id: f.id,
      rule: f.rule,
      severity: f.severity,
      hits: 0,
      files: new Map<string, number>(),
    };
    s.hits++;
    s.files.set(f.path, (s.files.get(f.path) ?? 0) + 1);
    by.set(f.id, s);
  }
  return [...by.values()].sort((a, b) => b.hits - a.hits);
}

/** One command `--run` runs, in a folder of the copy. */
export type Step = [name: string, command: string, args: string[], dir: string];

/**
 * The commands `--run` runs in a copy, in order. They are the ones
 * scripts/verify.ts runs for the folders a copy carries (the copy has no site; it carries the landing page app), and
 * packages/orchestrator/test/replicator/check.test.ts holds the two lists together. The gateway, the client and the
 * coordinator and the landing page app are parts of a copy, so a copy without one is refused rather than checked without it.
 * The advisory audit (`scripts/audit.ts`) is left out: the copy's lockfiles are this repository's own
 * bytes, which its verify audits, and the advisory feed changes under a release that did not touch it.
 */
export function runSteps(root: string): Step[] {
  for (const dir of [
    "apps/gateway",
    "apps/client",
    "apps/hqrepo",
    "packages/coordinator",
    "packages/orchestrator",
  ])
    if (!existsSync(path.join(root, dir)))
      throw new Error(`the copy has no ${dir}: nothing to check there`);
  const pnpm = (name: string, args: string[], dir = "."): Step => [
    name,
    "pnpm",
    args,
    dir,
  ];
  return [
    pnpm("install", ["install", "--frozen-lockfile"]),
    pnpm("lockfiles on the public registry", ["run", "check:lockfile"]),
    pnpm("lint", ["run", "lint"]),
    pnpm("no shell credential in the tree", ["run", "scan:secrets"]),
    pnpm("knip", ["run", "knip"]),
    pnpm("format", ["run", "check:format"]),
    pnpm("typecheck", ["run", "check:types"]),
    pnpm("schemas", ["run", "check:schema"]),
    pnpm("tests (root workspaces)", ["test"]),
    pnpm("tests that reach a host", ["run", "test:net"]),
    pnpm("gateway install", ["install", "--frozen-lockfile"], "apps/gateway"),
    pnpm("gateway knip", ["run", "knip"], "apps/gateway"),
    pnpm("gateway types", ["run", "check:types"], "apps/gateway"),
    pnpm("gateway tests", ["test"], "apps/gateway"),
    [
      "coordinator tests",
      "node",
      ["--test", "--test-concurrency=4", "test/**/*.test.ts"],
      "packages/coordinator",
    ],
    pnpm("client install", ["install", "--frozen-lockfile"], "apps/client"),
    pnpm("client knip", ["run", "knip"], "apps/client"),
    pnpm("client types", ["run", "check:types"], "apps/client"),
    pnpm("client tests", ["test"], "apps/client"),
    pnpm("client build", ["run", "build"], "apps/client"),
    pnpm(
      "landing page install",
      ["install", "--frozen-lockfile"],
      "apps/hqrepo",
    ),
    pnpm("landing page knip", ["run", "knip"], "apps/hqrepo"),
    pnpm(
      "landing page types, build and tests",
      ["run", "verify"],
      "apps/hqrepo",
    ),
  ];
}

/** Runs each step in the copy; returns the names of the red ones (the first only, unless `keepGoing`). */
export function runCopy(
  root: string,
  { keepGoing = false }: { keepGoing?: boolean } = {},
): string[] {
  const red: string[] = [];
  for (const [name, cmd, args, dir] of runSteps(root)) {
    const t0 = Date.now();
    console.log(`\n── ${name}`);
    try {
      execFileSync(cmd, args, {
        cwd: path.join(root, dir),
        stdio: "inherit",
        env: { ...process.env, CI: process.env.CI ?? "1" },
      });
      console.log(`ok: ${name} (${Math.round((Date.now() - t0) / 1000)}s)`);
    } catch {
      red.push(name);
      console.log(`FAILED: ${name} (${Math.round((Date.now() - t0) / 1000)}s)`);
      if (!keepGoing) break;
    }
  }
  return red;
}
