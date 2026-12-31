// Exports one release of this repository as the public copy's tree: the function the `export` verb runs
// (`../export.ts`) and the tests call. Everything is read from the revision with `git`, never from the
// working tree. Plain Node 22, no dependency, no `import.meta`: a test of the engine loads it too.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { sha256 } from "./values.ts";
import {
  classify,
  globToRegExp,
  parseManifest,
  type Manifest,
} from "./classify.ts";
import {
  compileNames,
  deriveNames,
  findEmbedded,
  publicNames,
} from "./deny.ts";
import {
  POSITIVE_SHAPES,
  covers,
  findPositive,
  fingerprint,
} from "./positive.ts";
import { lineAt, lineStarts } from "./lines.ts";
import { highestRelease, parse } from "./release-tags.ts";
import { isText } from "./text.ts";
import { render, type TemplateValues } from "./render.ts";
import {
  identityPairs,
  ownerPairs,
  rewriteBuffer,
  type RewritePair,
} from "./identity.ts";
import {
  MANIFEST_FILE,
  REPLICA_FILE,
  SOURCE_MARKER,
  type Replica,
} from "./config.ts";

/** A template with its values filled in. A file that is not text (a picture) goes as it is, byte for byte. */
const rendered = (buf: Buffer, values: TemplateValues) =>
  buf.includes(0) ? buf : Buffer.from(render(buf.toString("utf8"), values));

function gitBytes(cwd: string, args: string[]): Buffer {
  return execFileSync("git", args, { cwd, maxBuffer: 1 << 30 });
}

const git = (cwd: string, args: string[]) =>
  gitBytes(cwd, args).toString("utf8").trim();

/** A tracked file: its git mode, its object id and its path. */
interface TreeEntry {
  mode: string;
  oid: string;
  path: string;
}

/** Every path tracked at the revision, with its git mode and object id. */
function listTree(cwd: string, rev: string): TreeEntry[] {
  return gitBytes(cwd, ["ls-tree", "-r", "-z", rev])
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .flatMap((line) => {
      const m = /^(\d+) (blob|commit) ([0-9a-f]+)\t(.*)$/.exec(line);
      if (!m) throw new Error(`unparsed tree entry: ${line}`);
      return m[2] === "blob" ? [{ mode: m[1]!, oid: m[3]!, path: m[4]! }] : [];
    });
}

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** A manifest is a `.json` file of the revision, named by a relative path that stays inside it. */
function assertManifestPath(file: string): void {
  if (
    !file.endsWith(".json") ||
    file.startsWith("/") ||
    file.includes("\\") ||
    file.split("/").some((s) => s === ".." || s === "." || s === "")
  )
    throw new Error(
      `the export manifest is a .json file named by a relative path inside the repository: ${file}`,
    );
}

/**
 * The deployment values a target may declare (D3), each with the shape it must have. The list is closed
 * and is the same as `REPLICA_VALUE_KEYS` of packages/orchestrator/src/replicator/targets.ts, which refuses
 * a declaration of any other key; the test of the exporter holds the two together. A domain is at most 52
 * characters and a project at most 56, so the copy's environment file, which carries them on lines of their
 * own, stays as the formatter writes it.
 */
