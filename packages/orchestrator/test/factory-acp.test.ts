import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * `factory-acp <claude|codex|antigravity>` (images/bin/factory-acp): the pinned ACP adapter on stdio,
 * in the repository's directory, in the environment the chat runner gives an adapter. Each case runs
 * the real script against stub adapters on PATH.
 */
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const SCRIPT = path.join(ROOT, "images", "bin", "factory-acp");
const HARNESSES = path.join(
  ROOT,
  "packages",
  "coordinator",
  "src",
  "agent",
  "harnesses.ts",
);
const haveJq = spawnSync("jq", ["--version"]).status === 0;

/** A directory with stub adapters; each one records its argv, cwd and environment, then echoes stdin. */
function rig() {
  const dir = tempDir("factory-acp-");
  const bin = path.join(dir, "bin");
  const out = path.join(dir, "out");
  fs.mkdirSync(bin);
  fs.mkdirSync(out);
  for (const name of ["claude-agent-acp", "codex-acp", "agy"]) {
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\nprintf '%s\\n' "$*" > '${out}/${name}.argv'\npwd > '${out}/${name}.cwd'\nenv > '${out}/${name}.env'\ncat\n`,
      { mode: 0o755 },
    );
  }
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const manifest = path.join(dir, "manifest.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({ repo: { path: repo, name: "hello" } }),
  );
  const run = (
    args: string[],
    env: Record<string, string> = {},
    input: string | Buffer = "",
  ) =>
    spawnSync("bash", [SCRIPT, ...args], {
      input,
      env: {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: dir,
        FACTORY_MANIFEST: manifest,
        FACTORY_POD_FILE: path.join(dir, "no-pod.json"),
        FACTORY_STATE_DIR: path.join(dir, "no-state"),
        ...env,
      },
    });
  const seen = (name: string, ext: string) =>
    fs.readFileSync(path.join(out, `${name}.${ext}`), "utf8");
  const envOf = (name: string) =>
    Object.fromEntries(
      seen(name, "env")
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
  return { dir, bin, repo, manifest, run, seen, envOf };
}

describe("images/bin/factory-acp", () => {
  it("is copied onto PATH by the Dockerfile and is executable", () => {
    const dockerfile = fs.readFileSync(
      path.join(ROOT, "images", "base", "Dockerfile"),
      "utf8",
    );
    assert.match(
      dockerfile,
      /^COPY --chmod=0755 images\/bin\/factory-acp\s+\/out\/usr\/local\/bin\/factory-acp\s*$/m,
    );
    assert.notEqual(fs.statSync(SCRIPT).mode & 0o111, 0);
  });

  it("passes stdio through unchanged: the adapter's bytes, and only those, reach stdout", () => {
    const r = rig();
    // Not valid text, no trailing newline, larger than a pipe buffer: nothing may be added or dropped.
    const payload = Buffer.concat([
      Buffer.from([0, 1, 2, 255, 254, 10, 13]),
      Buffer.alloc(200_000, 0x61),
      Buffer.from("tail"),
    ]);
    for (const [name, adapter] of [
      ["claude", "claude-agent-acp"],
      ["codex", "codex-acp"],
      ["antigravity", "agy"],
    ] as const) {
      const res = r.run([name], {}, payload);
      assert.equal(res.status, 0);
      assert.equal(Buffer.compare(res.stdout, payload), 0);
      assert.equal(res.stderr.toString(), "");
      assert.equal(
        r.seen(adapter, "argv").trim(),
        name === "antigravity" ? "acp" : "",
      );
    }
  });

  it("runs in the repository's directory: the manifest's path, or the pod record's path for this repository", () => {
    const r = rig();
    assert.equal(r.run(["claude"]).status, 0);
    assert.equal(
      r.seen("claude-agent-acp", "cwd").trim(),
      fs.realpathSync(r.repo),
    );
    const own = path.join(r.dir, "ws", "hello");
    fs.mkdirSync(own, { recursive: true });
    const pod = path.join(r.dir, "pod.json");
    fs.writeFileSync(
      pod,
      JSON.stringify({
        repos: [
          { name: "other", path: path.join(r.dir, "x") },
          { name: "hello", path: own },
        ],
      }),
    );
    assert.equal(r.run(["codex"], { FACTORY_POD_FILE: pod }).status, 0);
    assert.equal(r.seen("codex-acp", "cwd").trim(), fs.realpathSync(own));
    // A directory that is not there is refused on stderr, with nothing on stdout.
    fs.writeFileSync(
      r.manifest,
      JSON.stringify({ repo: { path: path.join(r.dir, "gone") } }),
    );
    const gone = r.run(["claude"], {}, "x");
    assert.equal(gone.status, 1);
    assert.equal(gone.stdout.toString(), "");
    assert.match(
      gone.stderr.toString(),
      /^factory-acp: the repository's directory .* is not there\n$/,
    );
  });

  it("a relative directory found through CDPATH, or one that starts with a dash, puts nothing of its own on stdout", () => {
    const r = rig();
    const sub = path.join(r.dir, "base", "sub");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(r.manifest, JSON.stringify({ repo: { path: "sub" } }));
    // `cd` prints the directory it found through CDPATH, and CDPATH has no business here: the
    // directory is looked for as written, so it is refused and stdout stays empty.
    const via = r.run(["claude"], { CDPATH: path.join(r.dir, "base") }, "x");
    assert.equal(via.status, 1);
    assert.equal(via.stdout.toString(), "");
    assert.match(via.stderr.toString(), /is not there\n$/);
    // A path that begins with `-` is a directory name, not an option of `cd`.
    fs.writeFileSync(r.manifest, JSON.stringify({ repo: { path: "-L" } }));
    const dash = r.run(["claude"], {}, "x");
    assert.equal(dash.status, 1);
    assert.equal(dash.stdout.toString(), "");
    assert.match(dash.stderr.toString(), /is not there\n$/);
  });

  it("starts the adapter in the reduced environment: the pod's keys gone, the role marked, the updater off", () => {
    const r = rig();
    const dirty = {
      GATEWAY_TOKEN: "t0",
      GATEWAY_TOKEN_FILE: "f",
      FACTORY_BROKER_SECRET: "s",
      FACTORY_BROKER_URL: "u",
      GATEWAY_ROLE: "person",
      KEEP_ME: "yes",
    };
    for (const [name, adapter] of [
      ["claude", "claude-agent-acp"],
      ["codex", "codex-acp"],
      ["antigravity", "agy"],
    ] as const) {
      assert.equal(r.run([name], dirty).status, 0);
      const env = r.envOf(adapter);
      assert.deepEqual(
        Object.keys(env).filter((k) =>
          /^(GATEWAY_TOKEN|FACTORY_BROKER_)/.test(k),
        ),
        [],
      );
      assert.equal(env.GATEWAY_ROLE, "agent");
      assert.equal(env.KEEP_ME, "yes");
      assert.equal(env.HOME, r.dir);
      if (name === "antigravity")
        assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
      else assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, undefined);
    }
  });

  (haveJq ? it : it.skip)(
    "a name it does not know, or none, is refused with one line on stderr and nothing on stdout",
    () => {
      const r = rig();
      for (const args of [
        ["gemini"],
        [],
        ["claude", "codex"],
        [""],
        ["--help"],
      ]) {
        const res = r.run(args, {}, "ping");
        assert.equal(res.status, 2);
        assert.equal(res.stdout.toString(), "");
        assert.equal(
          res.stderr.toString(),
          "usage: factory-acp <claude|codex|antigravity>\n",
        );
      }
      assert.deepEqual(fs.readdirSync(path.join(r.dir, "out")), []);
    },
  );

  it("says on stderr, with nothing on stdout, when the adapter is not on PATH", () => {
    const r = rig();
    fs.rmSync(path.join(r.bin, "codex-acp"));
    const res = r.run(["codex"], { PATH: "/usr/bin:/bin" });
    assert.equal(res.status, 127);
    assert.equal(res.stdout.toString(), "");
    assert.equal(
      res.stderr.toString(),
      "factory-acp: codex-acp is not on this pod's PATH\n",
    );
  });

  it("posts nothing to the board: no broker, no gateway, no network tool", () => {
    const body = fs
      .readFileSync(SCRIPT, "utf8")
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.doesNotMatch(
      body,
      /\b(curl|wget|nc|factory-gateway|coordinator|broker\.env)\b/,
    );
  });

  it("removes exactly what the runner removes from an adapter's environment, and marks the role the same way", () => {
    // The runner's own function, run on a mixed environment: what it keeps is what the script keeps.
    const sample = {
      GATEWAY_TOKEN: "a",
      GATEWAY_TOKEN_X: "b",
      FACTORY_BROKER_A: "c",
      GATEWAY_ROLE: "person",
      GATEWAY_SERVER: "s",
      FACTORY_X: "y",
      KEEP: "1",
    };
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { agentEnv } from ${JSON.stringify(HARNESSES)}; process.stdout.write(JSON.stringify(agentEnv(${JSON.stringify(sample)}, {})))`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0);
    const runner = JSON.parse(r.stdout) as Record<string, string>;
    const rg = rig();
    assert.equal(rg.run(["claude"], sample).status, 0);
    const script = rg.envOf("claude-agent-acp");
    for (const k of Object.keys(sample)) assert.equal(script[k], runner[k]);
    // And the harness table of the runner names the same commands.
    const src = fs.readFileSync(HARNESSES, "utf8");
    for (const [id, command, args] of [
      ["claude", "claude-agent-acp", ""],
      ["codex", "codex-acp", ""],
      ["antigravity", "agy", '"acp"'],
    ])
      assert.match(
        src,
        new RegExp(
          `\\b${id}: \\{\\s+name: "[^"]+",\\s+command: "${command}",\\s+args: \\[${args}\\]`,
        ),
      );
  });
});
