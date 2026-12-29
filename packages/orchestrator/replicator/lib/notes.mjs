// Release notes for the public copy, generated from the source's own history.
//
// A release of the copy is one commit. Its message, and the section the release prepends to the copy's
// CHANGELOG.md, say the same thing and nothing more: the conventional commit subjects since the previous
// release tag, and the source tag. They are built from commit SUBJECTS only, so no trailer, no author
// address and no body ever reaches them, and a subject is published only when its author opted it in
// (`public:` after the colon of the subject, or a `Public: yes` trailer: `optedIn`). Every subject that did
// is checked once more before it is kept:
// a link, an address, a session link, a commit id, or a subject that names the source's identity is
// dropped, never rewritten. Plain Node 22, no dependency.
import { execFileSync } from "node:child_process";
import { compare, parse } from "./release-tags.mjs";

/** `type(scope)!: description`, the type in lower case. */
const CONVENTIONAL = /^([a-z]+)(?:\(([^()\s]+)\))?(!)?: (\S.*)$/;

/** Commit types that are about the maintainers' own pipeline and history, never about the copy. */
const INTERNAL_TYPES = new Set(["revert", "ci", "chore"]);

/**
 * The scopes of a commit that name something the copy carries: the engine and its parts, the gateway, its web app, the
 * images, the docs, the shared package and the apps. Only a subject with one of these is published; a
 * subject with another scope or none is about something the copy does not carry (the maintainers' own
 * plan, pipeline, sites and files) or says too little to tell, and the maintainer writes the line by hand
 * when it should be in the notes (`publish.mjs --notes`, which holds the same rule).
 */
export const PUBLIC_SCOPES = new Set([
  "orchestrator",
  "gateway",
  "app",
  "integrations",
  "images",
  "docs",
  "common",
  "client",
  "coordinator",
  "host",
  "pod",
  "container",
  "fleet",
  "examples",
  "schema",
]);

/**
 * Words that belong to the maintainers' own vocabulary: the private deployment, its plan and finding ids,
 * the names the standards used before the public ones, the private engine, a drill. A subject that
 * uses one is dropped whatever its type and scope, because it was written for the people who work in
 * the source, not for a reader of the copy. Each is named for the report of what was dropped.
 */
