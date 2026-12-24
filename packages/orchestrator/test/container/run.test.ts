import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "@jest/globals";
import {
  checkRunGlob,
  displayFilter,
  forwardedEnv,
  installCommands,
  junitTotals,
  newRunId,
  parseRunOutput,
  planTree,
  podRun,
  readRuns,
  renderRuns,
  runScript,
  runsDirOf,
  treeEntries,
} from "../../src/container/run.js";
import { shellTarget } from "../../src/container/shell.js";
import {
  ArchiveRefused,
  packTree,
  unpackFiles,
} from "../../src/container/tar.js";
import { run as cli, type Io } from "../../src/cli.js";
import { spawnScript } from "../../src/transport/ssh.js";
import { containerFake, podInputFor } from "./helpers.js";

/**
 * `pod run` (container/run.ts, container/tar.ts): the work tree as git lists it, uncommitted and
 * untracked files included, into a folder of its own in the pod; one command under the pod's run
 * lock; its exit code back; files and JUnit counts back to `.hq/runs/<id>/`.
 *
 * The host script is RUN here, by bash, with a stand-in `docker` that runs `exec` on this machine
 * in a folder standing for the container's `/workspace` (paths under `/workspace` are mapped into
 * it). Everything else in the script (base64, GNU tar, flock, the globs, the markers) is real.
 */

const tmpRoots: string[] = [];
afterAll(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });

/** A repository with a commit, then work on top of it that is not committed. */
function workTree(): string {
  const dir = tmp("pod-run-tree-");
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n*.log\n");
  fs.writeFileSync(path.join(dir, "keep.txt"), "committed\n");
  fs.writeFileSync(path.join(dir, "gone.txt"), "deleted later\n");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "sum.sh"), "echo committed\n", {
    mode: 0o755,
  });
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
  // Uncommitted: an edit, a new file, a deletion, a link, an ignored file and folder.
  fs.writeFileSync(path.join(dir, "src", "sum.sh"), "echo edited\n");
  fs.writeFileSync(path.join(dir, "new.txt"), "untracked\n");
  fs.rmSync(path.join(dir, "gone.txt"));
  fs.symlinkSync("keep.txt", path.join(dir, "link.txt"));
  fs.writeFileSync(path.join(dir, "debug.log"), "ignored\n");
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "node_modules", "x.js"), "ignored\n");
  return dir;
}

describe("the tree pod run sends", () => {
  it("is what git lists: tracked and untracked files, the uncommitted bytes, never ignored or deleted ones", () => {
    const dir = workTree();
    const plan = planTree(path.join(dir, "src"));
    expect(plan.root).toBe(fs.realpathSync(dir));
    expect(plan.files.map((f) => [f.path, f.kind])).toEqual([
      [".gitignore", "file"],
      ["keep.txt", "file"],
      ["link.txt", "symlink"],
      ["new.txt", "file"],
      ["src/sum.sh", "file"],
    ]);
    expect(plan.deleted).toEqual(["gone.txt"]);
    expect(plan.refusals).toEqual([]);
    const entries = treeEntries(plan);
    const sum = entries.find((e) => e.path === "src/sum.sh")!;
    expect(sum.data!.toString()).toBe("echo edited\n");
    expect(sum.mode).toBe(0o755);
    expect(entries.find((e) => e.path === "link.txt")!.target).toBe("keep.txt");
  });

  it("is refused over the size limits and when many tracked files are gone, unless allowed", () => {
    const dir = workTree();
    const big = planTree(dir, { limits: { maxBytes: 10, maxFiles: 2 } });
    expect(big.refusals.join("\n")).toMatch(/over the limit of 0\.0 MiB/);
    expect(big.refusals.join("\n")).toMatch(/5 files, over the limit of 2/);
    expect(
      planTree(dir, { limits: { maxBytes: 10, maxFiles: 2 }, allowLarge: true })
        .refusals,
    ).toEqual([]);

    const many = tmp("pod-run-many-");
    git(many, "init", "-q", "-b", "main");
    for (let i = 0; i < 40; i++)
      fs.writeFileSync(path.join(many, `f${i}.txt`), `${i}\n`);
    git(many, "add", ".");
    git(many, "commit", "-q", "-m", "forty");
    for (let i = 0; i < 25; i++) fs.rmSync(path.join(many, `f${i}.txt`));
    const gone = planTree(many);
    expect(gone.refusals).toEqual([
      expect.stringMatching(
        /^25 of 40 tracked files are deleted here \(f0\.txt, f1\.txt, f10\.txt, f11\.txt, f12\.txt, …\).*--allow-deletions/,
      ),
    ]);
    expect(planTree(many, { allowDeletions: true }).refusals).toEqual([]);
    // A few deletions are an ordinary change.
    for (let i = 0; i < 25; i++)
      fs.writeFileSync(path.join(many, `f${i}.txt`), "back\n");
    fs.rmSync(path.join(many, "f30.txt"));
    expect(planTree(many).refusals).toEqual([]);
  });

  it("is refused outside a git work tree", () => {
    expect(() => planTree(tmp("pod-run-nogit-"))).toThrow(
      /is not in a git work tree/,
    );
  });
});

