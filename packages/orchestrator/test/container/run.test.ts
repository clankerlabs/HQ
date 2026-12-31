import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";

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
} from "../../src/container/run.ts";
import { shellTarget } from "../../src/container/shell.ts";
import {
  ArchiveRefused,
  packTree,
  unpackFiles,
} from "../../src/container/tar.ts";
import { run as cli, type Io } from "../../src/cli.ts";
import { spawnScript } from "../../src/transport/ssh.ts";
import { containerFake, podInputFor } from "./helpers.ts";
import {
  git,
  tempDir,
  waitFor,
  assertParts,
} from "@clankerlabs/common/testing";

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
after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

/** A repository with a commit, then work on top of it that is not committed. */
function workTree(): string {
  const dir = tempDir("pod-run-tree-");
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
    assert.equal(plan.root, fs.realpathSync(dir));
    assert.deepEqual(
      plan.files.map((f) => [f.path, f.kind]),
      [
        [".gitignore", "file"],
        ["keep.txt", "file"],
        ["link.txt", "symlink"],
        ["new.txt", "file"],
        ["src/sum.sh", "file"],
      ],
    );
    assert.deepEqual(plan.deleted, ["gone.txt"]);
    assert.deepEqual(plan.refusals, []);
    const entries = treeEntries(plan);
    const sum = entries.find((e) => e.path === "src/sum.sh")!;
    assert.equal(sum.data!.toString(), "echo edited\n");
    assert.equal(sum.mode, 0o755);
    assert.equal(
      entries.find((e) => e.path === "link.txt")!.target,
      "keep.txt",
    );
  });

  it("is refused over the size limits and when many tracked files are gone, unless allowed", () => {
    const dir = workTree();
    const big = planTree(dir, { limits: { maxBytes: 10, maxFiles: 2 } });
    assert.match(big.refusals.join("\n"), /over the limit of 0\.0 MiB/);
    assert.match(big.refusals.join("\n"), /5 files, over the limit of 2/);
    assert.deepEqual(
      planTree(dir, { limits: { maxBytes: 10, maxFiles: 2 }, allowLarge: true })
        .refusals,
      [],
    );

    const many = tempDir("pod-run-many-");
    git(many, "init", "-q", "-b", "main");
    for (let i = 0; i < 40; i++)
      fs.writeFileSync(path.join(many, `f${i}.txt`), `${i}\n`);
    git(many, "add", ".");
    git(many, "commit", "-q", "-m", "forty");
    for (let i = 0; i < 25; i++) fs.rmSync(path.join(many, `f${i}.txt`));
    const gone = planTree(many);
    assert.equal(gone.refusals.length, 1);
    assert.match(
      gone.refusals[0]!,
      /^25 of 40 tracked files are deleted here \(f0\.txt, f1\.txt, f10\.txt, f11\.txt, f12\.txt, …\).*--allow-deletions/,
    );
    assert.deepEqual(planTree(many, { allowDeletions: true }).refusals, []);
    // A few deletions are an ordinary change.
    for (let i = 0; i < 25; i++)
      fs.writeFileSync(path.join(many, `f${i}.txt`), "back\n");
    fs.rmSync(path.join(many, "f30.txt"));
    assert.deepEqual(planTree(many).refusals, []);
  });

  it("is refused outside a git work tree", () => {
    assert.throws(() => planTree(tempDir("pod-run-nogit-")), {
      message: /is not in a git work tree/,
    });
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
    assert.deepEqual(forwardedEnv(env, []).names, ["CI", "NODE_OPTIONS"]);
    const r = forwardedEnv(env, ["API_*", "MISSING"]);
    assert.deepEqual(r.names, ["API_TOKEN", "API_URL", "CI", "NODE_OPTIONS"]);
    assert.ok(r.text.includes(`export API_TOKEN='it'\\''s a value'\n`), r.text);
  });
  it("never take a name the container or the engine sets, nor a word that is not a name", () => {
    assert.throws(() => forwardedEnv(env, ["HOME"]), {
      message: /sets itself/,
    });
    assert.throws(() => forwardedEnv(env, ["HQ_*"]), {
      message: /sets itself/,
    });
    assert.throws(() => forwardedEnv(env, ["A-B"]), {
      message: /not a variable name/,
    });
    assert.throws(() => forwardedEnv(env, ["*"]), {
      message: /not a variable name/,
    });
    // A prefix that would match a reserved name still never forwards it.
    assert.ok(!forwardedEnv(env, ["H*"]).names.includes("HOME"));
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
    const out = tempDir("pod-run-untar-");
    fs.writeFileSync(path.join(out, "t.tgz"), gz);
    fs.mkdirSync(path.join(out, "x"));
    execFileSync("tar", ["-xzf", "t.tgz", "-C", "x"], { cwd: out });
    assert.equal(fs.readFileSync(path.join(out, "x", long), "utf8"), "L\n");
    assert.ok(fs.statSync(path.join(out, "x", long)).mode & 0o111);
    assert.equal(fs.readFileSync(path.join(out, "x", "é.txt"), "utf8"), "U\n");
    assert.equal(fs.readlinkSync(path.join(out, "x", "ln")), "a.txt");

    // Back from a pod: GNU tar's own archive of regular files is unpacked; a link is refused.
    const back = tempDir("pod-run-back-");
    fs.mkdirSync(path.join(back, "src", "reports"), { recursive: true });
    fs.writeFileSync(path.join(back, "src", "reports", "junit.xml"), "<x/>");
    fs.writeFileSync(path.join(back, "src", long.replace(/\//g, "_")), "L");
    const made = execFileSync(
      "tar",
      ["-czf", "-", "reports/junit.xml", long.replace(/\//g, "_")],
      { cwd: path.join(back, "src") },
    );
    const dest = path.join(back, "dest");
    assert.deepEqual(
      unpackFiles(made, dest, 1024).sort(),
      [long.replace(/\//g, "_"), "reports/junit.xml"].sort(),
    );
    assert.equal(
      fs.readFileSync(path.join(dest, "reports", "junit.xml"), "utf8"),
      "<x/>",
    );
    assert.throws(
      () =>
        unpackFiles(
          packTree([
            { path: "ln", kind: "symlink", mode: 0o777, target: "/etc" },
          ]),
          dest,
          1024,
        ),
      ArchiveRefused,
    );
    for (const bad of ["../up.txt", "/etc/passwd", "a/../../b"])
      assert.throws(
        () =>
          unpackFiles(
            packTree([
              { path: bad, kind: "file", mode: 0o644, data: Buffer.from("x") },
            ]),
            dest,
            1024,
          ),
        { message: /outside its folder/ },
      );
    assert.throws(
      () =>
        unpackFiles(
          packTree([
            {
              path: "big",
              kind: "file",
              mode: 0o644,
              data: Buffer.alloc(2048),
            },
          ]),
          dest,
          1024,
        ),
      { message: /more than 1024 bytes/ },
    );
    assert.equal(fs.existsSync(path.join(dest, "big")), false);
    assert.doesNotThrow(() => unpackFiles(gzipSync(Buffer.alloc(0)), dest, 1));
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
    assert.deepEqual(
      junitTotals([
        { file: "a.xml", xml: a },
        { file: "b.xml", xml: b },
      ]),
      {
        files: ["a.xml", "b.xml"],
        tests: 4,
        failures: 1,
        errors: 1,
        skipped: 1,
        time: 0.75,
        failed: ["sum.carries & borrows", "boom"],
      },
    );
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
    assert.equal(r.exitCode, 4);
    // A marker the command printed before the real exit line counts for nothing.
    assert.equal(r.removeFailed, false);
    assert.equal(
      parseRunOutput(`${out}\n::hq-run::remove-failed`).removeFailed,
      true,
    );
    assert.equal(r.started, true);
    assert.equal(r.payload?.toString(), "real");
    assert.deepEqual(r.junit, ["reports/junit.xml"]);
    assert.equal(parseRunOutput("::hq-run::lock-timeout\n").lockTimeout, true);
    const shown: string[] = [];
    const show = displayFilter((l) => shown.push(l));
    for (const l of out.split("\n").slice(0, 2)) show(l);
    show("test output");
    for (const l of out.split("\n").slice(7)) show(l);
    show("::hq-run::kept=/w/.runs/x");
    assert.deepEqual(shown, ["pod run x: 10 bytes", "test output"]);
  });

  it("names its runs folder (the pod's shared one, or beside the clone), and refuses a glob out of the run folder", () => {
    const single = { manifest: {} } as unknown as Parameters<
      typeof runsDirOf
    >[0];
    const pod = { kind: "pod" } as unknown as Parameters<typeof runsDirOf>[0];
    assert.equal(
      runsDirOf(single, { dir: "/home/developer/app" }),
      "/home/developer/.runs",
    );
    assert.equal(
      runsDirOf(pod, { dir: "/home/developer/app" }),
      "/workspace/.runs",
    );
    assert.throws(() => checkRunGlob("download", "../x"), {
      message: /inside the run folder/,
    });
    assert.throws(() => checkRunGlob("junit", "/abs"), {
      message: /inside the run folder/,
    });
    assert.equal(checkRunGlob("junit", "**/TEST-*.xml"), "**/TEST-*.xml");
    assert.equal(
      newRunId(new Date("2026-12-17T23:30:00.123Z"), Buffer.from([1, 2])),
      "20261217T233000Z-0102",
    );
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
    const host = tempDir("pod-run-hq-host-");
    const hq = tempDir("pod-run-hq-");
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
    assert.equal(t.label, "acme/hello");
    // The pod's clone of acme/hello, which a run never writes.
    const clone = path.join(host, t.dir);
    const runs = path.join(host, runsDirOf(input, t));
    assert.equal(runsDirOf(input, t), "/workspace/.runs");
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
    assert.equal(record.exitCode, 3);
    assert.equal(record.member, "acme/hello");
    assert.deepEqual(record.env, ["API_TOKEN", "CI"]);
    assert.deepEqual(record.downloaded.sort(), [
      "out.bin",
      "reports/junit.xml",
    ]);
    assertParts(record.junit, {
      tests: 2,
      failures: 1,
      failed: ["t.bad"],
    });
    assert.equal(record.junit!.failed.length, 1);
    assert.ok(
      record.summary.includes("`bash test.sh` exited 3"),
      record.summary,
    );
    assert.equal(
      fs.readFileSync(path.join(hq, "runs", record.id, "out.bin"), "utf8"),
      "built\n",
    );
    assert.match(
      fs.readFileSync(path.join(hq, "runs", ".gitignore"), "utf8"),
      /^\*$/m,
    );
    assert.deepEqual(readRuns(hq), [record]);
    assert.equal(
      renderRuns(readRuns(hq)),
      `${record.id}  acme/hello  exit 3, junit 1/2 passed  bash test.sh`,
    );
    // The command saw the uncommitted edit and the forwarded variables, nothing else, and an
    // empty stdin: the values were read before it started.
    assert.ok(hostOut.includes("edited: edited\n"), hostOut);
    assert.ok(
      hostOut.includes("token: s3cr3t-value ci: true other: unset\n"),
      hostOut,
    );
    assert.ok(hostOut.includes("stdin: 0\n"), hostOut);
    assert.ok(
      f.logs.join("\n").includes("pod run 20261217T120000Z-beef: 6 files"),
    );
    // The value never travels as an argument: only as base64 on the script's stdin.
    assert.ok(!script.includes("s3cr3t-value"), script);
    assert.ok(script.includes("<<'__HQ_RUN_ENV__'"), script);
    assert.deepEqual(shown, []);
    // The run folder is gone (no file ever held a value); the clone is as it was.
    assert.deepEqual(fs.readdirSync(runs).sort(), [".lock"]);
    assert.deepEqual(fs.readdirSync(clone), ["keep.txt"]);
    assert.equal(
      fs.readFileSync(path.join(clone, "keep.txt"), "utf8"),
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
    assert.ok(s.includes(`'sh' '-c' 'echo '\\''hi'\\'' && exit 2'`), s);
    assert.ok(s.includes("<<'__HQ_RUN_TREE__'"), s);
    assert.ok(s.includes("<<'__HQ_RUN_ENV__'"), s);
    assert.ok(s.includes('echo "::hq-run::kept=$DIR"'), s);
    assert.ok(!s.includes("hq-collect"), s);
    assert.ok(!s.includes("export A="), s);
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
    assert.equal(
      await cli(["pod", "run", "--plan", "--dir", dir, "--json"], i),
      0,
    );
    const plan = JSON.parse(i.lines.join("\n"));
    assert.ok(
      plan.files.map((f: { path: string }) => f.path).includes("new.txt"),
    );
    assert.deepEqual(plan.env, ["CI"]);
    const text = io();
    assert.equal(await cli(["pod", "run", "--plan", "--dir", dir], text), 0);
    assert.match(text.lines.join("\n"), /ok: pod run would send this tree/);
  });
  it("takes its command after -- only, and refuses a run without one", async () => {
    const i = io();
    assert.equal(await cli(["pod", "run", "pnpm", "test"], i), 2);
    assert.match(i.errs.join("\n"), /takes its command after `--`/);
    const none = io();
    assert.equal(
      await cli(["pod", "run", "--host", "h", "--user", "u"], none),
      2,
    );
    assert.match(none.errs.join("\n"), /needs a command after `--`/);
  });
  it("pod runs reads the records, and refuses an id that is not one", async () => {
    const top = tempDir("pod-runs-");
    fs.mkdirSync(path.join(top, ".hq"));
    const env = { FACTORY_ROOT: top, PATH: process.env.PATH };
    const empty = { ...io(), env };
    assert.equal(await cli(["pod", "runs"], empty), 0);
    assert.deepEqual(empty.lines, ["no pod runs recorded here (.hq/runs)"]);
    const bad = { ...io(), env };
    assert.equal(await cli(["pod", "runs", "--run", "../x"], bad), 1);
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
    const root = tempDir("pod-run-stop-");
    const h = hostInBackground(
      root,
      script("20261218T000000Z-0001", waiting("/workspace/cmd.pid")),
    );
    const pidFile = path.join(root, "workspace", "cmd.pid");
    await waitFor(() => written(pidFile), { what: "the command" });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(alive(pid), true);
    const runs = path.join(root, "workspace", ".runs");
    assert.equal(lockFree(path.join(runs, ".lock")), false);
    h.child.kill("SIGTERM");
    assert.equal(await h.exited, 130);
    await waitFor(() => !alive(pid), { what: "the command to stop" });
    h.child.stdout.destroy();
    h.child.stderr.destroy();
    assert.equal(lockFree(path.join(runs, ".lock")), true);
    assert.deepEqual(fs.readdirSync(runs), [".lock"]);
    assert.equal(parseRunOutput(h.out()).stopped, true);
  });

  it("stopped while it waits for the lock: the command never starts, and nothing is left waiting", async () => {
    const root = tempDir("pod-run-wait-");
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
    await waitFor(() => !lockFree(path.join(runs, ".lock")), {
      what: "the other run's lock",
    });
    const h = hostInBackground(
      root,
      script("20261218T000000Z-0002", waiting("/workspace/cmd.pid")),
    );
    await waitFor(() => h.out().includes("waiting up to"), {
      what: "the wait",
    });
    h.child.kill("SIGTERM");
    assert.equal(await h.exited, 130);
    h.child.stdout.destroy();
    h.child.stderr.destroy();
    holder.kill("SIGTERM");
    await waitFor(() => lockFree(path.join(runs, ".lock")), {
      what: "the lock",
    });
    // Given time to start, it does not: no waiter was left behind to take the lock later.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fs.existsSync(path.join(root, "workspace", "cmd.pid")), false);
    assert.equal(lockFree(path.join(runs, ".lock")), true);
    assert.deepEqual(fs.readdirSync(runs), [".lock"]);
  });

  it("whose host script is killed outright (SIGKILL): the run's stdin closes, and the run stops and removes its folder", async () => {
    const root = tempDir("pod-run-kill-");
    const h = hostInBackground(
      root,
      script("20261218T000000Z-0003", waiting("/workspace/cmd.pid")),
    );
    const pidFile = path.join(root, "workspace", "cmd.pid");
    await waitFor(() => written(pidFile), { what: "the command" });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    h.child.kill("SIGKILL");
    await h.exited;
    h.child.stdout.destroy();
    h.child.stderr.destroy();
    await waitFor(() => !alive(pid), { what: "the command to stop" });
    const runs = path.join(root, "workspace", ".runs");
    await waitFor(() => fs.readdirSync(runs).every((n) => n === ".lock"), {
      what: "the folder to go",
    });
    assert.equal(lockFree(path.join(runs, ".lock")), true);
  });

  it("two members of one pod share one lock: a run from the second member waits for the first's, then runs", async () => {
    const root = tempDir("pod-run-members-");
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
    await waitFor(() => fs.existsSync(stamp), { what: "the first run" });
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
    await waitFor(() => second.out().includes("waiting up to"), {
      what: "the second run to wait",
    });
    assert.equal(await first.exited, 0);
    assert.equal(await second.exited, 0);
    assert.equal(
      fs.readFileSync(stamp, "utf8"),
      "first-start\nfirst-end\nsecond-start\n",
    );
  });

  it("stopped through the transport's abort signal (Ctrl-C, an MCP cancel): the script is sent SIGTERM and stops the run", async () => {
    const root = tempDir("pod-run-abort-");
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
      await waitFor(() => written(pidFile), { what: "the command" });
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      ctl.abort();
      const r = await ran;
      assert.equal(r.code, 130);
      assert.equal(parseRunOutput(r.output).stopped, true);
      assert.equal(alive(pid), false);
      assert.deepEqual(fs.readdirSync(path.join(root, "workspace", ".runs")), [
        ".lock",
      ]);
    } finally {
      process.env.PATH = path0;
    }
  });

  it("a command that leaves a child running: the run ends with the command, the lock is free and the child is stopped", async () => {
    const root = tempDir("pod-run-child-");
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
    assert.equal(parseRunOutput(out).exitCode, 0);
    const pid = Number(
      fs.readFileSync(path.join(root, "workspace", "child.pid"), "utf8"),
    );
    await waitFor(() => !alive(pid), { what: "the child to stop" });
    const runs = path.join(root, "workspace", ".runs");
    assert.equal(lockFree(path.join(runs, ".lock")), true);
    assert.deepEqual(fs.readdirSync(runs), [".lock"]);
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
    assert.doesNotMatch(script, /-u 0\b|-u root\b/);
    assert.doesNotMatch(script, /chmod 1777/);
  });

  it("refuses a planted `.runs` link, and leaves what it points at alone", () => {
    const root = tempDir("pod-run-link-");
    fs.mkdirSync(path.join(root, "workspace"));
    const victim = tempDir("pod-run-victim-");
    fs.chmodSync(victim, 0o755);
    fs.symlinkSync(victim, path.join(root, "workspace", ".runs"));
    const r = refused(root);
    assert.equal(r.status, 4);
    assert.match(r.stdout, /is a symbolic link; a run never follows one/);
    assert.equal(fs.statSync(victim).mode & 0o7777, 0o755);
    assert.deepEqual(fs.readdirSync(victim), []);
    assert.equal(fs.existsSync(path.join(root, "workspace", "ran")), false);
  });

  it("refuses a planted `.lock` link, and leaves its target alone", () => {
    const root = tempDir("pod-run-locklink-");
    const victim = path.join(tempDir("pod-run-victim-"), "shadow");
    fs.writeFileSync(victim, "secret\n", { mode: 0o600 });
    const runs = path.join(root, "workspace", ".runs");
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
    fs.symlinkSync(victim, path.join(runs, ".lock"));
    const r = refused(root);
    assert.equal(r.status, 4);
    assert.match(r.stdout, /\.lock is a symbolic link/);
    assert.equal(fs.statSync(victim).mode & 0o7777, 0o600);
    assert.equal(fs.readFileSync(victim, "utf8"), "secret\n");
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
    assert.deepEqual(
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
      [
        { run: "pnpm install --frozen-lockfile", fatal: true },
        { run: "pnpm build", fatal: false },
      ],
    );
    assert.throws(
      () =>
        installCommands(
          { hooks: { postClone: [], provision: [], sync: [], env: [] } },
          "acme/hello",
        ),
      { message: /acme\/hello declares no `updateContentCommand`/ },
    );
  });

  it("the install runs in the run folder first (so the command finds what it installed), the member's env file is sourced, and the record shows it", () => {
    const root = tempDir("pod-run-install-");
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
    assert.ok(out.includes("installing in 20261218T000000Z-0010"), out);
    assert.ok(out.includes("dep: ok env: envfile"), out);
    const r = parseRunOutput(out);
    assert.equal(r.exitCode, 7);
    assert.equal(r.installFailed, undefined);
  });

  it("a failing install ends the run with its exit code and the command never runs; a non-fatal one is reported and the run goes on", () => {
    const root = tempDir("pod-run-install-fail-");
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
    assert.equal(failed.installFailed, 9);
    assert.equal(failed.exitCode, 9);
    assert.equal(fs.existsSync(path.join(root, "workspace", "ran")), false);
    const soft = runOnHost(
      root,
      runScript({
        ...base,
        id: "20261218T000000Z-0012",
        install: [{ run: "exit 3", fatal: false }],
        command: ["echo", "still ran"],
      }),
    );
    assert.ok(soft.includes("install: exit 3 (not fatal)"), soft);
    assert.ok(soft.includes("still ran"), soft);
    assert.equal(parseRunOutput(soft).exitCode, 0);
  });

  it("a command that prints the install-failed marker cannot pass for an install failure", () => {
    const root = tempDir("pod-run-install-forge-");
    const out = runOnHost(
      root,
      runScript({
        ...base,
        id: "20261218T000000Z-0013",
        install: [{ run: "true", fatal: true }],
        command: ["sh", "-c", "echo '::hq-run::install-failed=1'"],
      }),
    );
    assert.equal(parseRunOutput(out).installFailed, undefined);
    assert.equal(parseRunOutput(out).exitCode, 0);
  });
});
