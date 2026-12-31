import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";

// The pod's broker and the three programs a developer's user runs, together: the real daemon as a
// process, the real scripts, the real curl, and a fake gateway. What this shows that the unit tests
// cannot is that the pieces fit: the file the entrypoint writes, the socket, the three callers.
const BIN = path.resolve(import.meta.dirname, "../../../../images/bin");
const SECRET = "ab12".repeat(16);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

interface Seen {
  url: string;
  authorization?: string;
}

async function startPod(upstream?: (url: string) => number) {
  const seen: Seen[] = [];
  const gateway = http.createServer((req, res) => {
    const url = req.url ?? "";
    seen.push({ url, authorization: req.headers.authorization });
    const status = upstream?.(url) ?? 200;
    res.writeHead(status, { "content-type": "application/json" });
    if (status !== 200) return res.end("refused");
    if (url.startsWith("/broker/git-credential"))
      return res.end("username=x-access-token\npassword=short-lived\n");
    if (url.startsWith("/broker/agent-token"))
      return res.end(
        JSON.stringify({ token: "agent-token-1", base: "https://gw.example" }),
      );
    res.end(JSON.stringify({ token: "actions-token-1" }));
  });
  await new Promise<void>((ok) => gateway.listen(0, "127.0.0.1", ok));
  cleanups.push(() => {
    gateway.closeAllConnections();
    gateway.close();
  });
  const port = (gateway.address() as { port: number }).port;

  const dir = tempDir("broker-e2e-");
  const file = path.join(dir, "broker.env");
  const sock = path.join(dir, "broker.sock");
  fs.writeFileSync(
    file,
    `FACTORY_BROKER_URL='http://127.0.0.1:${port}/broker/git-credential'\nFACTORY_BROKER_REPOS='o/a,o/b'\n` +
      `FACTORY_BROKER_SUBJECT='github:42'\nFACTORY_BROKER_SECRET='${SECRET}'\n`,
    { mode: 0o600 },
  );
  // A coordinator that only reports what the wrapper handed it.
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "coordinator"),
    '#!/bin/sh\nprintf "%s|%s|%s\\n" "$GATEWAY_TOKEN" "$GATEWAY_SERVER" "$GATEWAY_ROLE"\n',
    { mode: 0o755 },
  );
  const daemon: ChildProcess = spawn(path.join(BIN, "factory-brokerd"), [], {
    env: {
      PATH: process.env.PATH ?? "",
      FACTORY_BROKER_FILE: file,
      FACTORY_BROKER_SOCKET: sock,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  daemon.stderr?.on("data", (c) => (log += c));
  cleanups.push(() => void daemon.kill());
  for (let i = 0; i < 100 && !fs.existsSync(sock); i++)
    await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(fs.existsSync(sock), true);

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    FACTORY_BROKER_SOCKET: sock,
  };
  const run = (
    prog: string,
    args: string[],
    input = "",
    extra: Record<string, string> = {},
  ) =>
    new Promise<{ code: number | null; out: string; err: string }>((ok) => {
      const child = spawn("sh", [path.join(BIN, prog), ...args], {
        env: { ...env, ...extra },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      child.on("close", (code) => ok({ code, out, err }));
      child.stdin.end(input);
    });
  return { run, seen, log: () => log, sock };
}

describe("the pod's broker with the programs a developer's user runs", () => {
  it("answers git with the gateway's credential and adds the capability itself", async () => {
    const pod = await startPod();
    const r = await pod.run(
      "factory-git-credential",
      ["get"],
      "protocol=https\nhost=github.com\npath=o/a.git\n\n",
    );
    assertParts(r, {
      code: 0,
      out: "username=x-access-token\npassword=short-lived\n",
    });
    assert.deepEqual(pod.seen, [
      {
        url: "/broker/git-credential?repo=o/a",
        authorization: `Bearer ${SECRET}`,
      },
    ]);
  });

  it("hands the agent wrapper a token, a server and the agent role, and never the capability", async () => {
    const pod = await startPod();
    const r = await pod.run("factory-gateway", ["mcp"], "", {
      FACTORY_GATEWAY_LABEL: "claude-2",
    });
    assert.equal(r.out, "agent-token-1|https://gw.example|agent\n");
    assert.ok(!(r.out + r.err).includes(SECRET));
    assertParts(pod.seen[0], {
      url: "/broker/agent-token?name=claude-2",
    });
  });

  it("tells a refusal from an unreachable gateway: exit 1 and exit 2", async () => {
    const refused = await startPod(() => 403);
    assert.equal(
      (await refused.run("factory-gateway", ["board", "list"])).code,
      1,
    );
    const offline = await startPod(() => 504);
    assert.equal(
      (await offline.run("factory-gateway", ["board", "list"])).code,
      2,
    );
  });

  it("gives factory-gh the pod's list and an Actions token for a repository on it only", async () => {
    const pod = await startPod();
    const ok = await pod.run("factory-gh", ["token", "o/b"]);
    assertParts(ok, { code: 0, out: "actions-token-1\n" });
    assertParts(pod.seen.at(-1), {
      url: "/broker/github-token?repo=o/b&scope=actions",
    });
    const other = await pod.run("factory-gh", ["token", "o/zzz"]);
    assert.equal(other.code, 1);
    assert.ok(
      other.err.includes("not one of this pod's repositories"),
      other.err,
    );
  });

  it("never logs the capability, and the programs have no way to read it", async () => {
    const pod = await startPod();
    await pod.run(
      "factory-git-credential",
      ["get"],
      "protocol=https\nhost=github.com\npath=o/a.git\n\n",
    );
    assert.ok(!pod.log().includes(SECRET));
    for (const prog of [
      "factory-git-credential",
      "factory-gateway",
      "factory-gh",
      "factory-sync",
    ]) {
      assert.doesNotMatch(
        fs.readFileSync(path.join(BIN, prog), "utf8"),
        /FACTORY_BROKER_(SECRET|ACCESS_SECRET)/,
      );
    }
  });

  it("is POSIX sh / valid node", () => {
    for (const prog of [
      "factory-git-credential",
      "factory-gateway",
      "factory-gh",
    ])
      assert.equal(spawnSync("sh", ["-n", path.join(BIN, prog)]).status, 0);
    assert.equal(
      spawnSync("node", ["--check", path.join(BIN, "factory-brokerd")]).status,
      0,
    );
  });
});