export const DECLARED_VALUES: Readonly<Record<string, RegExp>> = {
  siteDomain:
    /^(?=.{1,52}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  pagesProject: /^[a-z0-9](?:[a-z0-9-]{0,54}[a-z0-9])?$/,
  appDomain:
    /^(?=.{1,52}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  appPagesProject: /^[a-z0-9](?:[a-z0-9-]{0,54}[a-z0-9])?$/,
  stateAccountId: /^[a-f0-9]{32}$/,
};

/** What a target can publish, each as the values that declare it: the landing page and the web app. */
const DECLARED_GROUPS: readonly (readonly string[])[] = [
  ["siteDomain", "pagesProject"],
  ["appDomain", "appPagesProject"],
];

/**
 * The declared values, checked as a whole. Each group is all or nothing (a domain needs its Pages project and
 * the other way round), the account of the state comes with any group and with nothing else, and the landing
 * page and the app are two projects on two domains. No value at all is a copy that deploys nothing.
 */
function checkDeclared(declared: Readonly<Record<string, string>>): void {
  if (Object.keys(declared).length === 0) return;
  for (const [k, v] of Object.entries(declared)) {
    const shape = DECLARED_VALUES[k];
    if (!shape)
      throw new Error(
        `${k} is not a declared value (declared: ${Object.keys(DECLARED_VALUES).join(", ")})`,
      );
    if (!shape.test(v))
      throw new Error(`the declared value ${k} is not a valid ${k}`);
  }
  for (const group of DECLARED_GROUPS) {
    const given = group.filter((k) => k in declared);
    if (given.length && given.length < group.length)
      throw new Error(
        `declare ${group.join(" and ")} together or neither: ${group.find((k) => !(k in declared))} is missing`,
      );
  }
  if (!DECLARED_GROUPS.some((group) => group.every((k) => k in declared)))
    throw new Error(
      `stateAccountId alone declares nothing: add ${DECLARED_GROUPS.map((g) => g.join(" and ")).join(", or ")}`,
    );
  if (!("stateAccountId" in declared))
    throw new Error(
      "declare stateAccountId, the account that holds the copy's state, with the domains",
    );
  for (const [a, b] of [
    ["siteDomain", "appDomain"],
    ["pagesProject", "appPagesProject"],
  ] as const)
    if (a in declared && b in declared && declared[a] === declared[b])
      throw new Error(
        `${a} and ${b} are both ${declared[a]}: the landing page and the app are two projects on two domains`,
      );
}

/**
 * The paths a copy carries for a manifest and a tree: what it exports or replaces, plus the files it adds
 * (and, for a target that declares its deployment, the declared ones).
 */
function carriedPaths(
  manifest: Manifest,
  paths: readonly string[],
  manifestFile: string,
  declares: boolean,
): Set<string> {
  const { entries } = classify(manifest, paths, manifestFile);
  const out = new Set<string>();
  for (const [p, e] of entries) if (e.action !== "exclude") out.add(p);
  for (const dest of Object.keys(manifest.add ?? {})) out.add(dest);
  if (declares)
    for (const dest of Object.keys(manifest.declared?.add ?? {})) out.add(dest);
  return out;
}

/**
 * The release the previous copy was made from: the highest release tag that is an ancestor of the commit,
 * is not the commit itself, and is a final release when the export is one. Null when there is none (the
 * first export of a repository).
 */
function previousRelease(
  cwd: string,
  commit: string,
  tag: string,
): string | null {
  const own = parse(tag);
  return highestRelease(
    git(cwd, ["tag", "--merged", commit]).split("\n"),
    (v, t) =>
      !(own && !own.pre && v.pre) &&
      git(cwd, ["rev-list", "-n", "1", t]) !== commit,
  );
}

/** Reads many blobs with one git process (one process each takes a minute for the whole repository). */
function readBlobs(
  cwd: string,
  oids: readonly string[],
  into: Map<string, Buffer>,
): void {
  if (!oids.length) return;
  const out = execFileSync("git", ["cat-file", "--batch"], {
    cwd,
    input: `${oids.join("\n")}\n`,
    maxBuffer: 1 << 30,
  });
  // One record each, in the order asked: `<oid> blob <size>`, a line break, the bytes, a line break.
  let at = 0;
  for (const oid of oids) {
    const start = out.indexOf("\n", at) + 1;
    const header = out.toString("latin1", at, start - 1);
    const size = Number(/^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1] ?? NaN);
    if (!Number.isInteger(size))
      throw new Error(`git could not read ${oid}: ${header}`);
    into.set(oid, Buffer.from(out.subarray(start, start + size)));
    at = start + size + 1;
  }
}

/** The revision an export is made of, and the manifest that classifies it. */
interface ExportSubject {
  cwd: string;
  commit: string;
  tag: string;
  manifest: Manifest;
  manifestFile: string;
  /** Whether the target declares its deployment. */
  declares: boolean;
}

interface ExportedFile {
  content: Buffer;
  executable: boolean;
}

/** What the review of the source files found; a message names a rule and a place, never the text. */
interface SourceReview {
  errors: string[];
  warnings: string[];
  /** The paths new since `previous`, the release before this one. */
  fresh: string[];
  previous: string | null;
}

/**
 * The paths this export carries that the previous release's did not: the files a broad glob picked up since,
 * which nobody listed. Only for a manifest that declares `acknowledged` (a key that is there, even empty,
 * turns the check on); every path must be named by one of its entries, and an entry that names no new path
 * is reported so the list is pruned. Reads the previous release's own tree and manifest from git.
 */
function newPaths(
  { cwd, commit, tag, manifest, manifestFile, declares }: ExportSubject,
  current: ReadonlySet<string>,
): { previous: string | null; fresh: string[] } {
  if (!manifest.acknowledged) return { previous: null, fresh: [] };
  if (git(cwd, ["rev-parse", "--is-shallow-repository"]) === "true")
    throw new Error(
      "the checkout is shallow, so the files new since the last release cannot be told: fetch the history and the tags (fetch-depth 0)",
    );
  const previous = previousRelease(cwd, commit, tag);
  if (!previous) return { previous: null, fresh: [] };
  let before: Manifest;
  try {
    before = parseManifest(
      JSON.parse(git(cwd, ["show", `${previous}:${manifestFile}`])),
    );
  } catch {
    // A release made before the manifest existed has nothing to compare with.
    return { previous: null, fresh: [] };
  }
  const was = carriedPaths(
    before,
    listTree(cwd, previous).map((e) => e.path),
    manifestFile,
    declares,
  );
  return {
    previous,
    fresh: [...current].filter((p) => !was.has(p)).sort(),
  };
}

/**
 * What a reviewer must see before a copy is made, found in the SOURCE files as they are, before any rewrite
 * (a rewrite turns a private name into a documented one, so the copy alone cannot show it):
 *  - the positive rules (an email, a public address, a hex id, a random literal, a tailnet or database
 *    host) on the exported text, less the literals `gate.allow` lists and the names the reviewed rewrites
 *    exist for;
 *  - a name of the deployment inside a longer token (`gate.rewritten` lists the reviewed ones);
 *  - a path new since the last release that `acknowledged` does not name.
 */
function reviewSource(
  subject: ExportSubject,
  files: ReadonlyMap<string, ExportedFile>,
  links: ReadonlyMap<string, string>,
): SourceReview {
  const { cwd, manifest, manifestFile } = subject;
  const errors: string[] = [];
  const warnings: string[] = [];
  const allow = manifest.gate?.allow ?? [];
  const rewritten = manifest.gate?.rewritten;
  const names = deriveNames(cwd, manifest);
  const compiled = compileNames(names, { allowed: publicNames(cwd) });
  // What the manifest's own rewrites and the derived names are about is judged by the gate on the copy.
  const covered = new Set<string>();
  const spellings = [
    ...names.map((n) => n.text),
    ...(manifest.rewrite ?? []).map((r) => r.from),
  ];
  for (const t of spellings)
    for (const { id } of POSITIVE_SHAPES)
      covered.add(`${id}\0${fingerprint(id, t)}`);
  const used = new Set<string>();
  for (const [p, f] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (p === SOURCE_MARKER || !isText(f.content)) continue;
    const text = f.content.toString("utf8");
    const starts = lineStarts(text);
    const noted = new Set<string>();
    const note = (id: string, index: number, detail = "") => {
      const line = lineAt(starts, index);
      const key = `${id}\0${line}`;
      if (noted.has(key)) return;
      noted.add(key);
      errors.push(
        `${p}:${line}: ${POSITIVE_SHAPES.find((s) => s.id === id)?.rule} (before the rewrites)${detail ? `: ${detail}` : ""}`,
      );
    };
    for (const h of findPositive(text, { file: p })) {
      if (covered.has(`${h.id}\0${h.fp}`)) continue;
      if (allow.some((a) => covers(a, { id: h.id, path: p, fp: h.fp })))
        continue;
      note(h.id, h.index, h.detail);
    }
    // Only a manifest that declares `gate.rewritten` (even empty) is held to it: the starter of a copy of a
    // copy does not, because there every name of the owner before it is an invented one.
    if (!rewritten) continue;
    const embedded = findEmbedded(
      text,
      compiled,
      rewritten.map((r) => r.token),
      (manifest.rewrite ?? []).map((r) => r.from),
    );
    embedded.used.forEach((t) => used.add(t));
    for (const h of embedded.found) note(h.id, h.index);
  }
  for (const r of rewritten ?? [])
    if (!used.has(r.token.toLowerCase()))
      errors.push(
        `${manifestFile}: gate.rewritten ${r.token} matches nothing in the export (remove the entry)`,
      );

  const current = new Set([...files.keys(), ...links.keys()]);
  current.delete(SOURCE_MARKER);
  const { previous, fresh } = newPaths(subject, current);
  const acknowledged = (manifest.acknowledged ?? [])
    .flatMap((e) => e.paths ?? e.path ?? [])
    .map((glob) => ({ glob, re: globToRegExp(glob) }));
  for (const p of fresh)
    if (!acknowledged.some((a) => a.re.test(p)))
      errors.push(
        `${p}: a file new since ${previous} that ${manifestFile} does not acknowledge (list it under acknowledged with the reason, or exclude it)`,
      );
  for (const a of acknowledged)
    if (!fresh.some((p) => a.re.test(p)))
      warnings.push(
        `${manifestFile}: acknowledged ${a.glob} names nothing new since ${previous} (remove the entry)`,
      );
  return { errors, warnings, fresh, previous };
}

/** The git mode of a tracked symbolic link: its blob is the target's path. */
const LINK_MODE = "120000";

export interface ExportOptions {
  /** The repository the revision is read from. */
  cwd: string;
  rev: string;
  /** The GitHub login or organisation the copy is for. */
  owner: string;
  /** The owner's display name; the login when none is given. */
  ownerName?: string | undefined;
  apiOrigin: string;
  /** The folder the copy is written into, wiped first. */
  out: string;
  /** The name of the copy's repository. */
  name?: string | undefined;
  /** The release the copy says it is of; the revision when none is given. */
  tag?: string | undefined;
  /**
   * What the target declares (`siteDomain` and `pagesProject` for the landing page, `appDomain` and
   * `appPagesProject` for the web app, and `stateAccountId` with either): with them the copy's templates keep
   * their `{{#siteDomain}}`, `{{#appDomain}}` and `{{#stateAccountId}}` sections and the manifest's
   * `declared.add` files are written; with none the copy declares no deployment and deploys nothing.
   */
  declared?: Readonly<Record<string, string>>;
  /**
   * The path, in the revision, of the manifest that classifies it (default: this repository's own): a copy
   * that declares replicas of its own exports with the manifest of the replica.
   */
  manifest?: string | undefined;
  /**
   * `enforce` (the default): the export stops, writing nothing, when the source files hold what
   * `reviewSource` refuses. `report`: the findings come back in the result, for a tool that prints them.
   */
  review?: "enforce" | "report";
}

export interface ExportResult {
  files: number;
  links: string[];
  treeSha256: string;
  /** The commit the copy was made from. */
  source: string;
  /** How many times each file named the source's identity. */
  identityRewrites: Record<string, number>;
  review: {
    errors: string[];
    warnings: string[];
    newSince: string | null;
    newPaths: string[];
  };
}

/** Builds the export of one revision. */
export function exportRevision({
  cwd,
  rev,
  owner,
  ownerName = owner,
  apiOrigin,
  out,
  name = "hq",
  tag = rev,
  declared = {},
  manifest: manifestFile = MANIFEST_FILE,
  review: reviewMode = "enforce",
}: ExportOptions): ExportResult {
  checkDeclared(declared);
  const declares = Object.keys(declared).length > 0;
  assertManifestPath(manifestFile);
  if (!OWNER.test(owner))
    throw new Error(`owner must be a GitHub login or organisation: ${owner}`);
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(apiOrigin);
  } catch {
    throw new Error(`api origin is not a URL: ${apiOrigin}`);
  }
  if (
    parsedOrigin.protocol !== "https:" ||
    parsedOrigin.pathname !== "/" ||
    parsedOrigin.search ||
    parsedOrigin.hash
  )
    throw new Error(
      `api origin must be https://host with no path: ${apiOrigin}`,
    );

  if (/^[0-9a-f]{7,40}$/i.test(tag))
    throw new Error(
      "name the release with --tag: the copy never carries a revision of the source",
    );
  const commit = git(cwd, ["rev-parse", "--verify", `${rev}^{commit}`]);
  // The commit's own time as a UTC instant: a re-export of the same revision writes the same marker.
  const epoch = Number(git(cwd, ["show", "-s", "--format=%ct", commit]));
  const commitDate = new Date(epoch * 1000).toISOString().replace(".000Z", "Z");
  const tree = listTree(cwd, commit);
  const byPath = new Map(tree.map((e) => [e.path, e]));
  const entryOf = (p: string, what: string): TreeEntry => {
    const entry = byPath.get(p);
    if (!entry) throw new Error(`${what} ${p} is not at ${rev}`);
    return entry;
  };
  const blobs = new Map<string, Buffer>();
  const bytesOf = ({ oid }: TreeEntry) =>
    blobs.get(oid) ?? gitBytes(cwd, ["cat-file", "blob", oid]);

  const manifestBytes = bytesOf(entryOf(manifestFile, "the export manifest"));
  const manifest = parseManifest(JSON.parse(manifestBytes.toString("utf8")));
  const { entries, errors, stale } = classify(
    manifest,
    tree.map((e) => e.path),
    manifestFile,
  );
  if (errors.length || stale.length) {
    throw new Error(
      [
        "export manifest does not classify this revision:",
        ...errors.map((e) => "  " + e),
        ...stale.map((s) => "  stale: " + s),
      ].join("\n"),
    );
  }

  const repository = `${owner}/${name}`;
  const targetReplica = {
    ownerName,
    engineRepository: repository,
    imageNamespace: `ghcr.io/${owner.toLowerCase()}`,
    docsUrl: `https://github.com/${repository}/blob/main/docs/`,
    schemaBase: `https://raw.githubusercontent.com/${repository}/main/schemas`,
    defaultApiOrigin: parsedOrigin.origin,
  };
  const values: TemplateValues = {
    ...targetReplica,
    owner,
    // The same name as the inside of a JSON string, for the copy's replica.json.
    ownerNameJson: JSON.stringify(ownerName).slice(1, -1),
    repository,
    repositoryName: name,
    tag: rev,
    ...declared,
  };

  const exported = [...entries].filter(([, e]) => e.action === "export");
  readBlobs(
    cwd,
    exported.map(([p]) => byPath.get(p)!.oid),
    blobs,
  );
  const files = new Map<string, ExportedFile>();
  /** Each link of the copy, and its target as the link holds it. */
  const links = new Map<string, string>();
  for (const [p, e] of entries) {
    if (e.action === "export") {
      const src = byPath.get(p)!;
      if (src.mode === LINK_MODE) links.set(p, bytesOf(src).toString("utf8"));
      else
        files.set(p, {
          content: bytesOf(src),
          executable: src.mode === "100755",
        });
    } else if (e.action === "replace") {
      const text = bytesOf(entryOf(e.template, "replacement template"));
      files.set(p, {
        content: Buffer.from(render(text.toString("utf8"), values)),
        executable: false,
      });
    }
  }
  const added = Object.entries({
    ...manifest.add,
    // The files only a target that declares its deployment carries (its release and infrastructure workflows).
    ...(declares ? manifest.declared?.add : {}),
  });
  for (const [dest, template] of added) {
    const src = entryOf(template, "added file template");
    // A template that is itself a link is added as a link (the copy's skills link).
    if (src.mode === LINK_MODE) links.set(dest, bytesOf(src).toString("utf8"));
    else
      files.set(dest, {
        content: rendered(bytesOf(src), values),
        executable: false,
      });
  }

  // A link is only as good as what it points at: inside the copy, and carried by it.
  for (const [p, target] of links) {
    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(p), target),
    );
    const carried =
      !path.posix.isAbsolute(target) &&
      !resolved.startsWith("..") &&
      [...files.keys()].some(
        (f) => f === resolved || f.startsWith(resolved + "/"),
      );
    if (!carried)
      throw new Error(
        `link ${p} -> ${target} points at nothing the copy carries; export its target, or exclude the link`,
      );
  }

  const marker = {
    // The tag and the date only: the copy never carries a revision of the source tree.
    source: {
      tag,
      committedAt: commitDate,
    },
    manifestSha256: sha256(manifestBytes),
  };
  files.set(SOURCE_MARKER, {
    content: Buffer.from(JSON.stringify(marker, null, 2) + "\n"),
    executable: false,
  });

  // Held to the review before anything is rewritten or written: a rewrite would hide what it finds.
  const review = reviewSource(
    { cwd, commit, tag, manifest, manifestFile, declares },
    files,
    links,
  );
  if (reviewMode === "enforce" && review.errors.length)
    throw new Error(
      [
        `the source files hold what the export must not publish unreviewed (${review.errors.length}):`,
        ...review.errors.slice(0, 200).map((e) => "  " + e),
        ...(review.errors.length > 200
          ? [`  and ${review.errors.length - 200} more`]
          : []),
      ].join("\n"),
    );

  // Every text file names this repository's identity; the public copy names its own. The source's values
  // come from the revision's replica.json, the target's from the owner.
  const sourceReplica: Replica = JSON.parse(
    bytesOf(entryOf(REPLICA_FILE, "the replica file")).toString("utf8"),
  );
  // The identity pairs, then the manifest's reviewed rewrites (each a phrase the public copy words
  // differently; `{{owner}}` is the owner), then the owner's login wherever either left it.
  // A docs site's page address (`<docsUrl>fleet/`) is the file itself where the copy's docs are read (`fleet.md`).
  const pagePairs = [...files.keys()].flatMap((p): RewritePair[] => {
    const page = /^docs\/([\w-]+)\.md$/.exec(p)?.[1];
    if (!page || !sourceReplica.docsUrl) return [];
    return [
      [
        `${sourceReplica.docsUrl}${page}/`,
        `${targetReplica.docsUrl}${page}.md`,
      ],
    ];
  });
  const pairs: RewritePair[] = [
    ...pagePairs,
    ...identityPairs(sourceReplica, targetReplica),
    ...(manifest.rewrite ?? []).map(
      (r): RewritePair => [r.from, render(r.to, { owner })],
    ),
    ...ownerPairs(sourceReplica, targetReplica),
  ];
  const identityRewrites: Record<string, number> = {};
  for (const [p, f] of files) {
    if (p === SOURCE_MARKER) continue;
    const r = rewriteBuffer(f.content, pairs);
    f.content = r.buf;
    if (r.count) identityRewrites[p] = r.count;
  }

  rmSync(out, { recursive: true, force: true });
  const hash = createHash("sha256");
  const byName = ([a]: [string, unknown], [b]: [string, unknown]) =>
    a < b ? -1 : 1;
  for (const [p, f] of [...files].sort(byName)) {
    const dest = path.join(out, p);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, f.content);
    if (f.executable) chmodSync(dest, 0o755);
    hash.update(p).update("\0").update(f.content).update("\0");
  }
  for (const [p, target] of [...links].sort(byName)) {
    const dest = path.join(out, p);
    mkdirSync(path.dirname(dest), { recursive: true });
    symlinkSync(target, dest);
    hash.update(p).update("\0link\0").update(target).update("\0");
  }
  return {
    files: files.size + links.size,
    links: [...links.keys()].sort(),
    treeSha256: hash.digest("hex"),
    source: commit,
    identityRewrites,
    review: {
      errors: review.errors,
      warnings: review.warnings,
      newSince: review.previous,
      newPaths: review.fresh,
    },
  };
}
