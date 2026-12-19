import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { idleNote, idleScript, parseIdle } from "../src/container/idle.js";

/**
 * The idle report asks the host, in one script, which running pods have had no file written in their
 * workspace for N days. Run here with the real `find` over real folders and a `docker` program of the
 * test's own that hands `exec` to the shell, so the script's decision is the thing under test.
 */
describe("idleScript", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "idle-"));
    fs.mkdirSync(path.join(root, "bin"));
    // pod `busy`, `quiet` and `cold` have a running container each; `down` has none. A container's
    // working directory is `$root/ws/<container>`; `exec` runs the command on this machine.
    fs.writeFileSync(
      path.join(root, "bin", "docker"),
      `#!/bin/bash
case "$1" in
  ps)
    for a in "$@"; do
      case "$a" in
        label=hq.pod=busy|label=com.docker.compose.project=busy) echo busy-web ;;
        label=hq.pod=quiet) echo quiet-web ;;
        label=hq.pod=cold) echo cold-web ;;
      esac
    done ;;
  inspect) echo "${root}/ws/\${@: -1}" ;;
  exec) shift; c=$1; shift; [ "$c" = cold-web ] && exit 1; exec "$@" ;;
esac
`,
      { mode: 0o755 },
    );
    const old = Date.now() / 1000 - 30 * 86400;
    for (const c of ["busy-web", "quiet-web", "cold-web"]) {
      fs.mkdirSync(path.join(root, "ws", c, "node_modules"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(root, "ws", c, ".git"), { recursive: true });
      fs.writeFileSync(path.join(root, "ws", c, "a.ts"), "x");
      fs.utimesSync(path.join(root, "ws", c, "a.ts"), old, old);
    }
    // busy: a file written now; quiet: only an install and a fetch (node_modules, .git) are new.
    fs.writeFileSync(path.join(root, "ws", "busy-web", "b.ts"), "y");
    fs.writeFileSync(
      path.join(root, "ws", "quiet-web", "node_modules", "n.js"),
      "y",
    );
    fs.writeFileSync(
      path.join(root, "ws", "quiet-web", ".git", "FETCH_HEAD"),
      "y",
    );
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const ask = (projects: string[], days: number) =>
    parseIdle(
      spawnSync("bash", ["-s"], {
        input: idleScript(projects, days),
        env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
        encoding: "utf8",
      }).stdout,
    );

  it("reports the pod whose workspace has had no file written, and only that one", () => {
    expect(ask(["busy", "quiet", "cold", "down"], 7)).toEqual(["quiet"]);
  });

  it("a longer window than the files' age finds everything active", () => {
    expect(ask(["busy", "quiet"], 60)).toEqual([]);
  });

  it("a pod with no running container, or whose containers cannot answer, is not reported", () => {
    expect(ask(["down", "cold"], 1)).toEqual([]);
  });

  it("reads only: it writes nothing and runs nothing that stops or removes", () => {
    const text = idleScript(["a'b"], 3);
    expect(text).not.toMatch(/docker (stop|rm|kill|run|compose)|rm -|> "/);
    expect(text).toContain("'a'\\''b'");
  });

  it("says its note in the days", () => {
    expect(idleNote(1)).toContain("1 day ");
    expect(idleNote(30)).toContain("30 days");
  });
});
