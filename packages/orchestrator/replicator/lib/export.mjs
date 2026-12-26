// Exports one release of this repository as the public copy's tree: the function the `export` verb runs
// (`../export.mjs`) and the tests call. Everything is read from the revision with `git`, never from the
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
import { classify, globToRegExp, parseManifest } from "./classify.mjs";
import { compileNames, deriveNames, findNames, publicNames } from "./deny.mjs";
import {
  POSITIVE_SHAPES,
  covers,
  findEmbedded,
  findPositive,
  fingerprint,
} from "./positive.mjs";
import { compare, parse } from "./release-tags.mjs";
import { render } from "./render.mjs";
import { identityPairs, ownerPairs, rewriteBuffer } from "./identity.mjs";
import {
  MANIFEST_FILE,
  REPLICA_FILE,
  SOURCE_MARKER,
  TEMPLATES_DIR,
} from "./config.mjs";

/** A template with its values filled in. A file that is not text (a picture) goes as it is, byte for byte. */
const rendered = (buf, values) =>
  buf.includes(0) ? buf : Buffer.from(render(buf.toString("utf8"), values));

function git(cwd, args, opts = {}) {
  return execFileSync("git", args, { cwd, maxBuffer: 1 << 30, ...opts });
}

/** Every path tracked at the revision, with its git mode and object id. */
export function listTree(cwd, rev) {
  const out = git(cwd, ["ls-tree", "-r", "-z", rev], { encoding: "utf8" });
  return out
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const m = /^(\d+) (blob|commit) ([0-9a-f]+)\t(.*)$/.exec(line);
      if (!m) throw new Error(`unparsed tree entry: ${line}`);
      return { mode: m[1], type: m[2], oid: m[3], path: m[4] };
    })
    .filter((e) => e.type === "blob");
}

