// The leak gate and the checks a copy runs, as functions: what `hq replicator check` (`../check.mjs`) and the
// tests of the engine call. The rules are described in `../check.mjs`. Plain Node, no dependency, no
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
import { createHash } from "node:crypto";
import path from "node:path";
import {
  NAME_CLASSES,
  compileNames,
  deriveNames,
  findNames,
  publicNames,
  withoutScopes,
} from "./deny.mjs";
import {
  MANIFEST_FILE,
  REPLICA_FILE,
  SOURCE_MARKER,
  readGateConfig,
} from "./config.mjs";
import {
  FLEET_DIR,
  FLEET_FILE,
  fleetFileIn,
  hostsDirIn,
} from "./fleet-file.mjs";
import {
  base64Pieces,
  expand,
  isGzip,
  isZip,
  normalized,
  printableRuns,
} from "./hidden.mjs";
import { findPointers } from "./pointers.mjs";
import {
  POSITIVE_SHAPES,
  covers,
  findPositive,
  fingerprint,
} from "./positive.mjs";
import { SHAPES, findShapes } from "./shapes.mjs";
import { TOKEN_SHAPES, findTokens } from "./tokens.mjs";

// Files of this deployment that must not be in a copy.
export const FORBIDDEN_PATHS = [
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
export const OWN_FILES = [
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
export const RULES = {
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

const isText = (buf) => !buf.includes(0);

/** Every file of the copy, and separately its links (never followed: what one points at is walked under its own path). */
function walk(root, dir = root, out = { files: [], links: [] }) {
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

/** The source repository's top-level names (tracked by git; else what is on disk). */
function sourceTopLevel(source) {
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
        .map((p) => p.split("/")[0]),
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
export const ADOPTER_PATHS = [".devcontainer", FLEET_DIR];

/** Whether the source names its own repository: without it nothing can be derived, and a pass would mean nothing. */
function sourceHasIdentity(source) {
  try {
    const d = JSON.parse(readFileSync(path.join(source, REPLICA_FILE), "utf8"));
    return (
      typeof d.engineRepository === "string" && d.engineRepository.includes("/")
    );
  } catch {
    return false;
  }
}

/** The files the names are derived from that the source lacks: the fleet file, a host spec, the environment file. */
function missingSourceInputs(source) {
  const missing = [];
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

const lineOf = (offsets, index) => {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
};
const lineOffsets = (text) => {
  const o = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
    o.push(i + 1);
  return o;
};

/**
 * The findings of a copy: [{ id, rule, severity, path, line, detail }]. Empty = the copy passes the static
 * gate. A finding never holds the text it matched.
 *
 * `options.source`: the repository the copy came from; the names to refuse are derived from its files.
 * `options.targetOwner`: the account the copy is published under; the names of that organisation are
 * lifted (and only those: the source repository stays refused by its full path).
 * `options.allowValues`: the deployment values this target declares (`declaredValues` of `deny.mjs`); exactly
 * those literals are lifted, for this copy only.
 * `options.config`: the gate's settings (default: read from the source's manifest).
 * `options.manifest`: the path, in the source, of the manifest that classified the copy (default: this
 * repository's own); a source that exports copies of its own names the manifest of that replica.
 */
export function checkCopy(
  root,
  { source, targetOwner, allowValues, config, manifest: manifestFile } = {},
) {
  const findings = [];
  const gate =
    config ??
    (source
      ? readGateConfig(source, manifestFile)
      : { shapes: "error", allow: [] });
  const manifest =
    gate.manifest ??
    (source ? readGateConfig(source, manifestFile).manifest : null);
  const manifestPath = gate.manifestFile ?? manifestFile ?? MANIFEST_FILE;
  const push = (id, file, line, detail = "", fp = undefined) =>
    findings.push({
      id,
      rule: RULES[id],
      severity: SHAPES.some((s) => s.id === id) ? gate.shapes : "error",
      path: file,
      line: line ?? null,
      detail,
      // The SHA-256 of the literal a positive rule found: how an allow entry names it. Never the text.
      ...(fp ? { fp } : {}),
    });

  const { files, links } = walk(root);
  const fileSet = new Set(files);
  // A link is carried only when it stays inside the copy and points at something that is there.
  const top = realpathSync(root);
  for (const rel of links) {
    const target = readlinkSync(path.join(root, rel));
    let resolved;
    try {
      resolved = realpathSync(path.join(root, rel));
    } catch {
      resolved = undefined;
    }
    if (
      path.isAbsolute(target) ||
      !resolved ||
      !(resolved + path.sep).startsWith(top + path.sep)
    )
      push("bad-link", rel, null, target);
  }

  if (source && !sourceHasIdentity(source))
    push("source-missing", REPLICA_FILE);
  // A source checked out without the files the names come from would pass with fewer names: refuse it.
  if (source)
    for (const missing of missingSourceInputs(source))
      push("source-incomplete", missing);
  const names = source
    ? deriveNames(source, manifest)
    : deriveNames(root, null).filter((n) => n.from === "literal");
  const compiled = compileNames(names, {
    allowed: source ? publicNames(source) : [],
    targetOwner,
    allowValues,
  });
  const topLevel = new Set(files.map((f) => f.split("/")[0]));
  links.forEach((l) => topLevel.add(l.split("/")[0]));
  if (source) for (const t of sourceTopLevel(source)) topLevel.add(t);
  const there = (p) => {
    try {
      lstatSync(path.join(root, p));
      return true;
    } catch {
      return false;
    }
  };
  // The copy has it, or it is a file of an adopter's repository: the examples mirror that layout.
  const exists = (p) =>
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
  const binaries = new Map((gate.binaries ?? []).map((b) => [b.path, b]));
  const binarySeen = new Set();
  /** What the compiled names and the credential shapes find in a text, as [rule id, index]. */
  const read = (text) => [
    ...findNames(text, compiled).map((f) => [`name-${f.cls}`, f.index]),
    ...findTokens(text).map((f) => [f.shape.id, f.index]),
  ];
  /** The same text written another way: look-alike letters, escapes and base64 values. */
  const scanHidden = (text, report) => {
    const plain = normalized(text);
    if (plain) for (const [id, at] of read(plain)) report(id, at);
    for (const piece of base64Pieces(text))
      for (const [id] of read(piece.text)) report(id, piece.index);
  };
  const binaryFile = (rel, buf) => {
    const listed = binaries.get(rel);
    binarySeen.add(rel);
    const sha = createHash("sha256").update(buf).digest("hex");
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
      const text = isText(part.buf)
        ? part.buf.toString("utf8")
        : printableRuns(part.buf);
      // A part has no lines worth naming: one finding per rule and part.
      const reported = new Set();
      const report = (id) => {
        const key = `${id}\0${part.name}`;
        if (reported.has(key)) return;
        reported.add(key);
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
    if (!isText(buf)) {
      // The gate reads text. A file that is not text is a failure unless it is listed with the hash it was
      // reviewed with, and what it holds (a compressed member, the metadata of an image) is read too.
      binaryFile(rel, buf);
      continue;
    }
    const text = buf.toString("utf8");
    const offsets = lineOffsets(text);
    const fileOf = (id, at) => push(id, rel, lineOf(offsets, at));
    scanHidden(text, fileOf);
    for (const f of findNames(text, compiled))
      push(`name-${f.cls}`, rel, lineOf(offsets, f.index));
    for (const f of findTokens(text))
      push(f.shape.id, rel, lineOf(offsets, f.index));
    // The positive rules read the text as it is: what is not named by any list is refused unless reviewed.
    // A line that holds a credential shape already says so, and a derived name is named by its own rule.
    const tokenLines = new Set(
      findTokens(text).map((f) => lineOf(offsets, f.index)),
    );
    for (const f of findPositive(text, { file: rel })) {
      const line = lineOf(offsets, f.index);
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
        const ref = m[1].replace(/^['"]|['"]$/g, "");
        if (ref.startsWith("./") || ref.startsWith(".factory/")) continue;
        const at = ref.lastIndexOf("@");
        const pin = at >= 0 ? ref.slice(at + 1) : "";
        if (!/^[0-9a-f]{40}$/.test(pin))
          push("unpinned-uses", rel, lineOf(offsets, m.index), ref);
      }
    }
  }
  for (const b of binaries.values())
    if (!binarySeen.has(b.path))
      push("binary-stale", manifestPath, null, b.path);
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
    const m = JSON.parse(readFileSync(marker, "utf8"));
    if (!m?.source?.tag) push("marker-no-tag", SOURCE_MARKER);
  }
  if (!existsSync(path.join(root, REPLICA_FILE)))
    push("replica-missing", REPLICA_FILE);

  return applyAllow(findings, gate.allow, fileSet, manifestPath);
}

/**
 * Takes out the findings an allow-list entry covers (a file and a rule, or a literal), and adds a finding
 * for every entry that covers nothing or names no rule, and for every file of a `paths` list the entry does
 * not cover: an exception that outlived its cause is a defect.
 */
function applyAllow(findings, allow, fileSet, manifestPath) {
  const used = allow.map(() => new Set());
  const kept = findings.filter((f) => {
    let hit = false;
    allow.forEach((a, i) => {
      if (!covers(a, f)) return;
      used[i].add(f.path);
      hit = true;
    });
    return !hit;
  });
  const stale = (a, detail) =>
    kept.push({
      id: "allow-stale",
      rule: RULES["allow-stale"],
      severity: "error",
      path: manifestPath,
      line: null,
      detail,
    });
  allow.forEach((a, i) => {
    if (!RULES[a.rule])
      kept.push({
        id: "allow-unknown",
        rule: RULES["allow-unknown"],
        severity: "error",
        path: manifestPath,
        line: null,
        detail: `${a.path} ${a.rule}`,
      });
    else {
      const what = a.path ?? (typeof a.value === "string" ? a.value : "");
      const name = `${what || (a.sha256 ?? "").slice(0, 12)} ${a.rule}`;
      if (!used[i].size)
        stale(
          a,
          `${name}${a.path !== undefined && !fileSet.has(a.path) ? " (no such file)" : ""}`,
        );
      else if (Array.isArray(a.paths))
        for (const p of a.paths)
          if (!used[i].has(p)) stale(a, `${name} in ${p}`);
    }
  });
  return kept;
}

/**
 * The names of the source found in files of the SOURCE tree itself (not a copy): [{ path, line, cls }].
 * The guard tests of this repository use it, so there is one list of names and one reader of them. The
 * package scope (`@<owner>/<package>`, which the export rewrites) is not a finding, as it is not in a copy.
 * `classes` limits the names to those classes.
 */
export function scanNames(files, { source, classes } = {}) {
  const manifest = readGateConfig(source).manifest;
  const names = deriveNames(source, manifest).filter(
    (n) => !classes || classes.includes(n.cls),
  );
  const compiled = compileNames(names, { allowed: publicNames(source) });
  const owners = names.filter((n) => n.cls === "owner").map((n) => n.text);
  const out = [];
  for (const file of files) {
    const abs = path.resolve(source, file);
    const text = withoutScopes(readFileSync(abs, "utf8"), owners);
    const offsets = lineOffsets(text);
    for (const f of findNames(text, compiled))
      out.push({
        path: path.relative(source, abs).split(path.sep).join("/"),
        line: lineOf(offsets, f.index),
        cls: f.cls,
      });
  }
  return out;
}

/** The count of findings per rule: [{ id, rule, severity, hits, files }], the most first. */
export function summarize(findings) {
  const by = new Map();
  for (const f of findings) {
    const s = by.get(f.id) ?? {
      id: f.id,
      rule: f.rule,
      severity: f.severity,
      hits: 0,
      files: new Map(),
    };
    s.hits++;
    s.files.set(f.path, (s.files.get(f.path) ?? 0) + 1);
    by.set(f.id, s);
  }
  return [...by.values()]
    .map((s) => ({ ...s, files: s.files }))
    .sort((a, b) => b.hits - a.hits);
}

/**
 * The commands `--run` runs in a copy, in order: [name, command, arguments, folder]. They are the ones
 * scripts/verify.mjs runs for the folders a copy carries (the copy has no site; it carries the landing page app), and
 * packages/orchestrator/test/replicator/check.test.ts holds the two lists together. The gateway, the client and the
 * coordinator and the landing page app are parts of a copy, so a copy without one is refused rather than checked without it.
 * The advisory audit (`scripts/audit.mjs`) is left out: the copy's lockfiles are this repository's own
 * bytes, which its verify audits, and the advisory feed changes under a release that did not touch it.
 */
export function runSteps(root) {
  for (const dir of [
    "apps/gateway",
    "apps/client",
    "apps/hqrepo",
    "packages/coordinator",
    "packages/orchestrator/deploy",
  ])
    if (!existsSync(path.join(root, dir)))
      throw new Error(`the copy has no ${dir}: nothing to check there`);
  const pnpm = (name, args, dir = ".") => [name, "pnpm", args, dir];
  return [
    pnpm("install", ["install", "--frozen-lockfile"]),
    pnpm("lockfiles on the public registry", ["run", "check:lockfile"]),
    pnpm("lint", ["run", "lint"]),
    pnpm("no shell credential in the tree", ["run", "scan:secrets"]),
    pnpm("knip", ["run", "knip"]),
    pnpm("format", ["run", "check:format"]),
    pnpm("typecheck", ["run", "typecheck"]),
    pnpm("schemas", ["run", "schema:check"]),
    pnpm("tests (root workspaces)", ["test", "--ci"]),
    pnpm("tests that reach a host", ["run", "test:net", "--ci"]),
    pnpm("gateway install", ["install", "--frozen-lockfile"], "apps/gateway"),
    pnpm("gateway knip", ["run", "knip"], "apps/gateway"),
    pnpm("gateway types", ["run", "check:types"], "apps/gateway"),
    pnpm("gateway tests", ["test"], "apps/gateway"),
    [
      "coordinator tests",
      "node",
      ["--test", "--test-concurrency=4", "test/**/*.test.mjs"],
      "packages/coordinator",
    ],
    [
      "orchestrator toolkit tests",
      "node",
      ["--test"],
      "packages/orchestrator/deploy",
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
export function runCopy(root, { keepGoing = false, log = console.log } = {}) {
  const red = [];
  for (const [name, cmd, args, dir] of runSteps(root)) {
    const t0 = Date.now();
    log(`\n── ${name}`);
    try {
      execFileSync(cmd, args, {
        cwd: path.join(root, dir),
        stdio: "inherit",
        env: { ...process.env, CI: process.env.CI ?? "1" },
      });
      log(`ok: ${name} (${Math.round((Date.now() - t0) / 1000)}s)`);
    } catch {
      red.push(name);
      log(`FAILED: ${name} (${Math.round((Date.now() - t0) / 1000)}s)`);
      if (!keepGoing) break;
    }
  }
  return red;
}
