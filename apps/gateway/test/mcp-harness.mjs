// A minimal MCP client over a child's stdio: the board's MCP server (`coordinator mcp`) started the
// way a harness starts it. Every line the server writes is kept in `lines`, as it was written.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import { CLI } from "./helpers.mjs";

// The newest revision the server agrees with `initialize`: what `init()` asks for unless the client was
// started with a revision of its own.
export const LATEST = "2025-11-25";
// The newest revision the server claims. It has no handshake: each request names it in `_meta`.
export const PER_REQUEST = "2026-07-28";

// The `_meta` a request of a revision with no handshake carries.
export const requestMeta = (revision) => ({
  "io.modelcontextprotocol/protocolVersion": revision,
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
});

// A client of the server. With `revision` of `2026-07-28` or later, every request whose params are an
// object (or absent) carries that revision's `_meta`, unless it has a `_meta` of its own; `init()` is then
// `server/discover`. Without one, the client agrees a revision with `initialize`. `args` are given to
// `mcp` after it, and `cwd` is where it runs (the root when left out).
export function mcpClient({
  server,
  workspace,
  agent,
  root,
  env = {},
  revision,
  args = [],
  cwd = root,
}) {
  const perRequest = revision !== undefined && revision >= PER_REQUEST;
  mkdirSync(root, { recursive: true });
  const child = spawn(process.execPath, [CLI, "mcp", ...args], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GATEWAY_SERVER: server,
      GATEWAY_WORKSPACE: workspace,
      GATEWAY_AGENT: agent,
      GATEWAY_ROOT: root,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const lines = [];
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(line);
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      p(msg);
    }
  });
  let nextId = 1;
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  const c = {
    child,
    lines,
    exited,
    get stderr() {
      return stderr;
    },
    // The id the next request will carry.
    get nextId() {
      return nextId;
    },
    raw: (s) => child.stdin.write(s + "\n"),
    request(method, params, id = nextId++) {
      if (
        perRequest &&
        (params === undefined ||
          (params !== null &&
            typeof params === "object" &&
            !Array.isArray(params) &&
            !("_meta" in params)))
      )
        params = { ...params, _meta: requestMeta(revision) };
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      });
    },
    notify: (method, params) =>
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n",
      ),
    // A tool call's result: its text, that text parsed when it is JSON, and its structured content.
    async call(name, args = {}) {
      const r = await c.request("tools/call", { name, arguments: args });
      assert.ok(r.result, `tools/call ${name}: ${JSON.stringify(r)}`);
      const text = r.result.content[0].text;
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* text result */
      }
      return {
        isError: !!r.result.isError,
        text,
        json,
        structured: r.result.structuredContent,
      };
    },
    async init(protocolVersion = revision ?? LATEST) {
      if (protocolVersion >= PER_REQUEST)
        return c.request("server/discover", {
          _meta: requestMeta(protocolVersion),
        });
      const r = await c.request("initialize", {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      });
      c.notify("notifications/initialized");
      return r;
    },
    async close() {
      child.stdin.end();
      return exited;
    },
  };
  return c;
}