function blob(cwd, oid) {
  return git(cwd, ["cat-file", "blob", oid]);
}

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** A manifest is a `.json` file of the revision, named by a relative path that stays inside it. */
export function assertManifestPath(file) {
  if (
    typeof file !== "string" ||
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
 * and is the same as `REPLICA_VALUE_KEYS` of packages/orchestrator/src/replicator-config.ts, which refuses
 * a declaration of any other key; the test of the exporter holds the two together. A domain is at most 52
 * characters and a project at most 56, so the copy's environment file, which carries them on lines of their
 * own, stays as the formatter writes it.
 */
export const DECLARED_VALUES = {
  siteDomain:
    /^(?=.{1,52}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  pagesProject: /^[a-z0-9](?:[a-z0-9-]{0,54}[a-z0-9])?$/,
  appDomain:
    /^(?=.{1,52}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  appPagesProject: /^[a-z0-9](?:[a-z0-9-]{0,54}[a-z0-9])?$/,
  stateAccountId: /^[a-f0-9]{32}$/,
};

/** What a target can publish, each as the values that declare it: the landing page and the web app. */
const DECLARED_GROUPS = [
  ["siteDomain", "pagesProject"],
  ["appDomain", "appPagesProject"],
];

/**
 * The declared values, checked as a whole. Each group is all or nothing (a domain needs its Pages project and
 * the other way round), the account of the state comes with any group and with nothing else, and the landing
 * page and the app are two projects on two domains. No value at all is a copy that deploys nothing.
 */
function checkDeclared(declared) {
  const keys = Object.keys(declared);
  if (keys.length === 0) return {};
  for (const k of keys) {
    if (!(k in DECLARED_VALUES))
      throw new Error(
        `${k} is not a declared value (declared: ${Object.keys(DECLARED_VALUES).join(", ")})`,
      );
    if (typeof declared[k] !== "string")
      throw new Error(`the declared value ${k} is not a string`);
    if (!DECLARED_VALUES[k].test(declared[k]))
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
  ])
    if (a in declared && b in declared && declared[a] === declared[b])
      throw new Error(
        `${a} and ${b} are both ${declared[a]}: the landing page and the app are two projects on two domains`,
      );
  return { ...declared };
}

const lineStarts = (text) => {
  const o = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
    o.push(i + 1);
  return o;
};
const lineAt = (starts, index) => {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
};

/**
 * The paths a copy carries for a manifest and a tree: what it exports or replaces, plus the files it adds
 * (and, for a target that declares its deployment, the declared ones).
 */
function carriedPaths(manifest, paths, manifestFile, declares) {
  const { entries } = classify(manifest, paths, manifestFile);
  const out = new Set();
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
function previousRelease(cwd, commit, tag) {
  const merged = git(cwd, ["tag", "--merged", commit], { encoding: "utf8" })
    .split("\n")
    .filter((t) => parse(t));
  const own = parse(tag ?? "");
  let best = null;
  for (const t of merged) {
    const v = parse(t);
    if (own && !own.pre && v.pre) continue;
    const at = git(cwd, ["rev-list", "-n", "1", t], {
      encoding: "utf8",
    }).trim();
    if (at === commit) continue;
    if (!best || compare(v, best.v) > 0) best = { t, v };
  }
  return best?.t ?? null;
}

/**
 * The paths this export carries that the previous release's did not: the files a broad glob picked up since,
 * which nobody listed. Only for a manifest that declares `acknowledged` (a key that is there, even empty,
 * turns the check on); every path must be named by one of its entries, and an entry that names no new path
 * is reported so the list is pruned. Reads the previous release's own tree and manifest from git.
 */
function newPaths({
  cwd,
  commit,
  tag,
  manifest,
  manifestFile,
  current,
  declares,
}) {
  if (!Array.isArray(manifest.acknowledged)) return null;
  if (
    git(cwd, ["rev-parse", "--is-shallow-repository"], {
      encoding: "utf8",
    }).trim() === "true"
  )
    throw new Error(
      "the checkout is shallow, so the files new since the last release cannot be told: fetch the history and the tags (fetch-depth 0)",
    );
  const previous = previousRelease(cwd, commit, tag);
  if (!previous) return { previous: null, fresh: [] };
  let before;
  try {
    before = parseManifest(
      JSON.parse(
        git(cwd, ["show", `${previous}:${manifestFile}`], { encoding: "utf8" }),
      ),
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
 * Returns { errors: string[], warnings: string[], fresh: string[], previous }; a message names a rule and a
 * place, never the text.
 */
function reviewSource({
  cwd,
  commit,
  tag,
  manifest,
  manifestFile,
  files,
  links,
  declares,
}) {
  const errors = [];
  const warnings = [];
  const gate = manifest.gate ?? {};
  const allow = gate.allow ?? [];
  const names = deriveNames(cwd, manifest);
  const compiled = compileNames(names, { allowed: publicNames(cwd) });
  // What the manifest's own rewrites and the derived names are about is judged by the gate on the copy.
  const covered = new Set();
  const spellings = [
    ...names.map((n) => n.text),
    ...(manifest.rewrite ?? []).map((r) => r.from),
  ];
  for (const t of spellings)
    for (const { id } of POSITIVE_SHAPES)
      covered.add(`${id}\0${fingerprint(id, t)}`);
  const used = new Set();
  const embedded = Array.isArray(gate.rewritten);
  for (const [p, f] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (p === SOURCE_MARKER || f.content.subarray(0, 8000).includes(0))
      continue;
    const text = f.content.toString("utf8");
    const starts = lineStarts(text);
    const lines = new Map();
    const note = (id, index, detail = "") => {
      const line = lineAt(starts, index);
      const key = `${id}\0${p}\0${line}`;
      if (!lines.has(key)) {
        lines.set(key, true);
        errors.push(
          `${p}:${line}: ${POSITIVE_SHAPES.find((s) => s.id === id).rule} (before the rewrites)${detail ? `: ${detail}` : ""}`,
        );
      }
    };
    for (const h of findPositive(text, { file: p })) {
      if (covered.has(`${h.id}\0${h.fp}`)) continue;
      if (allow.some((a) => covers(a, { id: h.id, path: p, fp: h.fp })))
        continue;
      note(h.id, h.index, h.detail);
    }
    // Only a manifest that declares `gate.rewritten` (even empty) is held to it: the starter of a copy of a
    // copy does not, because there every name of the owner before it is an invented one.
    if (!embedded) continue;
    const emb = findEmbedded(
      text,
      compiled,
      findNames,
      (gate.rewritten ?? []).map((r) => r.token),
      (manifest.rewrite ?? []).map((r) => r.from),
    );
    emb.used.forEach((t) => used.add(t));
    for (const h of emb.found) note(h.id, h.index);
  }
  for (const r of gate.rewritten ?? [])
    if (!used.has(r.token.toLowerCase()))
      errors.push(
        `${manifestFile}: gate.rewritten ${r.token} matches nothing in the export (remove the entry)`,
      );

  const current = new Set([...files.keys(), ...links.keys()]);
  current.delete(SOURCE_MARKER);
  const found = newPaths({
    cwd,
    commit,
    tag,
    manifest,
    manifestFile,
    current,
    declares,
  });
  let fresh = [];
  let previous = null;
  if (found) {
    ({ previous, fresh } = found);
    const res = (manifest.acknowledged ?? []).flatMap((e) =>
      (e.paths ?? [e.path]).map((g) => ({ g, re: globToRegExp(g), hit: 0 })),
    );
    for (const p of fresh) {
      const m = res.filter((x) => x.re.test(p));
      m.forEach((x) => x.hit++);
      if (!m.length)
        errors.push(
          `${p}: a file new since ${previous} that ${manifestFile} does not acknowledge (list it under acknowledged with the reason, or exclude it)`,
        );
    }
    for (const x of res)
      if (!x.hit)
        warnings.push(
          `${manifestFile}: acknowledged ${x.g} names nothing new since ${previous} (remove the entry)`,
        );
  }
  return { errors, warnings, fresh, previous };
}

/** The git mode of a tracked symbolic link: its blob is the target's path. */
const LINK_MODE = "120000";

/**
 * Builds the export into `out` (wiped first). Returns { files, treeSha256, source }.
 * `values` supplies the owner's placeholders: owner, ownerName (the owner's display name; the login when none
 * is given; ownerNameJson, the same name written for a JSON string), repository, repositoryName, imageNamespace, docsUrl, schemaBase, defaultApiOrigin.
 * `declared` is what the target declares (`siteDomain` and `pagesProject` for the landing page, `appDomain` and
 * `appPagesProject` for the web app, and `stateAccountId` with either): with them the copy's templates keep
 * their `{{#siteDomain}}`, `{{#appDomain}}` and `{{#stateAccountId}}` sections and the manifest's `declared.add`
 * files are written; with none the copy declares no deployment and deploys nothing.
 * `manifest` is the path, in the revision, of the manifest that classifies it (default: this repository's own): a copy that declares replicas of its own exports with the manifest of the replica.
 * `review` is "enforce" (default: the export stops, writing nothing, when the source files hold what
 * `reviewSource` refuses) or "report" (the findings come back in the result, for a tool that prints them).
 */
export function exportRevision({
  cwd,
  rev,
  owner,
  ownerName = owner,
  apiOrigin,
  out,
  name = "hq",
  tag,
  declared = {},
  manifest: manifestFile = MANIFEST_FILE,
  review: reviewMode = "enforce",
}) {
  const declaredValues = checkDeclared(declared);
  assertManifestPath(manifestFile);
  if (!OWNER.test(owner))
    throw new Error(`owner must be a GitHub login or organisation: ${owner}`);
  let parsedOrigin;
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

  if (/^[0-9a-f]{7,40}$/i.test(tag ?? rev))
    throw new Error(
      "name the release with --tag: the copy never carries a revision of the source",
    );
  const commit = git(cwd, ["rev-parse", "--verify", `${rev}^{commit}`], {
    encoding: "utf8",
  }).trim();
  // The commit's own time as a UTC instant: a re-export of the same revision writes the same marker.
  const epoch = Number(
    git(cwd, ["show", "-s", "--format=%ct", commit], {
      encoding: "utf8",
    }).trim(),
  );
  const commitDate = new Date(epoch * 1000).toISOString().replace(".000Z", "Z");
  const tree = listTree(cwd, commit);
  const byPath = new Map(tree.map((e) => [e.path, e]));

  const manifestEntry = byPath.get(manifestFile);
  if (!manifestEntry)
    throw new Error(`the export manifest ${manifestFile} is not at ${rev}`);
  const manifest = parseManifest(
    JSON.parse(blob(cwd, manifestEntry.oid).toString("utf8")),
  );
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
  const values = {
    owner,
    ownerName,
    // The same name as the inside of a JSON string, for the copy's replica.json.
    ownerNameJson: JSON.stringify(ownerName).slice(1, -1),
    repository,
    repositoryName: name,
    imageNamespace: `ghcr.io/${owner.toLowerCase()}`,
    docsUrl: `https://github.com/${repository}/blob/main/docs/`,
    schemaBase: `https://raw.githubusercontent.com/${repository}/main/schemas`,
    defaultApiOrigin: parsedOrigin.origin,
    tag: rev,
    ...declaredValues,
  };

  const files = new Map(); // path -> { content: Buffer, executable: boolean }
  const links = new Map(); // path -> the target, as the link holds it
  for (const [p, e] of entries) {
    if (e.action === "exclude") continue;
    if (e.action === "export") {
      const src = byPath.get(p);
      if (src.mode === LINK_MODE) {
        links.set(p, blob(cwd, src.oid).toString("utf8"));
        continue;
      }
      files.set(p, {
        content: blob(cwd, src.oid),
        executable: src.mode === "100755",
      });
    } else {
      const src = byPath.get(e.template) ?? byPath.get(e.template) ?? null;
      if (!src)
        throw new Error(`replacement template ${e.template} is not at ${rev}`);
      const text = blob(cwd, src.oid).toString("utf8");
      files.set(p, {
        content: Buffer.from(render(text, values), "utf8"),
        executable: false,
      });
    }
  }
  for (const [dest, template] of Object.entries(manifest.add ?? {})) {
    const src = byPath.get(template);
    if (!src)
      throw new Error(`added file template ${template} is not at ${rev}`);
    // A template that is itself a link is added as a link (the copy's skills link).
    if (src.mode === LINK_MODE) {
      links.set(dest, blob(cwd, src.oid).toString("utf8"));
      continue;
    }
    files.set(dest, {
      content: rendered(blob(cwd, src.oid), values),
      executable: false,
    });
  }

  // The files only a target that declares its deployment carries (its release and infrastructure workflows).
  if (Object.keys(declaredValues).length) {
    for (const [dest, template] of Object.entries(
      manifest.declared?.add ?? {},
    )) {
      const src = byPath.get(template);
      if (!src)
        throw new Error(`declared file template ${template} is not at ${rev}`);
      files.set(dest, {
        content: rendered(blob(cwd, src.oid), values),
        executable: false,
      });
    }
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
      tag: tag ?? rev,
      committedAt: commitDate,
    },
    manifestSha256: createHash("sha256")
      .update(blob(cwd, manifestEntry.oid))
      .digest("hex"),
  };
  files.set(SOURCE_MARKER, {
    content: Buffer.from(JSON.stringify(marker, null, 2) + "\n"),
    executable: false,
  });

  // Held to the review before anything is rewritten or written: a rewrite would hide what it finds.
  const review = reviewSource({
    cwd,
    commit,
    tag: tag ?? rev,
    manifest,
    manifestFile,
    files,
    links,
    declares: Object.keys(declaredValues).length > 0,
  });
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
  const sourceReplica = JSON.parse(
    blob(cwd, byPath.get(REPLICA_FILE).oid).toString("utf8"),
  );
  const targetReplica = {
    ownerName: values.ownerName,
    engineRepository: values.repository,
    imageNamespace: values.imageNamespace,
    docsUrl: values.docsUrl,
    schemaBase: values.schemaBase,
    defaultApiOrigin: values.defaultApiOrigin,
  };
  // The identity pairs, then the manifest's reviewed rewrites (each a phrase the public copy words
  // differently; `{{owner}}` is the owner), then the owner's login wherever either left it.
  // A docs site's page address (`<docsUrl>fleet/`) is the file itself where the copy's docs are read (`fleet.md`).
  const pagePairs = [...files.keys()]
    .map((p) => /^docs\/([\w-]+)\.md$/.exec(p)?.[1])
    .filter((page) => page && sourceReplica.docsUrl)
    .map((page) => [
      `${sourceReplica.docsUrl}${page}/`,
      `${targetReplica.docsUrl}${page}.md`,
    ]);
  const pairs = [
    ...pagePairs,
    ...identityPairs(sourceReplica, targetReplica),
    ...(manifest.rewrite ?? []).map((r) => [r.from, render(r.to, { owner })]),
    ...ownerPairs(sourceReplica, targetReplica),
  ];
  const rewrites = {};
  for (const [p, f] of files) {
    if (p === SOURCE_MARKER) continue;
    const r = rewriteBuffer(f.content, pairs);
    f.content = r.buf;
    if (r.count) rewrites[p] = r.count;
  }

  rmSync(out, { recursive: true, force: true });
  const hash = createHash("sha256");
  for (const p of [...files.keys()].sort()) {
    const f = files.get(p);
    const dest = path.join(out, p);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, f.content);
    if (f.executable) chmodSync(dest, 0o755);
    hash.update(p).update("\0").update(f.content).update("\0");
  }
  for (const p of [...links.keys()].sort()) {
    const dest = path.join(out, p);
    mkdirSync(path.dirname(dest), { recursive: true });
    symlinkSync(links.get(p), dest);
    hash.update(p).update("\0link\0").update(links.get(p)).update("\0");
  }
  return {
    files: files.size + links.size,
    links: [...links.keys()].sort(),
    treeSha256: hash.digest("hex"),
    source: commit,
    template: path.join(cwd, TEMPLATES_DIR),
    identityRewrites: rewrites,
    review: {
      errors: review.errors,
      warnings: review.warnings,
      newSince: review.previous,
      newPaths: review.fresh,
    },
  };
}
