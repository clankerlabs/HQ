import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { hqRepoDir } from "../../fleet/hq.js";
import { resolveFleetFile } from "../../fleet/fleet-file.js";
import { WORKSPACE_ROOT_FLAG } from "../../fleet/layout.js";
import { loadHqFleet } from "../../fleet/list.js";
import { flagString, UsageError, type VerbContext } from "../../verb-io.js";

/**
 * `sandbox pointers --dir <folder> [--dry-run] [--json]`: the pointer files of the folder a session
 * starts in when it holds several repositories. A platform that clones every selected repository into
 * one folder (Claude Code on the web, with more than the HQ selected) starts the session THERE, above
 * the HQ, where no tool finds the HQ's rules, skills or hooks. These files point each tool at them:
 *
 *   AGENTS.md               the HQ is ./<name>: read its AGENTS.md first (Codex, Antigravity)
 *   CLAUDE.md               imports that file and the HQ's AGENTS.md (Claude Code)
 *   .claude/settings.json   the HQ's hooks, each run from the HQ's own folder, and its deny rules
 *   .claude/skills          a link to the HQ's skills folder (and so to the siblings' links in it)
 *   .gemini/settings.json   names AGENTS.md (Antigravity)
 *
 * Every file it writes is recorded in `.hq-pointers.json` (its path and the hash of what was written),
 * so a second run rewrites only what this verb wrote and never a person's own file: one that is there
 * and not recorded, or recorded with another content, is left as it is and named. Nothing is written
 * when `--dir` is the HQ's own folder, where the files are already the HQ's.
 */
const MARKER = ".hq-pointers.json";

interface PointerFile {
  /** The file's path in the folder. */
  path: string;
  /** Its text, or for a link the target it points to. */
  content: string;
  link?: boolean;
}

interface Marker {
  version: 1;
  hq: string;
  files: Record<string, string>;
}

const sha = (text: string): string =>
  `sha256:${crypto.createHash("sha256").update(text).digest("hex")}`;

/** Claude Code reads a project's hooks and settings from the folder it starts in; the HQ's are rewritten to run from the HQ's own folder. */
function pointedSettings(hqSettings: unknown, hqName: string): unknown {
  const s = (hqSettings ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const permissions = s["permissions"] as Record<string, unknown> | undefined;
  if (permissions && Array.isArray(permissions["deny"]))
    out["permissions"] = { deny: permissions["deny"] };
  if (s["hooks"] && typeof s["hooks"] === "object") {
    const hooks = JSON.parse(JSON.stringify(s["hooks"])) as Record<
      string,
      { hooks?: { command?: string }[] }[]
    >;
    for (const matchers of Object.values(hooks))
      for (const m of matchers ?? [])
        for (const h of m.hooks ?? [])
          if (typeof h.command === "string")
            h.command = h.command.replaceAll(
              "$CLAUDE_PROJECT_DIR/",
              `$CLAUDE_PROJECT_DIR/${hqName}/`,
            );
    out["hooks"] = hooks;
  }
  return out;
}

/** The files, rendered for an HQ at `./<hqName>` whose folder is `hqDir`. */
function renderPointers(hqName: string, hqDir: string): PointerFile[] {
  const note = `<!-- written by \`hq sandbox pointers\`; the HQ is ./${hqName} -->`;
  const files: PointerFile[] = [
    {
      path: "AGENTS.md",
      content: `# Several repositories, side by side

This folder holds several repositories, cloned next to each other. The HQ is \`./${hqName}\`: read
\`${hqName}/AGENTS.md\` first, run \`node ${hqName}/packages/hq/bin/hq.mjs ready\` (it says which repositories are
ready and what the others need), and work from there. Its rules and skills hold here too. Before changing another repository, read its own \`AGENTS.md\`.

${note}
`,
    },
    {
      path: "CLAUDE.md",
      content: `@AGENTS.md\n@${hqName}/AGENTS.md\n\n${note}\n`,
    },
    {
      path: path.join(".gemini", "settings.json"),
      content: `${JSON.stringify({ context: { fileName: ["AGENTS.md"] } }, null, 2)}\n`,
    },
  ];
  const settingsFile = path.join(hqDir, ".claude", "settings.json");
  if (fs.existsSync(settingsFile)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined)
      files.push({
        path: path.join(".claude", "settings.json"),
        content: `${JSON.stringify(pointedSettings(parsed, hqName), null, 2)}\n`,
      });
  }
  const skills = [
    path.join(".claude", "skills"),
    path.join(".agents", "skills"),
  ].find((rel) => fs.existsSync(path.join(hqDir, rel)));
  // The link lives in the folder's own .claude/, so its target climbs out of it first.
  if (skills)
    files.push({
      path: path.join(".claude", "skills"),
      content: path.join("..", hqName, skills),
      link: true,
    });
  return files;
}

interface PointersResult {
  dir: string;
  hq: string;
  written: string[];
  kept: string[];
  /** A file that is there and not this verb's: its path and why it was left. */
  skipped: { path: string; why: string }[];
}