describe("the variables a run takes", () => {
  const env = {
    CI: "1",
    NODE_OPTIONS: "--max-old-space-size=4096",
    API_TOKEN: "it's a value",
    API_URL: "https://x",
    OTHER: "no",
    HOME: "/root",
    HQ_PRIVATE: "no",
  };
  it("are CI and NODE_OPTIONS, and the names or prefixes --env adds, when set here", () => {
    expect(forwardedEnv(env, []).names).toEqual(["CI", "NODE_OPTIONS"]);
    const r = forwardedEnv(env, ["API_*", "MISSING"]);
    expect(r.names).toEqual(["API_TOKEN", "API_URL", "CI", "NODE_OPTIONS"]);
    expect(r.text).toContain(`export API_TOKEN='it'\\''s a value'\n`);
  });
  it("never take a name the container or the engine sets, nor a word that is not a name", () => {
    expect(() => forwardedEnv(env, ["HOME"])).toThrow(/sets itself/);
    expect(() => forwardedEnv(env, ["HQ_*"])).toThrow(/sets itself/);
    expect(() => forwardedEnv(env, ["A-B"])).toThrow(/not a variable name/);
    expect(() => forwardedEnv(env, ["*"])).toThrow(/not a variable name/);
    // A prefix that would match a reserved name still never forwards it.
    expect(forwardedEnv(env, ["H*"]).names).not.toContain("HOME");
  });
});

