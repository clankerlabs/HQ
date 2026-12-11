/**
 * `factory-gateway`, EXECUTED against a `curl` and a `coordinator` stub on
 * PATH: the broker's agent-token route is derived from the credential route's
 * URL with the member's label, every secret reaches curl on stdin and never in
 * argv, a failure runs nothing and prints nothing on stdout, and the CLI starts
 * with the token and the server in its environment and its own arguments.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BIN = path.resolve(__dirname, "../../../images/bin");
const SECRET = "broker-capability-secret";

let dir: string;
let stubs: string;
let home: string;

function write(file: string, body: string, mode = 0o755): void {
  fs.writeFileSync(file, body, { mode });
}

function run(args: string[] = [], env: Record<string, string> = {}) {
  return spawnSync("sh", [path.join(BIN, "factory-gateway"), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${stubs}:${process.env.PATH}`,
      HOME: home,
      CALLS: path.join(dir, "calls"),
      ...env,
    },
  });
}

const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-client-"));
  stubs = path.join(dir, "stubs");
  home = path.join(dir, "home");
  fs.mkdirSync(stubs);
  fs.mkdirSync(path.join(home, ".config", "factory"), { recursive: true });
  write(
    path.join(home, ".config", "factory", "broker.env"),
    [
      "FACTORY_BROKER_URL='https://api.example.test/broker/git-credential?x=1'",
      `FACTORY_BROKER_SECRET='${SECRET}'`,
      "FACTORY_BROKER_SUBJECT='dev-alice'",
      "FACTORY_BROKER_REPOS='clankerlabs/gateway,clankerlabs/HQ'",
      "",
    ].join("\n"),
    0o600,
  );
  // curl: record argv and the config on stdin, answer per CURL_MODE.
  write(
    path.join(stubs, "curl"),
    `#!/bin/sh
{ echo "ARGV: $*"; echo "STDIN:"; cat; } >> "$CALLS"
[ "\${CURL_MODE:-ok}" = fail ] && exit 22
[ "\${CURL_MODE:-ok}" = offline ] && exit 7
[ "\${CURL_MODE:-ok}" = empty ] && { printf '%s' '{"ok":true}'; exit 0; }
printf '%s' '{"ok":true,"token":"cbt_secret","base":"https://cb.example.test","agent":"alice.dev-alice"}'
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
  it("asks the agent-token sibling of the credential route for the member's label, secrets on stdin only, then runs the CLI with its arguments", () => {
    const r = run(["mcp", "--workspace", "gateway"], {
      FACTORY_GATEWAY_LABEL: "dev-alice",
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(
      "COORDINATOR mcp --workspace gateway token=cbt_secret server=https://cb.example.test role=agent",
    );
    const [argv, stdin] = calls().split("STDIN:\n");
    expect(argv).toContain(
      "https://api.example.test/broker/agent-token?name=dev-alice",
    );
    expect(argv).not.toContain(SECRET);
    expect(argv).not.toContain("git-credential");
    expect(stdin).toContain(`authorization: Bearer ${SECRET}`);
    expect(stdin).toContain("x-factory-subject: dev-alice");
    // a constant, so the line breaks the same whatever the repositories are called
    const repos = "x-factory-repos: clankerlabs/gateway,clankerlabs/HQ";
    expect(stdin).toContain(repos);
  });

  it("runs `status-clear` without a token: it asks no broker, so it works with no broker.env, with the broker down, and for an agent that has no capability", () => {
    // It only writes a status sequence to the terminal; the restart loop of a chat window calls it
    // after the runner returns, when the broker may be the very thing that is down.
    fs.rmSync(path.join(home, ".config", "factory", "broker.env"));
    const r = run(["status-clear", "--label", "octo-claude"], {
      CURL_MODE: "offline",
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(
      "COORDINATOR status-clear --label octo-claude token= server= role=",
    );
    expect(fs.existsSync(path.join(dir, "calls"))).toBe(false);
    // Every other verb still asks for a token first, and refuses without a broker.
    const other = run(["status"]);
    expect(other.status).toBe(1);
    expect(other.stderr).toMatch(/no broker\.env/);
    expect(other.stdout).toBe("");
  });

  it("sends the capability's expiry proof with it when broker.env holds one", () => {
    const proof = `1900000000.${"ab12".repeat(16)}`;
    fs.appendFileSync(
      path.join(home, ".config", "factory", "broker.env"),
      `FACTORY_BROKER_EXPIRY='${proof}'\n`,
    );
    const r = run(["status"], { FACTORY_GATEWAY_LABEL: "dev-alice" });
    expect(r.status).toBe(0);
    const [argv, stdin] = calls().split("STDIN:\n");
    expect(stdin).toContain(`x-factory-expiry: ${proof}`);
    expect(argv).not.toContain(proof);
  });

  it("defaults the label to `pod` and keeps a GATEWAY_SERVER the session set", () => {
    const r = run(["status"], { GATEWAY_SERVER: "https://gateway.test:9876" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("server=https://gateway.test:9876");
    expect(calls()).toContain("/broker/agent-token?name=pod");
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

  it("exits 2, not 1, when the broker cannot be reached at all", () => {
    const r = run(["status"], { CURL_MODE: "offline" });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/could not be reached/);
  });

  it("refuses a hostile subject or label before any request is made", () => {
    const bad = run(["status"], { FACTORY_GATEWAY_LABEL: "a&b" });
    expect(bad.status).toBe(1);
    fs.appendFileSync(
      path.join(home, ".config", "factory", "broker.env"),
      "FACTORY_BROKER_SUBJECT='a b;rm'\n",
    );
    const r = run(["status"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(fs.existsSync(path.join(dir, "calls"))).toBe(false);
  });

  it("starts the tool server (`mcp`) with no credential when no token can be had, so the agent finds the server and each call says why", () => {
    const cases: Record<string, string>[] = [
      { CURL_MODE: "fail" },
      { CURL_MODE: "empty" },
      { CURL_MODE: "offline" },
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
    fs.rmSync(path.join(home, ".config", "factory", "broker.env"));
    const none = run(["mcp"]);
    expect(none.status).toBe(0);
    expect(none.stdout.trim()).toBe(
      "COORDINATOR mcp token= server= role=agent",
    );
  });
});
