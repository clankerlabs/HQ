#!/usr/bin/env node
// check-chat-status -- what a client attached to a pod's tmux sees of the chat agents' status
// records (OSC 7501), with a REAL tmux server and the pod's own scripts: factory-start makes the
// windows, factory-status-resend is the hooks' helper. Two chat windows (`chat`,
// `chat-codex`), one window that is not a chat window (`web`), and one client attached through a
// pseudo-terminal that this script reads. A stand-in for the chat runner writes the records the
// way the runner does: wrapped in tmux's DCS passthrough, a record again on SIGUSR2, a clear when
// it is stopped; a stand-in `factory-gateway` answers `agent clear` the way the real one does.
//
// It pins exactly which reports reach the client:
//   - the window the client shows: its reports arrive;
//   - a window the client does not show: its reports are not passed on, and when that window
//     comes up (a window switch, a session switch or an attach) its runner sends its current
//     record again, so the reader sees the state as it is then;
//   - a window that is not a chat window cannot write to the client at all: a plain clipboard
//     write (OSC 52), the same wrapped in passthrough, and a wrapped status record are all dropped;
//   - after the runner dies, the restart loop's clear arrives.
//
// Used by packages/orchestrator/test/chat-status-tmux.test.ts (the pod's scripts from this
// repository) and by the base-image job of .github/workflows/ci.yml (the scripts and the tmux of
// the built image: FACTORY_BIN_DIR is unset there and the scripts are on PATH). Prints one JSON
// object, `{ tmux, checks: [{ name, ok, detail? }] }`, and exits 1 when a check fails, 2 when the
// rig cannot run (no tmux, no script, tmux older than 3.3).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const binDir = process.env.FACTORY_BIN_DIR || "";
const onPath = (cmd: string) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
const script = (name: string) =>
  binDir ? path.join(binDir, name) : onPath(name);

