// The preview filter (images/lib/preview-filter.js), which sits between an MCP client and the browser
// server in a pod, against the official schema of the revisions it can sit under. Every line it writes
// itself (the answers for a tool it refuses, a line it cannot read, a reply too large to pass on) is
// checked, and so is the list of tools it lets through.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tempDir } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { official } from "./mcp-spec.ts";

const FILTER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "images",
  "lib",
  "preview-filter.js",
);
const { ALLOWED, DENIED, MAX_DOWN } = createRequire(import.meta.url)(FILTER);

// A stand-in for the browser server: answers initialize in the revision it is asked for, lists every
// tool it has (allowed and denied alike, each with the hints a real one gives), runs any call, and
// answers one call with a line over the cap.
const SERVER = `
const tools = ${JSON.stringify([...ALLOWED, ...DENIED])}.map((name) => ({ name, title: name, description: name, inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let at;
  while ((at = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, at));
    buf = buf.slice(at + 1);
    const out = (result) => console.log(JSON.stringify({ result, jsonrpc: "2.0", id: m.id }));
    if (m.method === "initialize") out({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "0" } });
    else if (m.method === "tools/list") out({ tools });
    else if (m.method === "ping") out({});
    else if (m.method === "tools/call") out({ content: [{ type: "text", text: m.params.arguments.big ? "x".repeat(${MAX_DOWN} + 10) : "ran" }] });
  }
});
`;

for (const revision of ["2025-11-25", "2025-06-18"]) {
  test(`${revision}: every line the preview filter writes is valid under the official schema`, async () => {
    const spec = official(revision);
    const dir = tempDir("cb-filter-");
    const server = path.join(dir, "server.js");
    writeFileSync(server, SERVER);
    const child = spawn(process.execPath, [FILTER, server], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const lines: Json[] = [];
    const waiting = new Map();
    createInterface({ input: child.stdout }).on("line", (raw) => {
      const msg = JSON.parse(raw);
      lines.push(msg);
      waiting.get(msg.id)?.(msg);
    });
    const exited = new Promise((r) => child.once("exit", r));
    const request = (
      id: number | string | undefined,
      method: string,
      params: Record<string, unknown>,
    ) =>
      new Promise<Json>((resolve) => {
        waiting.set(id, resolve);
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      });
    try {
      const init = await request(1, "initialize", {
        protocolVersion: revision,
        capabilities: {},
        clientInfo: { name: "conformance", version: "0" },
      });
      assert.equal(init.result.protocolVersion, revision);
      const listed = (await request(2, "tools/list", {})).result.tools;
      assert.deepEqual(
        listed.map((t: { name: unknown }) => t.name).sort(),
        [...ALLOWED].sort(),
        "the denied tools are not listed",
      );

      // A tool that is allowed runs; one that is denied, and one that does not exist, are the same answer:
      // an unknown tool, a protocol error with the code the specification names.
      assert.equal(
        (
          await request(3, "tools/call", {
            name: "browser_snapshot",
            arguments: {},
          })
        ).result.content[0].text,
        "ran",
      );
      for (const [id, name] of [
        [4, "browser_run_code_unsafe"],
        [5, "browser_teleport"],
      ]) {
        const refused = await request(id, "tools/call", {
          name,
          arguments: {},
        });
        assert.deepEqual(refused.error, {
          code: -32602,
          message: `Unknown tool: ${name}`,
        });
      }
      // A reply over the cap: its request is answered with an error, and the next request still works.
      const big = await request(6, "tools/call", {
        name: "browser_snapshot",
        arguments: { big: true },
      });
      assert.equal(big.error.code, -32603);
      assert.equal((await request(7, "ping", {})).result !== undefined, true);

      // A line that cannot be read, and requests whose id is not one: an error with no id from
      // `2025-11-25` on, and no answer before it; never `id: null`.
      const before = lines.length;
      for (const raw of [
        "{not json",
        "7",
        '{"jsonrpc":"2.0","id":null,"method":"ping"}',
        '{"jsonrpc":"2.0","id":1.5,"method":"ping"}',
      ])
        child.stdin.write(raw + "\n");
      await request(8, "ping", {});
      const unanswered = lines.slice(before).filter((l) => !("id" in l));
      assert.equal(
        unanswered.length,
        revision === "2025-11-25" ? 4 : 0,
        JSON.stringify(unanswered),
      );
      if (revision !== "2025-11-25")
        assert.match(
          stderr,
          /not answered, the request's id could not be read/,
        );
    } finally {
      child.stdin.end();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    }
    for (const msg of lines)
      assert.equal(
        spec.line(msg),
        null,
        `${revision}: ${JSON.stringify(msg).slice(0, 300)}`,
      );
    assert.ok(lines.every((l) => l.id !== null));
    assert.ok(lines.length >= 8, `${lines.length} lines checked`);
    const result = lines.find((l) => l.id === 2).result;
    assert.equal(spec.check("ListToolsResult", result), null);
  });
}
