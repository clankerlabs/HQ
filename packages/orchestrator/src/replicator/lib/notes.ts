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
import { readGateConfig, sourceRoot } from "./config.ts";
import {
  NAME_CLASSES,
  compileNames,
  deriveNames,
  findNames,
  publicNames,
} from "./deny.ts";
import { compare, highestRelease, parse } from "./release-tags.ts";

/** Something a public text must not carry: what it is, and what finds it. */
export type Refusal = readonly [
  name: string,
  matcher: { test: (text: string) => boolean },
];

/** A commit as the notes read it. */
export interface CommitEntry {
  subject: string;
  /** Whether it carries a `Public: yes` trailer. */
  public: boolean;
}

/** `type(scope)!: description`, the type in lower case. */
const CONVENTIONAL = /^([a-z]+)(?:\(([^()\s]+)\))?(!)?: (\S.*)$/;

/** Commit types that are about the maintainers' own pipeline and history, never about the copy. */
const INTERNAL_TYPES = new Set(["revert", "ci", "chore"]);

/**
 * The scopes of a commit that name something the copy carries: the engine and its parts, the gateway, its web app, the
 * images, the docs, the shared package and the apps. Only a subject with one of these is published; a
 * subject with another scope or none is about something the copy does not carry (the maintainers' own
 * plan, pipeline, sites and files) or says too little to tell, and the maintainer writes the line by hand
 * when it should be in the notes (`publish.ts --notes`, which holds the same rule).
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
const VOCABULARY: readonly Refusal[] = [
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
const COMMIT_ID: readonly Refusal[] = [
  ["a commit id", /\b[0-9a-f]{40}\b/i],
  ["a commit id", /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,39}\b/i],
  [
    "a commit id",
    /(?:\b(?:commits?|sha|hash|revert(?:s|ed)?|rev|cherry-picks?|from|of|at|see|ref)\s+|\(\s*)(?!ed25519\b)(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,39}\b/i,
  ],
];

/** What a subject must never carry into the public copy, each named for the report of what was dropped. */
const REFUSED: readonly Refusal[] = [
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
 */
export function optedIn({ subject, public: trailer }: CommitEntry): {
  optIn: boolean;
  subject: string;
} {
  const text = subject.replace(/\s+/g, " ").trim();
  const m = CONVENTIONAL.exec(text);
  const description = m?.[4] ?? "";
  if (m && SUBJECT_MARKER.test(description)) {
    const rest = description.replace(SUBJECT_MARKER, "");
    return {
      optIn: true,
      subject: `${m[1]}${m[2] ? `(${m[2]})` : ""}${m[3] ?? ""}: ${rest}`,
    };
  }
  return { optIn: trailer, subject };
}

/** The previous release of `tag`: the highest release below it; a final release looks back to a final one. */
export function previousTag(
  tag: string,
  tags: readonly string[],
): string | null {
  const v = parse(tag);
  if (!v) throw new Error(`not a release tag: ${tag}`);
  return highestRelease(
    tags,
    (p) => compare(p, v) < 0 && (v.pre !== null || p.pre === null),
  );
}

/** One subject as the notes may carry it, or why it was left out. */
export type ScrubbedSubject =
  | { text: string; reason: null }
  | { text: null; reason: string };

/** Holds one subject to the rules; `deny` is the identities of the source that must not appear. */
export function scrubSubject(
  subject: string,
  deny: readonly Refusal[] = [],
): ScrubbedSubject {
  const text = subject
    .replace(/\s+/g, " ")
    .replace(/ \(#\d+\)$/, "")
    .trim();
  const m = CONVENTIONAL.exec(text);
  if (!m) return { text: null, reason: "not a conventional subject" };
  if (INTERNAL_TYPES.has(m[1]!))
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
export function commitEntries(
  cwd: string,
  from: string | null,
  to: string,
): CommitEntry[] {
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
    .filter(([id = ""]) => !unpublished.has(id))
    .map(([, subject = "", values = ""]) => ({
      subject,
      public: values
        .split(RECORD_OR_LINE)
        .some((v) => /^\s*(?:yes|true)\s*$/i.test(v)),
    }));
}

/**
 * The kept subjects, once each, and how many were left out for each reason. A commit is kept only when it
 * opted in (`optedIn`) and its subject passes `scrubSubject`; every other is counted and never shown.
 */
export function selectSubjects(
  entries: readonly CommitEntry[],
  deny: readonly Refusal[] = [],
): { kept: string[]; dropped: Record<string, number> } {
  const kept = new Set<string>();
  const dropped: Record<string, number> = {};
  const drop = (reason: string) => {
    dropped[reason] = (dropped[reason] ?? 0) + 1;
  };
  for (const entry of entries) {
    const { optIn, subject } = optedIn(entry);
    if (!optIn) {
      drop("not opted in (public: or a Public: trailer)");
      continue;
    }
    const r = scrubSubject(subject, deny);
    if (r.text === null) drop(r.reason);
    else kept.add(r.text);
  }
  return { kept: [...kept], dropped };
}

/** The list the commit message and the changelog section share: one `- subject` line each. */
export function noteList(kept: readonly string[]): string {
  return kept.map((s) => `- ${s}`).join("\n");
}

/**
 * Checks a notes file before it is used: only `- subject` lines, each one a subject `scrubSubject`
 * keeps. Whatever else a file holds (a body, a trailer, a link) refuses the release rather than being
 * trimmed, so what is published is what was generated.
 */
export function assertNotes(
  notes: string,
  deny: readonly Refusal[] = [],
): string {
  for (const line of notes.split("\n")) {
    if (!line.trim()) continue;
    const m = /^- (.+)$/.exec(line);
    const r = m && scrubSubject(m[1]!, deny);
    if (!r?.text || r.text !== m?.[1])
      throw new Error(
        `the release notes carry a line that is not a notes line (${r ? (r.reason ?? "it would be changed") : "not a list line"}): ${JSON.stringify(line.slice(0, 80))}`,
      );
  }
  return notes.trim();
}

/**
 * What the release is about to publish, checked as a whole: the generated text (a commit message, a
 * changelog section) must hold nothing the line checks would drop. The notes were checked line by line,
 * and the gate (`check.ts`) never sees a file the publisher writes after it ran, so this is the same
 * rules over the final bytes.
 */
export function assertPublicText(
  text: string,
  what: string,
  deny: readonly Refusal[] = [],
): string {
  for (const [name, re] of [...REFUSED, ...deny])
    if (re.test(text))
      throw new Error(
        `${what} would publish something the copy must not carry: it names ${name}`,
      );
  return text;
}

/**
 * The names the leak gate refuses (derived from the source's files, `deny.ts`), one rule per class, minus
 * the organisation that is the target owner's own name and the literals the target declares
 * (`allowValues`). With no owner and no values, every one. `manifestFile` is the path, in the source, of the manifest of the replica being published (default: this
 * repository's own).
 */
export function denyFor({
  owner,
  source = sourceRoot(),
  allowValues = [],
  manifestFile,
}: {
  owner?: string | undefined;
  source?: string;
  allowValues?: readonly string[] | undefined;
  manifestFile?: string | undefined;
} = {}): Refusal[] {
  const { manifest } = readGateConfig(source, manifestFile);
  const names = deriveNames(source, manifest);
  const allowed = publicNames(source);
  return Object.entries(NAME_CLASSES).flatMap(([cls, label]): Refusal[] => {
    const compiled = compileNames(
      names.filter((n) => n.cls === cls),
      { allowed, targetOwner: owner, allowValues },
    );
    if (!compiled.entries.length) return [];
    return [[label, { test: (text) => findNames(text, compiled).length > 0 }]];
  });
}

/** The whole message of the release commit: a subject, the list, the source tag, nothing else. */
export function commitMessage({
  tag,
  notes,
}: {
  tag: string;
  notes: string;
}): string {
  const list = `${notes.trim() || NO_OPT_IN_NOTE}\n\n`;
  return `release ${tag}\n\n${list}Source tag: ${tag}\n`;
}

/** One section of CHANGELOG.md. `date` is the release commit's own date (YYYY-MM-DD). */
export function changelogSection({
  tag,
  date,
  notes,
}: {
  tag: string;
  date: string;
  notes: string;
}): string {
  const list = notes.trim() || NO_OPT_IN_NOTE;
  return `## ${tag} (${date})\n\n${list}\n`;
}

/**
 * An earlier CHANGELOG.md held to the rules a release's notes follow TODAY: every list line of every
 * section that `scrubSubject` would drop is dropped, and a section left with none says so. The file is
 * derived from the notes, so a line an earlier, laxer rule let through leaves it at the next release.
 */
export function scrubChangelog(
  text: string,
  deny: readonly Refusal[] = [],
): string {
  const [header = "", ...sections] = text.split(/^(?=## )/m);
  const kept = sections.map((section) => {
    const [heading = "", ...lines] = section.split("\n");
    const notes = lines.filter((line) => {
      const subject = /^- (.+)$/.exec(line)?.[1];
      return subject && scrubSubject(subject, deny).text === subject;
    });
    return [heading, "", ...(notes.length ? notes : [NO_OPT_IN_NOTE])].join(
      "\n",
    );
  });
  return `${[header.trimEnd(), ...kept].filter(Boolean).join("\n\n")}\n`;
}

/**
 * The CHANGELOG.md of the copy after one more release: the header the export carries, this release's
 * section, then every earlier section of the file the target already holds. A release that is already
 * in the file keeps its place and is not written twice, so a re-run changes nothing.
 */
export function prependChangelog({
  header,
  previous,
  section,
  tag,
}: {
  header: string;
  /** What the target already holds, or null when it holds none. */
  previous: string | null;
  section: string;
  tag: string;
}): string {
  const earlier = /^## [\s\S]*/m.exec(previous ?? "")?.[0].trim() ?? "";
  const escaped = tag.replace(/[.+]/g, "\\$&");
  const has = new RegExp(`^## ${escaped} \\(`, "m").test(earlier);
  const sections = has ? [earlier] : [section.trim(), earlier];
  return `${header.trim()}\n\n${sections.filter(Boolean).join("\n\n")}\n`;
}

/** Every release-shaped tag the repository holds. */
export function releaseTags(cwd: string): string[] {
  return execFileSync("git", ["tag", "--list"], { cwd, encoding: "utf8" })
    .split("\n")
    .filter((t) => parse(t));
}