export const VOCABULARY = [
  ["the house", /\bhouse(?:'s|s)?\b/i],
  ["a sister project", /\bsister\b/i],
  ["a plan or decision id", /\b(?:T\d{3}|[DE]\d{1,3})\b/],
  ["a former standard name", /\bclanker-(?:monorepo|hqrepo)\b/i],
  ["the private engine", /\bprivate (?:engine|tree|repo(?:sitory)?)\b/i],
  ["a maintainer workflow", /\b(?:orchestrator-(?:ci|deploy)|ci-audit)\b/i],
  ["a drill", /\bdrills?\b/i],
  // The copy speaks in no one's voice, and of one mode only: a line in the first person plural, or one
  // that names another way of running this project (by someone else, for you), is the maintainers'.
  ["a first-person voice", /\b(?:we|us|our|ours|ourselves)\b/i],
  [
    "another mode",
    /\b(?:based mode|managed mode|operated (?:by|for)|managed (?:by|for)|hosted (?:by|for)|(?:operated|managed|hosted) page)\b/i,
  ],
  // A line about the export itself, not about anything the copy does.
  [
    "the export",
    /\b(?:public copy|the copy|private (?:folders?|projects?|names?|copy))\b/i,
  ],
  ["a review finding", /\b(?:review findings?|finding ids?)\b/i],
  [
    "a clean-up of the history",
    /\b(?:plan ids?|owner notes?|stor(?:y|ies)|narrat\w+)\b/i,
  ],
  // A weakness and when it was found or mended: a reader of the notes could date the exposure from it.
  [
    "an incident or a weakness",
    /\b(?:leak(?:s|ed|ing)?|holes?|bypass(?:es|ed)?|expos(?:e|es|ed|ing|ure)|rotated|revoked|incidents?|outages?|post-?mortems?|CVE-\d+|vulnerab\w*|exploit\w*|scrub(?:s|bed|bing)?|breach\w*|compromis\w*|security|attack(?:s|ed|er|ers)?|advisor(?:y|ies)|injection|traversal|ssrf|xss|csrf)\b/i,
  ],
];

/**
 * An abbreviated commit id: 7 to 39 hexadecimal digits holding a letter and a digit, named by the word
 * before it (commit, sha, revert, from, of, at, see) or set in parentheses. A bare run of hex digits is
 * not one: `ed25519` and an eight digit number are ordinary words of a subject. A run of 12 or more
 * is an id wherever it stands, and a full 40 character id always is.
 */
const COMMIT_ID = [
  ["a commit id", /\b[0-9a-f]{40}\b/i],
  ["a commit id", /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,39}\b/i],
  [
    "a commit id",
    /(?:\b(?:commits?|sha|hash|revert(?:s|ed)?|rev|cherry-picks?|from|of|at|see|ref)\s+|\(\s*)(?!ed25519\b)(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,39}\b/i,
  ],
];

/** What a subject must never carry into the public copy, each named for the report of what was dropped. */
const REFUSED = [
  ["a link", /https?:\/\/|\bwww\./i],
  ["an address", /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/],
  ["a session link", /claude\.ai|session_[0-9A-Za-z]+|\/code\/session/i],
  [
    "a trailer",
    /\b(?:Co-Authored-By|Signed-off-by|Claude-Session|Source-Tag|Source-Commit|Reviewed-by)\b/i,
  ],
  ...COMMIT_ID,
  ...VOCABULARY,
];

/**
 * What a release says when no subject opted in. A reader of the notes learns nothing but that the release
 * has changes, never which of the source's private commits were left out.
 */
export const NO_OPT_IN_NOTE = "Maintenance and fixes.";

/** What separates the values of a trailer: the record separator the format asks for, or a line end. */
const RECORD_OR_LINE = new RegExp(`${String.fromCharCode(0x1e)}|\\n`);

/** The marker after the colon of a conventional subject: `fix(gateway): public: refuse a stale token`. */
const SUBJECT_MARKER = /^(\s*)public:\s+/i;

/**
 * Whether a commit opted in to the notes, and its subject without the marker. A commit opts in by writing
 * `public:` right after the colon of its subject, or by a `Public: yes` (or `true`) trailer. The release
 * notes carry nothing else: a subject that opted in is still held to `scrubSubject`.
 * `item` is a subject, or `{ subject, public }` where `public` says the trailer was there.
 * @returns {{ optIn: boolean, subject: string }}
 */
export function optedIn(item) {
  const subject = typeof item === "string" ? item : item.subject;
  const trailer = typeof item === "string" ? false : item.public === true;
  const text = subject.replace(/\s+/g, " ").trim();
  const m = CONVENTIONAL.exec(text);
  if (m && SUBJECT_MARKER.test(m[4])) {
    const rest = m[4].replace(SUBJECT_MARKER, "");
    return {
      optIn: true,
      subject: `${m[1]}${m[2] ? `(${m[2]})` : ""}${m[3] ?? ""}: ${rest}`,
    };
  }
  return { optIn: trailer, subject };
}

/** The previous release of `tag`: the highest release below it; a final release looks back to a final one. */
export function previousTag(tag, tags) {
  const v = parse(tag);
  if (!v) throw new Error(`not a release tag: ${tag}`);
  let best = null;
  for (const t of tags) {
    const p = parse(t);
    if (!p || compare(p, v) >= 0) continue;
    if (!v.pre && p.pre) continue;
    if (!best || compare(p, best.parsed) > 0) best = { tag: t, parsed: p };
  }
  return best ? best.tag : null;
}

/**
 * One subject, as the notes may carry it, or null with the reason it was left out.
 * `deny` is a list of [name, RegExp]: the identities of the source that must not appear.
 */
export function scrubSubject(subject, deny = []) {
  const text = subject
    .replace(/\s+/g, " ")
    .replace(/ \(#\d+\)$/, "")
    .trim();
  const m = CONVENTIONAL.exec(text);
  if (!m) return { text: null, reason: "not a conventional subject" };
  if (INTERNAL_TYPES.has(m[1]))
    return { text: null, reason: "a change to the maintainers' own pipeline" };
  if (!m[2] || !PUBLIC_SCOPES.has(m[2]))
    return { text: null, reason: "a change outside the public scopes" };
  for (const [name, re] of [...REFUSED, ...deny])
    if (re.test(text)) return { text: null, reason: `names ${name}` };
  return { text, reason: null };
}

/**
 * The commits in `from..to` (or all of `to` when there is no `from`), newest first, as `{ subject, public }`:
 * the subject, and whether the commit carries a `Public: yes` trailer. A commit that a later one in the range
 * names in an `Unpublish: <full commit id>` trailer is left out, whatever its subject says: history on the
 * trunk is never rewritten, so this is how a line is taken back. Nothing else of a commit is read.
 */
export function commitEntries(cwd, from, to) {
  const range = from ? `${from}..${to}` : to;
  const out = execFileSync(
    "git",
    [
      "log",
      "--no-merges",
      "-z",
      "--format=%H%x1f%s%x1f%(trailers:key=Public,valueonly,separator=%x1e)%x1f%(trailers:key=Unpublish,valueonly,separator=%x1e)",
      range,
    ],
    { cwd, encoding: "utf8", maxBuffer: 1 << 28 },
  );
  const commits = out
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.split("\x1f"));
  const unpublished = new Set(
    commits.flatMap(([, , , ids = ""]) =>
      ids.split(RECORD_OR_LINE).map((id) => id.trim()),
    ),
  );
  return commits
    .filter(([id]) => !unpublished.has(id))
    .map(([, subject, values = ""]) => {
      return {
        subject,
        public: values
          .split(RECORD_OR_LINE)
          .some((v) => /^\s*(?:yes|true)\s*$/i.test(v)),
      };
    });
}

/**
 * The kept subjects, once each, and how many were left out for each reason. A commit is kept only when it
 * opted in (`optedIn`) and its subject passes `scrubSubject`; every other is counted and never shown.
 * `items` are subjects, or `{ subject, public }` as `commitEntries` reads them.
 */
export function selectSubjects(items, deny = []) {
  const kept = [];
  const seen = new Set();
  const dropped = {};
  for (const item of items) {
    const { optIn, subject } = optedIn(item);
    if (!optIn) {
      const reason = "not opted in (public: or a Public: trailer)";
      dropped[reason] = (dropped[reason] ?? 0) + 1;
      continue;
    }
    const r = scrubSubject(subject, deny);
    if (r.text === null) {
      dropped[r.reason] = (dropped[r.reason] ?? 0) + 1;
      continue;
    }
    if (seen.has(r.text)) continue;
    seen.add(r.text);
    kept.push(r.text);
  }
  return { kept, dropped };
}

/** The list the commit message and the changelog section share: one `- subject` line each. */
export function noteList(kept) {
  return kept.map((s) => `- ${s}`).join("\n");
}

/**
 * Checks a notes file before it is used: only `- subject` lines, each one a subject `scrubSubject`
 * keeps. Whatever else a file holds (a body, a trailer, a link) refuses the release rather than being
 * trimmed, so what is published is what was generated.
 */
export function assertNotes(notes, deny = []) {
  for (const line of notes.split("\n")) {
    if (!line.trim()) continue;
    const m = /^- (.+)$/.exec(line);
    const r = m
      ? scrubSubject(m[1], deny)
      : { text: null, reason: "not a list line" };
    if (r.text === null || r.text !== m[1])
      throw new Error(
        `the release notes carry a line that is not a notes line (${r.reason ?? "it would be changed"}): ${JSON.stringify(line.slice(0, 80))}`,
      );
  }
  return notes.trim();
}

/**
 * What the release is about to publish, checked as a whole: the generated text (a commit message, a
 * changelog section) must hold nothing the line checks would drop. The notes were checked line by line,
 * and the gate (`check.mjs`) never sees a file the publisher writes after it ran, so this is the same
 * rules over the final bytes.
 */
export function assertPublicText(text, what, deny = []) {
  for (const [name, re] of [...REFUSED, ...deny])
    if (re.test(text))
      throw new Error(
        `${what} would publish something the copy must not carry: it names ${name}`,
      );
  return text;
}

/**
 * The names the leak gate refuses (derived from the source's files, `deny.mjs`), one rule per class, minus
 * the organisation that is the target owner's own name and the literals the target declares
 * (`allowValues`, `deny.mjs`). With no owner and no values, every one. Each entry is
 * `[rule, matcher]` with `matcher.test(text)`, which is how `assertPublicText` reads a deny list.
 * `manifestFile` is the path, in the source, of the manifest of the replica being published (default: this
 * repository's own).
 */
export async function denyFor(
  owner,
  source = sourceRoot(),
  allowValues = [],
  manifestFile = undefined,
) {
  const { NAME_CLASSES, compileNames, deriveNames, findNames, publicNames } =
    await import("./deny.mjs");
  const { readGateConfig } = await import("./config.mjs");
  const { manifest } = readGateConfig(source, manifestFile);
  const names = deriveNames(source, manifest);
  const allowed = publicNames(source);
  return Object.entries(NAME_CLASSES)
    .map(([cls, label]) => [
      label,
      compileNames(
        names.filter((n) => n.cls === cls),
        { allowed, targetOwner: owner, allowValues },
      ),
    ])
    .filter(([, compiled]) => compiled.entries.length)
    .map(([label, compiled]) => [
      label,
      { test: (text) => findNames(text, compiled).length > 0 },
    ]);
}

/** The repository the working directory is in. */
function sourceRoot() {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return process.cwd();
  }
}

/** The whole message of the release commit: a subject, the list, the source tag, nothing else. */
export function commitMessage({ tag, notes }) {
  const list = `${notes.trim() || NO_OPT_IN_NOTE}\n\n`;
  return `release ${tag}\n\n${list}Source tag: ${tag}\n`;
}

/** One section of CHANGELOG.md. `date` is the release commit's own date (YYYY-MM-DD). */
export function changelogSection({ tag, date, notes }) {
  const list = notes.trim() ? notes.trim() : NO_OPT_IN_NOTE;
  return `## ${tag} (${date})\n\n${list}\n`;
}

/**
 * An earlier CHANGELOG.md held to the rules a release's notes follow TODAY: every list line of every
 * section that `scrubSubject` would drop is dropped, and a section left with none says so. The file is
 * derived from the notes, so a line an earlier, laxer rule let through leaves it at the next release.
 */
export function scrubChangelog(text, deny = []) {
  const out = [];
  let section = null;
  const flush = () => {
    if (!section) return;
    if (!section.some((l) => l.startsWith("- "))) section.push(NO_OPT_IN_NOTE);
    out.push(section.join("\n"));
  };
  const blocks = text.split(/^(?=## )/m);
  out.push(blocks.shift().trimEnd());
  for (const block of blocks) {
    const [heading, ...rest] = block.trimEnd().split("\n");
    section = [heading, ""];
    for (const line of rest) {
      if (
        !line.trim() ||
        line === NO_OPT_IN_NOTE ||
        line === "No notable changes."
      )
        continue;
      const m = /^- (.+)$/.exec(line);
      if (m && scrubSubject(m[1], deny).text === m[1]) section.push(line);
    }
    flush();
  }
  return `${out.filter(Boolean).join("\n\n")}\n`;
}

/**
 * The CHANGELOG.md of the copy after one more release: the header the export carries, this release's
 * section, then every earlier section of the file the target already holds. A release that is already
 * in the file keeps its place and is not written twice, so a re-run changes nothing.
 */
export function prependChangelog({ header, previous, section, tag }) {
  const at = previous ? previous.search(/^## /m) : -1;
  const earlier = at >= 0 ? previous.slice(at).trim() : "";
  const escaped = tag.replace(/[.+]/g, "\\$&");
  const has = new RegExp(`^## ${escaped} \\(`, "m").test(earlier);
  const sections = has ? [earlier] : [section.trim(), earlier];
  return `${header.trim()}\n\n${sections.filter(Boolean).join("\n\n")}\n`;
}

/** Every release-shaped tag the repository holds. */
export function releaseTags(cwd) {
  return execFileSync("git", ["tag", "--list"], { cwd, encoding: "utf8" })
    .split("\n")
    .filter((t) => parse(t));
}