function readMarker(dir: string): Marker | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8"));
    return m && m.version === 1 && m.files && typeof m.files === "object"
      ? (m as Marker)
      : null;
  } catch {
    return null;
  }
}

/** What is at `p` now, as the marker records it: a hash of a plain file, `link:<target>` for a link, null for nothing. */
function recordOf(p: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return `link:${fs.readlinkSync(p)}`;
  if (st.isFile()) return sha(fs.readFileSync(p, "utf8"));
  return "other";
}

/** Write the files into `dir` (or, without `write`, say what would be), never over a person's own. */
function writePointers(
  dir: string,
  hqName: string,
  files: readonly PointerFile[],
  { write }: { write: boolean },
): PointersResult {
  const marker = readMarker(dir) ?? { version: 1, hq: hqName, files: {} };
  const result: PointersResult = {
    dir,
    hq: hqName,
    written: [],
    kept: [],
    skipped: [],
  };
  const next: Marker = { version: 1, hq: hqName, files: {} };
  for (const f of files) {
    const at = path.join(dir, f.path);
    const want = f.link ? `link:${f.content}` : sha(f.content);
    const now = recordOf(at);
    const ours = marker.files[f.path];
    if (now === want) {
      result.kept.push(f.path);
      next.files[f.path] = want;
      continue;
    }
    if (now !== null && now !== ours) {
      result.skipped.push({
        path: f.path,
        why: `${f.path} is there and is not what this verb wrote: left as it is${f.link ? "" : `; make sure it points at ./${hqName}`}`,
      });
      continue;
    }
    result.written.push(f.path);
    next.files[f.path] = want;
    if (!write) continue;
    fs.mkdirSync(path.dirname(at), { recursive: true });
    if (now !== null) fs.rmSync(at, { force: true, recursive: false });
    if (f.link) fs.symlinkSync(f.content, at);
    else fs.writeFileSync(at, f.content);
  }
  // A file this verb wrote before and no longer renders is removed, so nothing stale points anywhere.
  for (const [rel, record] of Object.entries(marker.files)) {
    if (next.files[rel] !== undefined || files.some((f) => f.path === rel))
      continue;
    const at = path.join(dir, rel);
    if (recordOf(at) === record) {
      result.written.push(`${rel} (removed)`);
      if (write) fs.rmSync(at, { force: true });
    }
  }
  if (
    write &&
    (result.written.length || !fs.existsSync(path.join(dir, MARKER)))
  )
    fs.writeFileSync(
      path.join(dir, MARKER),
      `${JSON.stringify(next, null, 2)}\n`,
    );
  return result;
}

export async function sandboxPointersVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  if (ctx.args.length > 0)
    throw new UsageError(
      `sandbox pointers takes no words (got ${ctx.args.map((a) => `\`${a}\``).join(" ")}); the folder is --dir <folder>`,
    );
  const dirFlag = flagString(flags, "dir");
  if (!dirFlag)
    throw new UsageError(
      "sandbox pointers needs --dir <folder>: the folder the session starts in, which holds the HQ's checkout",
    );
  const fleetPath = resolveFleetFile(flagString(flags, "fleet"));
  const load = loadHqFleet(fleetPath, undefined, {
    flag: flagString(flags, WORKSPACE_ROOT_FLAG),
    env: io.env,
  });
  if (load.status === "missing") {
    io.err(load.message);
    return 2;
  }
  if (load.status === "invalid") {
    for (const e of load.errors) io.err(`error: ${e}`);
    return 1;
  }
  const hqDir = fs.realpathSync(hqRepoDir(load.value.hq.root));
  let dir: string;
  try {
    dir = fs.realpathSync(path.resolve(dirFlag));
  } catch {
    io.err(`error: ${dirFlag} is not a folder`);
    return 2;
  }
  const rel = path.relative(dir, hqDir);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    io.err(
      rel === ""
        ? `nothing to write: ${dir} is the HQ's own folder, whose files every tool reads already`
        : `error: --dir ${dir} does not hold the HQ's checkout (${hqDir}); the folder is the one the repositories are cloned into`,
    );
    return rel === "" ? 0 : 2;
  }
  const hqName = rel.split(path.sep).join("/");
  const write = flags["dry-run"] !== true;
  const result = writePointers(dir, hqName, renderPointers(hqName, hqDir), {
    write,
  });
  if (flags.json === true) {
    io.out(JSON.stringify({ ...result, dryRun: !write }, null, 2));
    return 0;
  }
  const did = write ? "wrote" : "would write";
  for (const p of result.written) io.out(`${did} ${path.join(dir, p)}`);
  for (const p of result.kept) io.out(`kept ${path.join(dir, p)}`);
  for (const s of result.skipped) io.out(`skipped: ${s.why}`);
  io.out(
    `pointers in ${dir}: the HQ is ./${hqName} (${result.written.length} ${did === "wrote" ? "written" : "to write"}, ${result.kept.length} kept, ${result.skipped.length} skipped)`,
  );
  return 0;
}
