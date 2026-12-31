// A minimal MCP client over a child's stdio: the board's MCP server (`coordinator mcp`) started the
// way a harness starts it. Every line the server writes is kept in `lines`, as it was written.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import type { Json } from "@clankerlabs/common/testing";
import { CLI } from "./helpers.ts";

// The newest revision the server agrees with `initialize`: what `init()` asks for unless the client was
// started with a revision of its own.
export const LATEST = "2025-11-25";
// The newest revision the server claims. It has no handshake: each request names it in `_meta`.
export const PER_REQUEST = "2026-07-28";

// The `_meta` a request of a revision with no handshake carries.
export const requestMeta = (revision: string | undefined) => ({
  "io.modelcontextprotocol/protocolVersion": revision,
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
});

// A client of the server. With `revision` of `2026-07-28` or later, every request whose params are an
// object (or absent) carries that revision's `_meta`, unless it has a `_meta` of its own; `init()` is then
// `server/discover`. Without one, the client agrees a revision with `initialize`. `args` are given to
// `mcp` after it, and `cwd` is where it runs (the root when left out).

export type McpClient = ReturnType<typeof mcpClient>;

export function mcpClient({
  server,
  workspace,
  agent,
  root,
  env = {},
  revision,
  args = [],
  cwd = root,
}: {
  server: string;
  workspace: string;
  agent: string;
  root: string;
  env?: Record<string, string>;
  revision?: string;
  args?: string[];
  cwd?: string;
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
  const lines: string[] = [];
  const pending = new Map<unknown, (message: Json) => void>();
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
  const exited = new Promise<number | null>((r) =>
    child.once("exit", (code) => r(code)),
  );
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
    raw: (s: string | string | number | undefined) =>
      child.stdin.write(s + "\n"),
    request(method: unknown, params?: unknown, id: unknown = nextId++) {
      if (
        perRequest &&
        (params === undefined ||
          (params !== null &&
            typeof params === "object" &&
            !Array.isArray(params) &&
            !("_meta" in params)))
      )
        params = { ...(params as object), _meta: requestMeta(revision) };
      return new Promise<Json>((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      });
    },
    notify: (method: string, params?: unknown) =>
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n",
      ),
    // A tool call's result: its text, that text parsed when it is JSON, and its structured content.
    async call(name: string, args: Record<string, unknown> = {}) {
      const r = await c.request("tools/call", { name, arguments: args });
      assert.ok(r.result, `tools/call ${name}: ${JSON.stringify(r)}`);
      const text = r.result.content[0].text;
      let json: Json = null;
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