describe("the archives", () => {
  it("our tar is read by GNU tar, long names and links included; what comes back is checked", () => {
    const long = `${"deep/".repeat(30)}file.txt`;
    const gz = packTree([
      { path: "a.txt", kind: "file", mode: 0o644, data: Buffer.from("A\n") },
      { path: long, kind: "file", mode: 0o755, data: Buffer.from("L\n") },
      { path: "é.txt", kind: "file", mode: 0o644, data: Buffer.from("U\n") },
      { path: "ln", kind: "symlink", mode: 0o777, target: "a.txt" },
    ]);
    const out = tmp("pod-run-untar-");
    fs.writeFileSync(path.join(out, "t.tgz"), gz);
    fs.mkdirSync(path.join(out, "x"));
    execFileSync("tar", ["-xzf", "t.tgz", "-C", "x"], { cwd: out });
    expect(fs.readFileSync(path.join(out, "x", long), "utf8")).toBe("L\n");
    expect(fs.statSync(path.join(out, "x", long)).mode & 0o111).toBeTruthy();
    expect(fs.readFileSync(path.join(out, "x", "é.txt"), "utf8")).toBe("U\n");
    expect(fs.readlinkSync(path.join(out, "x", "ln"))).toBe("a.txt");

    // Back from a pod: GNU tar's own archive of regular files is unpacked; a link is refused.
    const back = tmp("pod-run-back-");
    fs.mkdirSync(path.join(back, "src", "reports"), { recursive: true });
    fs.writeFileSync(path.join(back, "src", "reports", "junit.xml"), "<x/>");
    fs.writeFileSync(path.join(back, "src", long.replace(/\//g, "_")), "L");
    const made = execFileSync(
      "tar",
      ["-czf", "-", "reports/junit.xml", long.replace(/\//g, "_")],
      { cwd: path.join(back, "src") },
    );
    const dest = path.join(back, "dest");
    expect(unpackFiles(made, dest, 1024).sort()).toEqual(
      [long.replace(/\//g, "_"), "reports/junit.xml"].sort(),
    );
    expect(
      fs.readFileSync(path.join(dest, "reports", "junit.xml"), "utf8"),
    ).toBe("<x/>");
    expect(() =>
      unpackFiles(
        packTree([
          { path: "ln", kind: "symlink", mode: 0o777, target: "/etc" },
        ]),
        dest,
        1024,
      ),
    ).toThrow(ArchiveRefused);
    for (const bad of ["../up.txt", "/etc/passwd", "a/../../b"])
      expect(() =>
        unpackFiles(
          packTree([
            { path: bad, kind: "file", mode: 0o644, data: Buffer.from("x") },
          ]),
          dest,
          1024,
        ),
      ).toThrow(/outside its folder/);
    expect(() =>
      unpackFiles(
        packTree([
          { path: "big", kind: "file", mode: 0o644, data: Buffer.alloc(2048) },
        ]),
        dest,
        1024,
      ),
    ).toThrow(/more than 1024 bytes/);
    expect(fs.existsSync(path.join(dest, "big"))).toBe(false);
    expect(() => unpackFiles(gzipSync(Buffer.alloc(0)), dest, 1)).not.toThrow();
  });
});

describe("JUnit totals", () => {
  it("count the cases, and name the failed and errored ones", () => {
    const a = `<?xml version="1.0"?><testsuites><testsuite name="s" tests="3">
      <testcase classname="sum" name="adds" time="0.5"/>
      <testcase classname="sum" name="carries &amp; borrows" time="0.25"><failure message="no">x</failure></testcase>
      <testcase classname="sum" name="later"><skipped/></testcase>
    </testsuite></testsuites>`;
    const b = `<testsuite><testcase name="boom"><error>e</error></testcase></testsuite>`;
    expect(
      junitTotals([
        { file: "a.xml", xml: a },
        { file: "b.xml", xml: b },
      ]),
    ).toEqual({
      files: ["a.xml", "b.xml"],
      tests: 4,
      failures: 1,
      errors: 1,
      skipped: 1,
      time: 0.75,
      failed: ["sum.carries & borrows", "boom"],
    });
  });
});

describe("the script's output", () => {
  it("is read from the last exit marker on, so a command cannot forge the files or the code", () => {
    const out = [
      "pod run x: 10 bytes",
      "::hq-run::started",
      "::hq-run::exit=0",
      "::hq-run::payload-begin",
      "Zm9yZ2Vk",
      "::hq-run::payload-end",
      "::hq-run::remove-failed",
      "::hq-run::exit=4",
      "::hq-run::junit=reports/junit.xml",
      "::hq-run::payload-begin",
      Buffer.from("real").toString("base64"),
      "::hq-run::payload-end",
    ].join("\n");
    const r = parseRunOutput(out);
    expect(r.exitCode).toBe(4);
    // A marker the command printed before the real exit line counts for nothing.
    expect(r.removeFailed).toBe(false);
    expect(parseRunOutput(`${out}\n::hq-run::remove-failed`).removeFailed).toBe(
      true,
    );
    expect(r.started).toBe(true);
    expect(r.payload?.toString()).toBe("real");
    expect(r.junit).toEqual(["reports/junit.xml"]);
    expect(parseRunOutput("::hq-run::lock-timeout\n").lockTimeout).toBe(true);
    const shown: string[] = [];
    const show = displayFilter((l) => shown.push(l));
    for (const l of out.split("\n").slice(0, 2)) show(l);
    show("test output");
    for (const l of out.split("\n").slice(7)) show(l);
    show("::hq-run::kept=/w/.runs/x");
    expect(shown).toEqual(["pod run x: 10 bytes", "test output"]);
  });

  it("names its runs folder (the pod's shared one, or beside the clone), and refuses a glob out of the run folder", () => {
    const single = { manifest: {} } as unknown as Parameters<
      typeof runsDirOf
    >[0];
    const pod = { kind: "pod" } as unknown as Parameters<typeof runsDirOf>[0];
    expect(runsDirOf(single, { dir: "/home/developer/app" })).toBe(
      "/home/developer/.runs",
    );
    expect(runsDirOf(pod, { dir: "/home/developer/app" })).toBe(
      "/workspace/.runs",
    );
    expect(() => checkRunGlob("download", "../x")).toThrow(
      /inside the run folder/,
    );
    expect(() => checkRunGlob("junit", "/abs")).toThrow(
      /inside the run folder/,
    );
    expect(checkRunGlob("junit", "**/TEST-*.xml")).toBe("**/TEST-*.xml");
    expect(
      newRunId(new Date("2026-12-17T23:30:00.123Z"), Buffer.from([1, 2])),
    ).toBe("20261217T233000Z-0102");
  });
});

/** A `docker` that runs `exec` here, in `<root>/workspace` and `<root>/home` for the container's own. */
function fakeDocker(root: string): string {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
  fs.writeFileSync(
    path.join(bin, "docker"),
    `#!/usr/bin/env bash
map() { case "$1" in /workspace*|/home/*) printf '%s' "${root}$1" ;; *) printf '%s' "$1" ;; esac; }
case "$1" in
  ps) echo 0123abcd ;;
  exec)
    shift; dir=""
    while [[ "$1" == -* ]]; do
      case "$1" in -i) shift ;; -u) shift 2 ;; -w) dir=$(map "$2"); shift 2 ;; *) shift ;; esac
    done
    shift
    args=(); for a in "$@"; do args+=("$(map "$a")"); done
    [ -n "$dir" ] && cd "$dir"
    exec "\${args[@]}" ;;
  *) echo "fake docker: $*" >&2; exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  return bin;
}

/** Runs a host script with the stand-in docker: bash, the real tools, output as the transport gives it. */
function runOnHost(root: string, script: string): string {
  const r = spawnSync("bash", ["-s"], {
    input: script,
    encoding: "utf8",
    env: { ...process.env, PATH: `${fakeDocker(root)}:${process.env.PATH}` },
  });
  if (r.status !== 0)
    throw new Error(`host script exited ${r.status}: ${r.stdout}${r.stderr}`);
  return r.stdout + r.stderr;
}

describe("pod run, end to end against a stand-in container", () => {
  it("runs the uncommitted tree in its own folder, under the lock, with the variables by name; the clone is untouched; the exit code, the files and the counts come back", async () => {
    const tree = workTree();
    fs.writeFileSync(
      path.join(tree, "test.sh"),
      [
        "#!/usr/bin/env bash",
        'echo "edited: $(bash src/sum.sh)"',
        'echo "token: ${API_TOKEN:-unset} ci: ${CI:-unset} other: ${OTHER:-unset}"',
        'echo "stdin: $(cat | wc -c)"',
        "mkdir -p reports",
        `printf '<testsuite><testcase classname="t" name="ok"/><testcase classname="t" name="bad"><failure/></testcase></testsuite>' > reports/junit.xml`,
        "echo built > out.bin",
        "exit 3",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const host = tmp("pod-run-hq-host-");
    const hq = tmp("pod-run-hq-");
    let script = "";
    let hostOut = "";
    const f = await containerFake({
      sshHook: (s) => {
        if (!s.includes("__HQ_RUN_TREE__")) return undefined;
        script = s;
        hostOut = runOnHost(host, s);
        return hostOut;
      },
    });
    const input = podInputFor(f, { entry: "acme/hello" });
    const t = shellTarget(input);
    expect(t.label).toBe("acme/hello");
    // The pod's clone of acme/hello, which a run never writes.
    const clone = path.join(host, t.dir);
    const runs = path.join(host, runsDirOf(input, t));
    expect(runsDirOf(input, t)).toBe("/workspace/.runs");
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(path.join(clone, "keep.txt"), "clone\n");
    const shown: string[] = [];
    const record = await podRun(
      input,
      { ...f.deps, root: hq },
      {
        dir: tree,
        command: ["bash", "test.sh"],
        env: ["API_*"],
        downloads: ["*.bin"],
        junit: ["reports/*.xml"],
        keep: false,
        allowLarge: false,
        allowDeletions: false,
        show: (l) => shown.push(l),
        processEnv: { API_TOKEN: "s3cr3t-value", CI: "true", OTHER: "x" },
        id: "20261217T120000Z-beef",
      },
    );
    expect(record.exitCode).toBe(3);
    expect(record.member).toBe("acme/hello");
    expect(record.env).toEqual(["API_TOKEN", "CI"]);
    expect(record.downloaded.sort()).toEqual(["out.bin", "reports/junit.xml"]);
    expect(record.junit).toMatchObject({
      tests: 2,
      failures: 1,
      failed: ["t.bad"],
    });
    expect(record.summary).toContain("`bash test.sh` exited 3");
    expect(
      fs.readFileSync(path.join(hq, "runs", record.id, "out.bin"), "utf8"),
    ).toBe("built\n");
    expect(
      fs.readFileSync(path.join(hq, "runs", ".gitignore"), "utf8"),
    ).toMatch(/^\*$/m);
    expect(readRuns(hq)).toEqual([record]);
    expect(renderRuns(readRuns(hq))).toBe(
      `${record.id}  acme/hello  exit 3, junit 1/2 passed  bash test.sh`,
    );
    // The command saw the uncommitted edit and the forwarded variables, nothing else, and an
    // empty stdin: the values were read before it started.
    expect(hostOut).toContain("edited: edited\n");
    expect(hostOut).toContain("token: s3cr3t-value ci: true other: unset\n");
    expect(hostOut).toContain("stdin: 0\n");
    expect(f.logs.join("\n")).toContain(
      "pod run 20261217T120000Z-beef: 6 files",
    );
    // The value never travels as an argument: only as base64 on the script's stdin.
    expect(script).not.toContain("s3cr3t-value");
    expect(script).toContain("<<'__HQ_RUN_ENV__'");
    expect(shown).toEqual([]);
    // The run folder is gone (no file ever held a value); the clone is as it was.
    expect(fs.readdirSync(runs).sort()).toEqual([".lock"]);
    expect(fs.readdirSync(clone)).toEqual(["keep.txt"]);
    expect(fs.readFileSync(path.join(clone, "keep.txt"), "utf8")).toBe(
      "clone\n",
    );
  });
});

describe("the run script", () => {
  it("is one script: the tree and the variables as base64 on its stdin, the command quoted, the folder removed unless kept", () => {
    const s = runScript({
      target: {
        container: "dev-a-1",
        user: "dev",
        dir: "/workspace/app",
        label: "acme/app",
      },
      runs: "/workspace/.runs",
      id: "20261217T120000Z-0001",
      tree: Buffer.from("tree"),
      envText: "export A='b'\n",
      command: ["sh", "-c", "echo 'hi' && exit 2"],
      downloads: [],
      junit: [],
      keep: true,
    });
    expect(s).toContain(`'sh' '-c' 'echo '\\''hi'\\'' && exit 2'`);
    expect(s).toContain("<<'__HQ_RUN_TREE__'");
    expect(s).toContain("<<'__HQ_RUN_ENV__'");
    expect(s).toContain('echo "::hq-run::kept=$DIR"');
    expect(s).not.toContain("hq-collect");
    expect(s).not.toContain("export A=");
  });
});

describe("the verb", () => {
  const io = (): Io & { lines: string[]; errs: string[] } => {
    const lines: string[] = [];
    const errs: string[] = [];
    return {
      lines,
      errs,
      out: (s) => lines.push(s),
      err: (s) => errs.push(s),
      env: { CI: "1", PATH: process.env.PATH },
    };
  };
  it("--plan lists the files and the verdict, sends nothing and needs no host", async () => {
    const dir = workTree();
    const i = io();
    expect(await cli(["pod", "run", "--plan", "--dir", dir, "--json"], i)).toBe(
      0,
    );
    const plan = JSON.parse(i.lines.join("\n"));
    expect(plan.files.map((f: { path: string }) => f.path)).toContain(
      "new.txt",
    );
    expect(plan.env).toEqual(["CI"]);
    const text = io();
    expect(await cli(["pod", "run", "--plan", "--dir", dir], text)).toBe(0);
    expect(text.lines.join("\n")).toMatch(/ok: pod run would send this tree/);
  });
  it("takes its command after -- only, and refuses a run without one", async () => {
    const i = io();
    expect(await cli(["pod", "run", "pnpm", "test"], i)).toBe(2);
    expect(i.errs.join("\n")).toMatch(/takes its command after `--`/);
    const none = io();
    expect(await cli(["pod", "run", "--host", "h", "--user", "u"], none)).toBe(
      2,
    );
    expect(none.errs.join("\n")).toMatch(/needs a command after `--`/);
  });
  it("pod runs reads the records, and refuses an id that is not one", async () => {
    const top = tmp("pod-runs-");
    fs.mkdirSync(path.join(top, ".hq"));
    const env = { FACTORY_ROOT: top, PATH: process.env.PATH };
    const empty = { ...io(), env };
    expect(await cli(["pod", "runs"], empty)).toBe(0);
    expect(empty.lines).toEqual(["no pod runs recorded here (.hq/runs)"]);
    const bad = { ...io(), env };
    expect(await cli(["pod", "runs", "--run", "../x"], bad)).toBe(1);
  });
});

/** A process is gone when it does not exist or is a zombie nobody has reaped yet. */
/** The pid file is there with its whole line: the shell makes the file before it writes to it. */
const written = (file: string) =>
  fs.existsSync(file) && fs.readFileSync(file, "utf8").endsWith("\n");

function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
  } catch {
    return false;
  }
}

async function until(what: string, ok: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The host script started in the background, its output gathered as it comes. */
function hostInBackground(root: string, script: string) {
  const child = spawn("bash", ["-s"], {
    env: { ...process.env, PATH: `${fakeDocker(root)}:${process.env.PATH}` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c: Buffer) => (out += c.toString()));
  child.stderr.on("data", (c: Buffer) => (out += c.toString()));
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code) => resolve(code)),
  );
  child.stdin.end(script);
  return { child, out: () => out, exited };
}

const lockFree = (lock: string): boolean =>
  spawnSync("flock", ["-n", lock, "true"]).status === 0;

describe("a run that is stopped, or leaves something behind", () => {
  const target = {
    container: "dev-a-hello-1",
    user: "dev",
    dir: "/workspace/hello",
    label: "acme/hello",
  };
  const tree = packTree([
    { path: "a.txt", kind: "file", mode: 0o644, data: Buffer.from("a\n") },
  ]);
  const script = (id: string, command: string[], wait = 60) =>
    runScript({
      target,
      runs: "/workspace/.runs",
      id,
      tree,
      envText: "",
      command,
      downloads: [],
      junit: [],
      keep: false,
      lockWaitSeconds: wait,
    });
  // The command notes its pid (an argument under /workspace is the stand-in's own folder), then waits.
  const waiting = (pidFile: string) => [
    "sh",
    "-c",
    'echo $$ > "$1"; exec sleep 60',
    "sh",
    pidFile,
  ];

  it("stopped mid-run (the engine's SIGTERM to the transport): the command and its group are stopped, the lock is free, the folder is gone", async () => {
    const root = tmp("pod-run-stop-");
    const h = hostInBackground(
      root,
      script("20261218T000000Z-0001", waiting("/workspace/cmd.pid")),
    );
    const pidFile = path.join(root, "workspace", "cmd.pid");
    await until("the command", () => written(pidFile));
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(true);
    const runs = path.join(root, "workspace", ".runs");
    expect(lockFree(path.join(runs, ".lock"))).toBe(false);
    h.child.kill("SIGTERM");
    expect(await h.exited).toBe(130);
    await until("the command to stop", () => !alive(pid));
    h.child.stdout.destroy();
    h.child.stderr.destroy();
    expect(lockFree(path.join(runs, ".lock"))).toBe(true);
    expect(fs.readdirSync(runs)).toEqual([".lock"]);
    expect(parseRunOutput(h.out()).stopped).toBe(true);
  });

  it("stopped while it waits for the lock: the command never starts, and nothing is left waiting", async () => {
    const root = tmp("pod-run-wait-");
    const runs = path.join(root, "workspace", ".runs");
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(runs, ".lock"), "", { mode: 0o600 });
    // Another run holds the lock.
    const holder = spawn("bash", [
      "-c",
      'exec 9<"$1"; flock 9; exec sleep 60',
      "holder",
      path.join(runs, ".lock"),
    ]);
    await until(
      "the other run's lock",
      () => !lockFree(path.join(runs, ".lock")),
    );
    const h = hostInBackground(
      root,
      script("20261218T000000Z-0002", waiting("/workspace/cmd.pid")),
    );
    await until("the wait", () => h.out().includes("waiting up to"));
    h.child.kill("SIGTERM");
    expect(await h.exited).toBe(130);
    h.child.stdout.destroy();
    h.child.stderr.destroy();
    holder.kill("SIGTERM");
    await until("the lock", () => lockFree(path.join(runs, ".lock")));
    // Given time to start, it does not: no waiter was left behind to take the lock later.
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.existsSync(path.join(root, "workspace", "cmd.pid"))).toBe(false);
    expect(lockFree(path.join(runs, ".lock"))).toBe(true);
    expect(fs.readdirSync(runs)).toEqual([".lock"]);
  });

  it("whose host script is killed outright (SIGKILL): the run's stdin closes, and the run stops and removes its folder", async () => {
    const root = tmp("pod-run-kill-");
    const h = hostInBackground(
      root,
      script("20261218T000000Z-0003", waiting("/workspace/cmd.pid")),
    );
    const pidFile = path.join(root, "workspace", "cmd.pid");
    await until("the command", () => written(pidFile));
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    h.child.kill("SIGKILL");
    await h.exited;
    h.child.stdout.destroy();
    h.child.stderr.destroy();
    await until("the command to stop", () => !alive(pid));
    const runs = path.join(root, "workspace", ".runs");
    await until("the folder to go", () =>
      fs.readdirSync(runs).every((n) => n === ".lock"),
    );
    expect(lockFree(path.join(runs, ".lock"))).toBe(true);
  });

  it("two members of one pod share one lock: a run from the second member waits for the first's, then runs", async () => {
    const root = tmp("pod-run-members-");
    const as = (container: string, id: string, command: string[]) =>
      runScript({
        target: { ...target, container },
        runs: "/workspace/.runs",
        id,
        tree,
        envText: "",
        command,
        downloads: [],
        junit: [],
        keep: false,
        lockWaitSeconds: 60,
      });
    const stamp = path.join(root, "workspace", "order");
    const first = hostInBackground(
      root,
      as("dev-a-web-1", "20261218T000000Z-0021", [
        "sh",
        "-c",
        `echo first-start >> "$1"; sleep 2; echo first-end >> "$1"`,
        "sh",
        "/workspace/order",
      ]),
    );
    await until("the first run", () => fs.existsSync(stamp));
    const second = hostInBackground(
      root,
      as("dev-a-docs-1", "20261218T000000Z-0022", [
        "sh",
        "-c",
        'echo second-start >> "$1"',
        "sh",
        "/workspace/order",
      ]),
    );
    await until("the second run to wait", () =>
      second.out().includes("waiting up to"),
    );
    expect(await first.exited).toBe(0);
    expect(await second.exited).toBe(0);
    expect(fs.readFileSync(stamp, "utf8")).toBe(
      "first-start\nfirst-end\nsecond-start\n",
    );
  });

  it("stopped through the transport's abort signal (Ctrl-C, an MCP cancel): the script is sent SIGTERM and stops the run", async () => {
    const root = tmp("pod-run-abort-");
    const path0 = process.env.PATH;
    process.env.PATH = `${fakeDocker(root)}:${path0}`;
    try {
      const ctl = new AbortController();
      const pidFile = path.join(root, "workspace", "cmd.pid");
      const ran = spawnScript(
        "bash",
        ["-s"],
        script("20261218T000000Z-0006", waiting("/workspace/cmd.pid")),
        undefined,
        ctl.signal,
      );
      await until("the command", () => written(pidFile));
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      ctl.abort();
      const r = await ran;
      expect(r.code).toBe(130);
      expect(parseRunOutput(r.output).stopped).toBe(true);
      expect(alive(pid)).toBe(false);
      expect(fs.readdirSync(path.join(root, "workspace", ".runs"))).toEqual([
        ".lock",
      ]);
    } finally {
      process.env.PATH = path0;
    }
  });

  it("a command that leaves a child running: the run ends with the command, the lock is free and the child is stopped", async () => {
    const root = tmp("pod-run-child-");
    const out = runOnHost(
      root,
      script("20261218T000000Z-0004", [
        "sh",
        "-c",
        'sleep 60 & echo $! > "$1"; echo done',
        "sh",
        "/workspace/child.pid",
      ]),
    );
    expect(parseRunOutput(out).exitCode).toBe(0);
    const pid = Number(
      fs.readFileSync(path.join(root, "workspace", "child.pid"), "utf8"),
    );
    await until("the child to stop", () => !alive(pid));
    const runs = path.join(root, "workspace", ".runs");
    expect(lockFree(path.join(runs, ".lock"))).toBe(true);
    expect(fs.readdirSync(runs)).toEqual([".lock"]);
  });
});

describe("the runs folder is the run user's, never root's", () => {
  const target = {
    container: "dev-a-hello-1",
    user: "dev",
    dir: "/workspace/hello",
    label: "acme/hello",
  };
  const script = runScript({
    target,
    runs: "/workspace/.runs",
    id: "20261218T000000Z-0005",
    tree: packTree([
      { path: "a.txt", kind: "file", mode: 0o644, data: Buffer.from("a\n") },
    ]),
    envText: "",
    command: ["sh", "-c", 'echo ran > "$1"', "sh", "/workspace/ran"],
    downloads: [],
    junit: [],
    keep: false,
  });
  const refused = (root: string) =>
    spawnSync("bash", ["-s"], {
      input: script,
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeDocker(root)}:${process.env.PATH}` },
    });

  it("no step of the script runs as root in the container", () => {
    expect(script).not.toMatch(/-u 0\b|-u root\b/);
    expect(script).not.toMatch(/chmod 1777/);
  });

  it("refuses a planted `.runs` link, and leaves what it points at alone", () => {
    const root = tmp("pod-run-link-");
    fs.mkdirSync(path.join(root, "workspace"));
    const victim = tmp("pod-run-victim-");
    fs.chmodSync(victim, 0o755);
    fs.symlinkSync(victim, path.join(root, "workspace", ".runs"));
    const r = refused(root);
    expect(r.status).toBe(4);
    expect(r.stdout).toMatch(/is a symbolic link; a run never follows one/);
    expect(fs.statSync(victim).mode & 0o7777).toBe(0o755);
    expect(fs.readdirSync(victim)).toEqual([]);
    expect(fs.existsSync(path.join(root, "workspace", "ran"))).toBe(false);
  });

  it("refuses a planted `.lock` link, and leaves its target alone", () => {
    const root = tmp("pod-run-locklink-");
    const victim = path.join(tmp("pod-run-victim-"), "shadow");
    fs.writeFileSync(victim, "secret\n", { mode: 0o600 });
    const runs = path.join(root, "workspace", ".runs");
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
    fs.symlinkSync(victim, path.join(runs, ".lock"));
    const r = refused(root);
    expect(r.status).toBe(4);
    expect(r.stdout).toMatch(/\.lock is a symbolic link/);
    expect(fs.statSync(victim).mode & 0o7777).toBe(0o600);
    expect(fs.readFileSync(victim, "utf8")).toBe("secret\n");
  });
});

describe("--install: the member's updateContentCommand, in the run folder, before the command", () => {
  const target = {
    container: "dev-a-hello-1",
    user: "dev",
    dir: "/workspace/hello",
    label: "acme/hello",
  };
  const tree = packTree([
    {
      path: "package.json",
      kind: "file",
      mode: 0o644,
      data: Buffer.from("{}\n"),
    },
  ]);
  const base = {
    target,
    runs: "/workspace/.runs",
    tree,
    envText: "",
    downloads: [],
    junit: [],
    keep: false,
  };

  it("reads the member's sync hooks, string or named, and refuses a member that has none", () => {
    expect(
      installCommands(
        {
          hooks: {
            postClone: [],
            provision: [],
            sync: [
              "pnpm install --frozen-lockfile",
              { run: "pnpm build", name: "build", fatal: false },
            ],
            env: [],
          },
        },
        "acme/hello",
      ),
    ).toEqual([
      { run: "pnpm install --frozen-lockfile", fatal: true },
      { run: "pnpm build", fatal: false },
    ]);
    expect(() =>
      installCommands(
        { hooks: { postClone: [], provision: [], sync: [], env: [] } },
        "acme/hello",
      ),
    ).toThrow(/acme\/hello declares no `updateContentCommand`/);
  });

  it("the install runs in the run folder first (so the command finds what it installed), the member's env file is sourced, and the record shows it", () => {
    const root = tmp("pod-run-install-");
    fs.mkdirSync(path.join(root, "workspace", "hello"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "workspace", "hello", ".env"),
      "FROM_ENV=envfile\n",
    );
    const out = runOnHost(
      root,
      runScript({
        ...base,
        id: "20261218T000000Z-0010",
        envFile: "/workspace/hello/.env",
        install: [
          { run: 'echo "installing in $(basename "$PWD")"', fatal: true },
          {
            run: "mkdir -p node_modules/.bin && echo ok > node_modules/dep",
            fatal: true,
          },
        ],
        command: [
          "sh",
          "-c",
          'echo "dep: $(cat node_modules/dep) env: $FROM_ENV"; exit 7',
        ],
      }),
    );
    expect(out).toContain("installing in 20261218T000000Z-0010");
    expect(out).toContain("dep: ok env: envfile");
    const r = parseRunOutput(out);
    expect(r.exitCode).toBe(7);
    expect(r.installFailed).toBeUndefined();
  });

  it("a failing install ends the run with its exit code and the command never runs; a non-fatal one is reported and the run goes on", () => {
    const root = tmp("pod-run-install-fail-");
    const failed = parseRunOutput(
      runOnHost(
        root,
        runScript({
          ...base,
          id: "20261218T000000Z-0011",
          install: [{ run: "exit 9", fatal: true }],
          command: ["sh", "-c", 'echo ran > "$1"', "sh", "/workspace/ran"],
        }),
      ),
    );
    expect(failed.installFailed).toBe(9);
    expect(failed.exitCode).toBe(9);
    expect(fs.existsSync(path.join(root, "workspace", "ran"))).toBe(false);
    const soft = runOnHost(
      root,
      runScript({
        ...base,
        id: "20261218T000000Z-0012",
        install: [{ run: "exit 3", fatal: false }],
        command: ["echo", "still ran"],
      }),
    );
    expect(soft).toContain("install: exit 3 (not fatal)");
    expect(soft).toContain("still ran");
    expect(parseRunOutput(soft).exitCode).toBe(0);
  });

  it("a command that prints the install-failed marker cannot pass for an install failure", () => {
    const root = tmp("pod-run-install-forge-");
    const out = runOnHost(
      root,
      runScript({
        ...base,
        id: "20261218T000000Z-0013",
        install: [{ run: "true", fatal: true }],
        command: ["sh", "-c", "echo '::hq-run::install-failed=1'"],
      }),
    );
    expect(parseRunOutput(out).installFailed).toBeUndefined();
    expect(parseRunOutput(out).exitCode).toBe(0);
  });
});