const version = spawnSync("tmux", ["-V"], { encoding: "utf8" });
const have = (cmd: string) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const tmuxVersion = /tmux (?:next-)?(\d+)\.(\d+)/.exec(version.stdout ?? "");
if (
  version.status !== 0 ||
  !tmuxVersion ||
  !have("script") ||
  !have("jq") ||
  !have("flock")
) {
  console.log(JSON.stringify({ skipped: "needs tmux, script, jq and flock" }));
  process.exit(2);
}
if (
  Number(tmuxVersion[1]) < 3 ||
  (Number(tmuxVersion[1]) === 3 && Number(tmuxVersion[2]) < 3)
) {
  console.log(
    JSON.stringify({
      skipped: `tmux ${version.stdout.trim()} is older than 3.3 (allow-passthrough)`,
    }),
  );
  process.exit(2);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cst-"));
const home = path.join(root, "h");
const repo = path.join(root, "r");
const stub = path.join(root, "bin");
const tmpdir = path.join(root, "t");
for (const d of [home, repo, stub, tmpdir]) fs.mkdirSync(d);

// The stand-in runner. It writes what the real one writes: a record wrapped for tmux when TMUX is
// set, a record again on SIGUSR2, a change on SIGUSR1, a clear when it is stopped.
fs.writeFileSync(
  path.join(stub, "runner.mjs"),
  `import * as fs from "node:fs";
const [, , verb, sub, ...rest] = process.argv;
const wrap = (s) => (process.env.TMUX ? "\\x1bPtmux;" + s.replaceAll("\\x1b", "\\x1b\\x1b") + "\\x1b\\\\" : s);
const rec = (state, id) => wrap("\\x1b]7501;state=" + state + ";id=" + id + ";app=check\\x07");
if (verb === "agent" && sub === "clear") {
  process.stdout.write(rec("clear", rest[rest.indexOf("--name") + 1]));
  process.exit(0);
}
const label = process.env.FACTORY_GATEWAY_LABEL || "pod";
let state = "working";
const send = () => process.stdout.write(rec(state, label + ".t1"));
fs.appendFileSync(${JSON.stringify(path.join(root, "started.log"))}, label + " " + process.pid + " " + (process.env.DISABLE_MCP_CONFIG_FILTERING || "") + "\\n");
send();
process.on("SIGUSR2", send);
process.on("SIGUSR1", () => { state = "blocked"; send(); });
process.on("SIGTERM", () => { process.stdout.write(rec("clear", label)); process.exit(0); });
setInterval(() => {}, 1000);
`,
);
// `agent run` is the runner; the cmdline of the process is `node runner.mjs agent run ...`.
fs.writeFileSync(
  path.join(stub, "factory-gateway"),
  `#!/bin/sh\nexec node '${path.join(stub, "runner.mjs")}' "$@"\n`,
  { mode: 0o755 },
);
// A runner that has no handler for SIGUSR2: the hooks must not send it one.
fs.writeFileSync(
  path.join(stub, "old-runner.mjs"),
  `setInterval(() => {}, 1000);\n`,
);

// tmux starts a pane's shell as a LOGIN shell, and a Debian image's /etc/profile resets PATH, so the
// stand-in is put first again where a login shell reads it last (the HOME of this rig is empty).
fs.writeFileSync(
  path.join(home, ".profile"),
  `export PATH=${JSON.stringify(stub)}:"$PATH"\n`,
);

fs.writeFileSync(path.join(repo, ".env"), "");
fs.writeFileSync(
  path.join(repo, "Procfile"),
  "web: sleep 3600\nwatchdog: sleep 3600\n",
);
const manifest = path.join(root, "manifest.json");
fs.writeFileSync(
  manifest,
  JSON.stringify({
    repo: { path: repo, name: "hello" },
    env: { file: ".env" },
    services: { procfile: "Procfile", tmuxSession: "hello" },
    sync: { autoSyncSeconds: 0 },
    coordination: { space: "hello", actorLabel: "octo" }, // space-fixture
    agents: {
      chat: { enabled: true, harnesses: ["claude", "codex"], listen: "owner" },
    },
  }),
);

const env = {
  PATH: `${stub}:${binDir ? `${binDir}:` : ""}${process.env.PATH}`,
  HOME: home,
  SHELL: "/bin/bash",
  TERM: "xterm-256color",
  TMUX_TMPDIR: tmpdir,
  FACTORY_MANIFEST: manifest,
  FACTORY_STATE_DIR: path.join(root, "none"),
  FACTORY_POD_FILE: path.join(root, "none.json"),
  FACTORY_WORKSPACES_DIR: path.join(root, "ws"),
  FACTORY_WINDOW_LOCK_DIR: path.join(root, "locks"),
};
const tmux = (...args: string[]) =>
  spawnSync("tmux", args, { env, encoding: "utf8" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: string) =>
  checks.push({
    name,
    ok,
    ...(ok || detail === undefined ? {} : { detail }),
  });

let client: ChildProcess | undefined;
let seen = "";
// eslint-disable-next-line no-control-regex
const REPORT = /\x1b\](7501|52);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const reports = () =>
  [...seen.matchAll(REPORT)].map((m) => ({ osc: m[1]!, body: m[2]! }));
const status = (): Record<string, string>[] =>
  reports()
    .filter((r) => r.osc === "7501")
    .map((r) =>
      Object.fromEntries(
        r.body
          .split(";")
          .map((kv) => kv.split("="))
          .filter((p) => p.length === 2),
      ),
    );
const waitFor = async (fn: () => boolean, ms = 15000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return true;
    await sleep(100);
  }
  return false;
};
const mark = () => status().length;
const since = (n: number) => status().slice(n);
const pidOf = (win: string) =>
  Number(
    tmux(
      "display-message",
      "-p",
      "-t",
      `hello:${win}`,
      "#{pane_pid}",
    ).stdout.trim(),
  );
