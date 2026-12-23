/**
 * `factory-gateway`, EXECUTED against a `curl` and a `coordinator` stub on
 * PATH and a real socket file: the agent's token is asked of the pod's broker
 * over the unix socket (the capability never reaches this program), a failure
 * runs nothing and prints nothing on stdout, and the CLI starts with the token
 * and the server in its environment and its own arguments.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BIN = path.resolve(__dirname, "../../../images/bin");

let dir: string;
let stubs: string;
let sock: string;

function write(file: string, body: string, mode = 0o755): void {
  fs.writeFileSync(file, body, { mode });
}

function run(args: string[] = [], env: Record<string, string> = {}) {
  return spawnSync("sh", [path.join(BIN, "factory-gateway"), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${stubs}:${process.env.PATH}`,
      HOME: dir,
      CALLS: path.join(dir, "calls"),
      FACTORY_BROKER_SOCKET: sock,
      ...env,
    },
  });
}

const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-client-"));
  stubs = path.join(dir, "stubs");
  sock = path.join(dir, "broker.sock");
  fs.mkdirSync(stubs);
  // a real socket file: the program only tests that one is there
  const bound = spawnSync("python3", [
    "-c",
    "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])",
    sock,
  ]);
  expect(bound.status).toBe(0);
  // curl: record argv, answer per CURL_MODE (`-w` asks for the status after the body).
  write(
    path.join(stubs, "curl"),
    `#!/bin/sh
echo "ARGV: $*" >> "$CALLS"
[ "\${CURL_MODE:-ok}" = offline ] && exit 7
status=200 body='{"ok":true,"token":"cbt_secret","base":"https://cb.example.test","agent":"alice.dev-alice"}'
[ "\${CURL_MODE:-ok}" = fail ] && { status=403; body='{"error":"refused"}'; }
[ "\${CURL_MODE:-ok}" = down ] && { status=504; body='{"error":"offline"}'; }
[ "\${CURL_MODE:-ok}" = empty ] && body='{"ok":true}'
printf '%s\n%s' "$body" "$status"
`,
  );
  write(
    path.join(stubs, "coordinator"),
    `#!/bin/sh
echo "COORDINATOR $* token=$GATEWAY_TOKEN server=$GATEWAY_SERVER role=$GATEWAY_ROLE"
`,
  );
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("factory-gateway", () => {
  it("asks the pod's broker over its socket for the member's label, then runs the CLI with its arguments", () => {
    const r = run(["mcp", "--workspace", "gateway"], {
      FACTORY_GATEWAY_LABEL: "dev-alice",
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(
      "COORDINATOR mcp --workspace gateway token=cbt_secret server=https://cb.example.test role=agent",
    );
    const argv = calls();
    expect(argv).toContain(`--unix-socket ${sock}`);
    expect(argv).toContain("-X POST");
    expect(argv).toContain("http://broker/agent-token?name=dev-alice");
    // no capability header travels from this program: the broker adds it
    // The socket's path is a temporary folder's random name, which can itself read as a flag (`-K8ajxK`).
    expect(argv.replaceAll(sock, "SOCKET")).not.toMatch(
      /authorization|x-factory|--config|-K/i,
    );
  });

  it("runs `agent clear` without a token: it asks no broker, so it works with the broker down and for an agent that has no capability", () => {
    // It only writes a status sequence to the terminal; the restart loop of a chat window calls it
    // after the runner returns, when the broker may be the very thing that is down.
    fs.rmSync(sock);
    const r = run(["agent", "clear", "--name", "octo-claude"], {
      CURL_MODE: "offline",
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(
      "COORDINATOR agent clear --name octo-claude token= server= role=",
    );
    expect(fs.existsSync(path.join(dir, "calls"))).toBe(false);
    // Every other verb still asks for a token first, and refuses without a broker.
    const other = run(["status"]);
    expect(other.status).toBe(1);
    expect(other.stderr).toMatch(/no broker socket/);
    expect(other.stdout).toBe("");
  });

  it("defaults the label to `pod` and keeps a GATEWAY_SERVER the session set", () => {
    const r = run(["status"], { GATEWAY_SERVER: "https://gateway.test:9876" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("server=https://gateway.test:9876");
    expect(calls()).toContain("/agent-token?name=pod");
  });

  it("ignores a GATEWAY_SERVER that is not https, so the token goes only where the broker said", () => {
    const r = run(["status"], { GATEWAY_SERVER: "http://127.0.0.1:9876" });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("server=http://127.0.0.1:9876");
    expect(r.stderr).toMatch(/ignoring GATEWAY_SERVER/);
  });

  it("runs nothing and exits 1 when the broker refuses, or answers without a token", () => {
    for (const mode of ["fail", "empty"]) {
      const r = run(["status"], { CURL_MODE: mode });
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
    }
    expect(run(["status"], { CURL_MODE: "fail" }).stderr).toMatch(
      /push a repository of the pod/,
    );
  });

  it("execs `coordinator` and nothing else: a PATH without it fails here", () => {
    fs.renameSync(
      path.join(stubs, "coordinator"),
      path.join(stubs, "not-the-command"),
    );
    const r = run(["status"]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/coordinator/);
  });

  it("exits 2, not 1, when the broker cannot be reached at all (no answer, or the gateway behind it is down)", () => {
    for (const mode of ["offline", "down"]) {
      const r = run(["status"], { CURL_MODE: mode });
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/could not be reached/);
    }
  });

  it("refuses a hostile label before any request is made", () => {
    const r = run(["status"], { FACTORY_GATEWAY_LABEL: "a&b" });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(fs.existsSync(path.join(dir, "calls"))).toBe(false);
  });

  it("starts the tool server (`mcp`) with no credential when no token can be had, so the agent finds the server and each call says why", () => {
    const cases: Record<string, string>[] = [
      { CURL_MODE: "fail" },
      { CURL_MODE: "empty" },
      { CURL_MODE: "offline" },
      { CURL_MODE: "down" },
      { FACTORY_GATEWAY_LABEL: "a&b" },
    ];
    for (const env of cases) {
      const r = run(["mcp", "--workspace", "gateway"], env);
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe(
        "COORDINATOR mcp --workspace gateway token= server= role=agent",
      );
      expect(r.stderr).not.toBe("");
    }
    fs.rmSync(sock);
    const none = run(["mcp"]);
    expect(none.status).toBe(0);
    expect(none.stdout.trim()).toBe(
      "COORDINATOR mcp token= server= role=agent",
    );
  });
});
