import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { installFakeTmux } from "./helpers/fake-tmux.ts";

/**
 * The first session of a pod (`workspaces`, the one ssh attaches to) opens in the HQ
 * when the pod record names one, and at the shared root otherwise: a record an older engine wrote,
 * a fleet whose HQ is not one of its entries, or a path that is not a directory under the root.
 * Run through the REAL `factory-start` against the fake `tmux`, which logs every call.
 */
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const BIN = path.join(ROOT, "images", "bin");
const STATE_LIB = path.join(ROOT, "images", "lib", "state.sh");
const PATH_ = process.env.PATH ?? "/usr/bin:/bin";

const haveTools = ["bash", "jq", "flock"].every(
  (t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0,
);
const maybe = haveTools ? describe : describe.skip;

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** Runs factory-start in a pod whose record has `hq` (any shape) and returns the `-c` directory of each session it created. */
function sessions(
  hq: ((root: string) => unknown) | undefined,
  make: string[] = ["hq", "api"],
  chat = false,
) {
  const dir = tempDir("pod-first-session-");
  dirs.push(dir);
  const root = path.join(dir, "workspace");
  for (const n of make) fs.mkdirSync(path.join(root, n), { recursive: true });
  fs.writeFileSync(path.join(root, "api", "Procfile.dev"), "web: true\n");
  const bin = path.join(dir, "bin");
  const tmux = path.join(dir, "tmux");
  installFakeTmux(bin, tmux);
  const manifest = path.join(dir, "manifest.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      repo: {
        path: path.join(root, "api"),
        name: "api",
        defaultBranch: "main",
      },
      env: { file: ".env.local" },
      services: { procfile: "Procfile.dev", tmuxSession: "dev" },
      sync: { autoSyncSeconds: 0, branch: "main", restart: [] },
      hooks: { sync: [] },
      ports: [],
      coordination: chat ? { space: "hq" } : null,
      agents: {},
    }),
  );
  const pod = path.join(dir, "pod.json");
  fs.writeFileSync(
    pod,
    JSON.stringify({
      v: 2,
      kind: "pod",
      repos: [
        { kind: "container", name: "api", path: path.join(root, "api") },
        {
          kind: "workspace",
          name: "hq",
          path: path.join(root, "hq"),
        },
      ],
      ...(hq === undefined ? {} : { hq: hq(root) }),
    }),
  );
  const r = spawnSync("bash", [path.join(BIN, "factory-start")], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${BIN}:${PATH_}`,
      FACTORY_MANIFEST: manifest,
      FACTORY_STATE_DIR: path.join(dir, "no-state"),
      FACTORY_POD_FILE: pod,
      FACTORY_WORKSPACES_DIR: root,
      FACTORY_WINDOW_LOCK_DIR: path.join(dir, "locks"),
      FACTORY_STATE_LIB: STATE_LIB,
      FAKE_TMUX_DIR: tmux,
      HOME: dir,
    },
  });
  assert.equal(r.status, 0);
  const log = fs.readFileSync(path.join(tmux, "log"), "utf8");
  const out: Record<string, string> = {};
  for (const line of log.split("\n")) {
    const m = /new-session .*-s (\S+) .*-c (\S+)/.exec(line);
    if (m) out[m[1]!] = path.relative(root, m[2]!) || ".";
  }
  Object.defineProperty(out, "log", { value: log, enumerable: false });
  return out;
}

maybe("the first session of a pod", () => {
  it("opens in the HQ when the record names it", () => {
    const made = sessions((root) => ({
      slug: "acme/home",
      path: path.join(root, "hq"),
    }));
    assert.equal(made.workspaces, "hq");
    // The member's own session is where it always was.
    assert.equal(made.api, "api");
  });

  it("opens at the shared root when the record names no HQ (an older record, or an HQ outside the fleet)", () => {
    assert.equal(sessions(undefined).workspaces, ".");
  });

  it("opens at the shared root when the named HQ is not a directory there", () => {
    assert.equal(
      sessions(
        (root) => ({ slug: "acme/gone", path: path.join(root, "gone") }),
        ["api"],
      ).workspaces,
      ".",
    );
  });

  it("never opens outside the shared root, whatever the record says", () => {
    const outside = tempDir("outside-");
    dirs.push(outside);
    for (const p of [outside, "/", "../workspace-evil", ""]) {
      const made = sessions((root) => ({
        slug: "acme/x",
        path: p.startsWith("..") ? path.join(root, p) : p,
      }));
      assert.deepEqual([p, made.workspaces], [p, "."]);
    }
  });

  it("starts the chat agent in the HQ too (--hq), with the shared root still its --cwd", () => {
    const made = sessions(
      (root) => ({ slug: "acme/home", path: path.join(root, "hq") }),
      ["hq", "api"],
      true,
    ) as Record<string, string> & { log: string };
    const line =
      made.log.split("\n").find((l) => l.includes("agent run")) ?? "";
    assert.match(line, /--hq '[^']*\/workspace\/hq'/);
    assert.match(line, /--cwd '[^']*\/workspace'/);
  });

  it("starts the chat agent with no --hq when the record names none", () => {
    const made = sessions(undefined, ["hq", "api"], true) as Record<
      string,
      string
    > & { log: string };
    const line =
      made.log.split("\n").find((l) => l.includes("agent run")) ?? "";
    assert.ok(line.includes("--cwd"), line);
    assert.ok(!line.includes("--hq"), line);
  });
});