const runnerOf = (label: string) => {
  const line = fs
    .readFileSync(path.join(root, "started.log"), "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.startsWith(`${label} `))
    .pop();
  return Number(line?.split(" ")[1]);
};

try {
  const started = spawnSync("bash", [script("factory-start")], {
    env,
    encoding: "utf8",
  });
  check("factory-start made the windows", started.status === 0, started.stderr);
  const names = tmux("list-windows", "-t", "hello", "-F", "#W")
    .stdout.split("\n")
    .filter(Boolean);
  check(
    "the pod has a window for each chat agent and one that is not",
    ["chat", "chat-codex", "web"].every((w) => names.includes(w)),
    names.join(","),
  );
  const bothStarted = await waitFor(
    () =>
      fs.existsSync(path.join(root, "started.log")) &&
      fs.readFileSync(path.join(root, "started.log"), "utf8").trim().split("\n")
        .length >= 2,
  );
  // A runner that never started says why on its window's screen: show each chat window's last lines
  // and the PATH the server holds, so a failure in a real image can be read from the job's log.
  check(
    "the runner of each chat window started",
    bothStarted,
    ["chat", "chat-codex"]
      .map(
        (w) =>
          `${w}: ${tmux("capture-pane", "-p", "-t", `hello:${w}`)
            .stdout.trim()
            .split("\n")
            .slice(-12)
            .join(" | ")}`,
      )
      .concat(
        `server PATH: ${tmux("show-environment", "-g", "PATH").stdout.trim()}`,
        `stand-in: ${fs.existsSync(path.join(stub, "factory-gateway"))}`,
      )
      .join("\n"),
  );

  // Passthrough: the chat windows only, never the session or the server.
  const opt = (win: string) =>
    tmux(
      "show-options",
      "-w",
      "-v",
      "-t",
      `hello:${win}`,
      "allow-passthrough",
    ).stdout.trim();
  check(
    "passthrough is on for each chat window",
    opt("chat") === "on" && opt("chat-codex") === "on",
    `${opt("chat")} ${opt("chat-codex")}`,
  );
  check(
    "passthrough is not set for a window that is not a chat window",
    opt("web") === "",
    opt("web"),
  );
  const global = tmux(
    "show-options",
    "-g",
    "-w",
    "-v",
    "allow-passthrough",
  ).stdout.trim();
  check(
    "passthrough is off for everything else (the server's default)",
    global === "off",
    global,
  );
  const startedLog = fs.existsSync(path.join(root, "started.log"))
    ? fs.readFileSync(path.join(root, "started.log"), "utf8")
    : "";
  check(
    "the runner of each window runs under its own label and with the Codex adapter's setting that keeps the runner's server",
    /^octo \d+ true$/m.test(startedLog) &&
      /^octo-codex \d+ true$/m.test(startedLog),
    startedLog,
  );

  // A client shows chat.
  tmux("select-window", "-t", "hello:chat");
  client = spawn(
    "script",
    ["-qefc", "stty cols 120 rows 40; exec tmux attach -t hello", "/dev/null"],
    { env, stdio: ["pipe", "pipe", "ignore"] },
  );
  client.stdout?.on("data", (d: Buffer) => (seen += d.toString("latin1")));
  const gotClaude = await waitFor(() =>
    status().some((s) => s.id === "octo.t1" && s.state === "working"),
  );
  check(
    "a client that attaches gets the record of the window it shows (the hook asks that runner to send it again)",
    gotClaude,
  );
  check(
    "a window the client does not show sends it nothing",
    !status().some((s) => String(s.id).startsWith("octo-codex")),
    JSON.stringify(status()),
  );

  // A change in the shown window arrives at once.
  let n = mark();
  process.kill(runnerOf("octo"), "SIGUSR1");
  check(
    "a change in the window the client shows arrives",
    await waitFor(() =>
      since(n).some((s) => s.id === "octo.t1" && s.state === "blocked"),
    ),
  );

  // A change in a window the client does not show is not passed on; the record comes when it comes up.
  tmux("select-window", "-t", "hello:chat-codex");
  check(
    "switching to a chat window brings its current record",
    await waitFor(() =>
      status().some((s) => s.id === "octo-codex.t1" && s.state === "working"),
    ),
  );
  n = mark();
  process.kill(runnerOf("octo"), "SIGUSR2");
  await sleep(700);
  check(
    "a report from a window that is not shown is not passed on",
    !since(n).some((s) => String(s.id).startsWith("octo.")),
    JSON.stringify(since(n)),
  );
  n = mark();
  tmux("select-window", "-t", "hello:chat");
  check(
    "when that window comes up the reader gets its current state, not an older one",
    await waitFor(() =>
      since(n).some((s) => s.id === "octo.t1" && s.state === "blocked"),
    ),
  );

  // Moving the client to another session of the server asks the shown window again.
  tmux("new-session", "-d", "-s", "elsewhere", "-n", "shell", "sleep 3600");
  const clientName = tmux("list-clients", "-F", "#{client_name}").stdout.split(
    "\n",
  )[0]!;
  tmux("switch-client", "-c", clientName, "-t", "elsewhere");
  await sleep(500);
  n = mark();
  tmux("switch-client", "-c", clientName, "-t", "hello");
  check(
    "returning to the session brings the shown window's record",
    await waitFor(() => since(n).some((s) => s.id === "octo.t1")),
  );

  // A window that is not a chat window cannot write to the client.
  tmux("select-window", "-t", "hello:web");
  const dcs = (s: string) =>
    `\\033Ptmux;${s.replaceAll("\\", "\\\\").replaceAll("\\033", "\\033\\033")}\\033\\\\`;
  const clip = "\\033]52;c;aGVsbG8=\\007";
  const forged = "\\033]7501;state=working;id=web.t1;app=forged\\007";
  const prog = `printf '${clip}'; printf '${dcs(clip)}'; printf '${dcs(forged)}'; printf '${forged}'; sleep 3600`;
  n = reports().length;
  tmux(
    "respawn-pane",
    "-k",
    "-t",
    "hello:web",
    `sh -c "${prog.replaceAll('"', '\\"')}"`,
  );
  await sleep(900);
  const fromWeb = reports().slice(n);
  check(
    "a plain clipboard write, a wrapped one and a wrapped status record from a window that is not a chat window do not reach the client",
    fromWeb.length === 0,
    JSON.stringify(fromWeb),
  );

  // The hook's command is a shell line and a window may be named anything: a name that is shell
  // syntax is passed on as text and never runs.
  const pwned = path.join(root, "pwned");
  tmux(
    "new-window",
    "-d",
    "-t",
    "hello",
    "-n",
    `chat-x$(touch ${pwned});touch ${pwned}\`touch ${pwned}\`"`,
    "sleep 3600",
  );
  tmux(
    "select-window",
    "-t",
    "hello:=" + `chat-x$(touch ${pwned});touch ${pwned}\`touch ${pwned}\`"`,
  );
  tmux("select-window", "-t", "hello:chat");
  await sleep(900);
  check(
    "a window named with shell syntax is not run by the hooks",
    !fs.existsSync(pwned),
  );

  // A chat runner that dies leaves a clear behind: the restart loop sends it.
  tmux("select-window", "-t", "hello:chat");
  await sleep(300);
  n = mark();
  process.kill(runnerOf("octo"), "SIGKILL");
  check(
    "the restart loop clears the agent's records after the runner is gone",
    await waitFor(() =>
      since(n).some((s) => s.state === "clear" && s.id === "octo"),
    ),
  );

  // A runner with no SIGUSR2 handler is never sent the signal (it would end it).
  tmux(
    "new-window",
    "-d",
    "-t",
    "hello",
    "-n",
    "chat-old",
    `node ${path.join(stub, "old-runner.mjs")} agent run --harness claude; sleep 3600`,
  );
  await sleep(500);
  const oldShell = pidOf("chat-old");
  const resend = script("factory-status-resend");
  const oldRunner = Number(
    spawnSync("pgrep", ["-P", String(oldShell), "-f", "old-runner"], {
      encoding: "utf8",
    })
      .stdout.trim()
      .split("\n")[0],
  );
  const direct = spawnSync("sh", [resend, String(oldShell), "chat-old"], {
    env,
    encoding: "utf8",
  });
  await sleep(500);
  let alive = false;
  try {
    process.kill(oldRunner, 0);
    alive = true;
  } catch {
    // the process is gone: alive stays false
  }
  check(
    "a runner that has no SIGUSR2 handler is left alone, and the helper says nothing",
    Number.isInteger(oldRunner) &&
      oldRunner > 0 &&
      alive &&
      direct.status === 0 &&
      direct.stdout === "" &&
      direct.stderr === "",
    `${oldRunner} ${alive} ${direct.status} ${direct.stdout}${direct.stderr}`,
  );
  const notChat = spawnSync(
    "sh",
    [resend, String(pidOf("chat-codex")), "web"],
    { env, encoding: "utf8" },
  );
  check(
    "the helper ignores a window that is not a chat window",
    notChat.status === 0 && notChat.stdout === "" && notChat.stderr === "",
  );
} catch (e) {
  check(
    "the rig ran to the end",
    false,
    e instanceof Error ? e.stack : String(e),
  );
} finally {
  client?.kill();
  tmux("kill-server");
  // A process the server started can still be writing into the folder as it goes down: retry, and never
  // let a leftover scratch folder replace the report.
  try {
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
  } catch {
    // the folder is scratch under the temp directory
  }
}

console.log(JSON.stringify({ tmux: version.stdout.trim(), checks }, null, 1));
process.exit(checks.every((c) => c.ok) ? 0 : 1);
