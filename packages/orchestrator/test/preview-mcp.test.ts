/**
 * `factory-preview-mcp`, EXECUTED against a `node` stub on PATH: the pod's
 * headless browser server is started with the fixed posture (headless, an
 * in-memory profile, no extension, no file access, the preview origin plus
 * localhost only, idle browsers closed), it fails loud (69) when the server,
 * the filter or the browser is not in the image and never downloads one, and
 * nothing in its environment can widen it. images/lib/preview-filter.js (the
 * fail-closed tool allow-list) is tested directly and as a child process.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

const BIN = path.resolve(import.meta.dirname, "../../../images/bin");
const SCRIPT = path.join(BIN, "factory-preview-mcp");
const FILTER = path.resolve(
  import.meta.dirname,
  "../../../images/lib/preview-filter.js",
);
const filter = createRequire(import.meta.filename)(FILTER) as {
  ALLOWED: Set<string>;
  DENIED: Set<string>;
  fromClient(line: string): {
    forward: string[];
    reply: string[];
    unread: { code: number; message: string }[];
  };
  fromServer(line: string): string | null;
  idOfOversize(
    head: string,
    tail: string,
    pending: Set<number | string>,
  ): number | string | undefined;
  lineReader(
    max: number,
    onLine: (l: string) => void,
    onOversize: (head: string, tail: string) => void,
  ): (chunk: string) => void;
  MAX_DOWN: number;
};

let dir: string;
let stubs: string;
let mcpDir: string;
let browsers: string;
let out: string;

function run(env: Record<string, string> = {}) {
  return spawnSync("sh", [SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: `${stubs}:${process.env.PATH}`,
      CALLS: path.join(dir, "calls"),
      FACTORY_PREVIEW_MCP_DIR: mcpDir,
      FACTORY_PREVIEW_FILTER: FILTER,
      PLAYWRIGHT_BROWSERS_PATH: browsers,
      FACTORY_PREVIEW_OUTPUT_DIR: out,
      FACTORY_POD_FILE: path.join(dir, "no-pod.json"),
      FACTORY_PREVIEW_URL: "https://dev-alice.example.test",
      ...env,
    },
  });
}

function calls(): string[] {
  const f = path.join(dir, "calls");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n") : [];
}

beforeEach(() => {
  dir = tempDir("preview-mcp-");
  stubs = path.join(dir, "stubs");
  mcpDir = path.join(dir, "mcp");
  browsers = path.join(dir, "browsers");
  out = path.join(dir, "out");
  fs.mkdirSync(stubs);
  fs.mkdirSync(mcpDir);
  fs.writeFileSync(path.join(mcpDir, "cli.js"), "// stub\n");
  fs.mkdirSync(path.join(browsers, "chromium-1247"), { recursive: true });
  fs.writeFileSync(
    path.join(stubs, "node"),
    `#!/bin/sh
{ echo "NODE $*"; env | sed -n 's/^\\(PLAYWRIGHT_[A-Z_]*\\)=.*/ENV \\1/p' | sort; } >> "$CALLS"
`,
    { mode: 0o755 },
  );
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("factory-preview-mcp", () => {
  it("starts the pinned server headless and isolated, limited to the preview origin and localhost", () => {
    const r = run();
    assert.deepEqual(
      { status: r.status, stderr: r.stderr },
      {
        status: 0,
        stderr: "",
      },
    );
    const [line] = calls();
    assert.equal(
      line,
      `NODE ${FILTER} ${path.join(mcpDir, "cli.js")} --browser chromium --headless --isolated --no-webmcp --idle-timeout 120000 --output-dir ${out} --allowed-origins https://dev-alice.example.test;http://localhost:*`,
    );
    for (const never of [
      "--extension",
      "--allow-unrestricted-file-access",
      "--user-data-dir",
      "--cdp-endpoint",
      "--no-sandbox",
      "npx",
    ])
      assert.ok(!line?.includes(never), line);
    assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  });

  for (const revision of ["2025-11-25", "2025-06-18"])
    it(`runs the server behind the tool filter, as the entry point of the same node (revision ${revision})`, async () => {
      const server = path.join(dir, "server.js");
      fs.writeFileSync(
        server,
        `
const tools = ${JSON.stringify([...filter.ALLOWED, ...filter.DENIED])}.map((name) => ({ name }));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let at;
  while ((at = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, at));
    buf = buf.slice(at + 1);
    if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion } }));
    else if (m.method === "ping") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }));
    else if (m.method === "tools/list") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools } }));
    else if (m.method === "tools/call") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { ran: m.params.name, argv: process.argv.slice(2) } }));
  }
});
`,
      );
      const child = spawn(process.execPath, [FILTER, server, "--headless"], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const seen = new Map<number | null, any>();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const lines: any[] = [];
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c: string) => {
        buf += c;
        let at;
        while ((at = buf.indexOf("\n")) >= 0) {
          const m = JSON.parse(buf.slice(0, at));
          buf = buf.slice(at + 1);
          lines.push(m);
          seen.set(m.id, m);
        }
      });
      const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
      const until = async (id: number | null) => {
        for (let i = 0; i < 200 && !seen.has(id); i += 1)
          await new Promise((r) => setTimeout(r, 25));
        return seen.get(id);
      };
      send({
        jsonrpc: "2.0",
        id: 100,
        method: "initialize",
        params: { protocolVersion: revision },
      });
      await until(100);
      send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_run_code_unsafe", arguments: { code: "x" } },
      });
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "browser_navigate", arguments: {} },
      });
      child.stdin.write("{not json\n");
      send({ jsonrpc: "2.0", id: 4, method: "ping" });
      const list = await until(1);
      const blocked = await until(2);
      const allowed = await until(3);
      const ping = await until(4);
      child.stdin.end();
      const code = await new Promise((r) => child.on("exit", r));
      assert.deepEqual(
        list.result.tools.map((t: { name: string }) => t.name).sort(),
        [...filter.ALLOWED].sort(),
      );
      assert.deepEqual(blocked.error, {
        code: -32602,
        message: "Unknown tool: browser_run_code_unsafe",
      });
      assert.equal(blocked.result, undefined);
      assert.deepEqual(allowed.result, {
        ran: "browser_navigate",
        argv: ["--headless"],
      });
      // A line that cannot be read has no id to answer. From `2025-11-25` an error may have none, and
      // never `id: null`; before it there is no valid answer, so there is none.
      assert.deepEqual(ping.result, {});
      const unread = lines.filter((l) => !("id" in l));
      assert.deepEqual(
        lines.filter((l) => l.id === null),
        [],
      );
      assert.deepEqual(
        unread.map((l) => l.error.code),
        revision === "2025-11-25" ? [-32700] : [],
      );
      assert.equal(code, 0);
    });

  it("filter: only an allow-listed tool reaches the server, in a single frame or a batch; anything it cannot read stays out", () => {
    const call = (id: number, name: unknown) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name },
    });
    const one = filter.fromClient(JSON.stringify(call(1, "browser_click")));
    assert.deepEqual(
      one.forward.map((f) => JSON.parse(f).id),
      [1],
    );
    assert.deepEqual(one.reply, []);
    for (const name of [
      ...filter.DENIED,
      "browser_new_tool",
      "",
      7,
      null,
      {},
      ["browser_click"],
    ]) {
      const r = filter.fromClient(JSON.stringify(call(2, name)));
      assert.deepEqual({ name, forward: r.forward }, { name, forward: [] });
      assert.deepEqual(JSON.parse(r.reply[0]!).error, {
        code: -32602,
        message: `Unknown tool: ${String(name)}`,
      });
    }
    const noParams = filter.fromClient(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call" }),
    );
    assert.deepEqual(noParams.forward, []);
    const note = filter.fromClient(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "browser_drag" },
      }),
    );
    assert.deepEqual(note, { forward: [], reply: [], unread: [] });
    const batch = filter.fromClient(
      JSON.stringify([
        call(4, "browser_run_code_unsafe"),
        call(5, "browser_snapshot"),
        9,
        null,
      ]),
    );
    assert.equal(batch.forward.length, 1);
    assert.deepEqual(
      JSON.parse(batch.forward[0]!).map((m: { id: number }) => m.id),
      [5],
    );
    assert.deepEqual(
      batch.reply.map((r) => JSON.parse(r).error.code),
      [-32602],
    );
    assert.deepEqual(
      batch.unread.map((u) => u.code),
      [-32600, -32600],
    );
    for (const bad of ["{", "", "nope", '{"a":']) {
      const r = filter.fromClient(bad);
      assert.deepEqual(
        { bad, forward: r.forward, reply: r.reply },
        {
          bad,
          forward: [],
          reply: [],
        },
      );
      assert.deepEqual(r.unread, [{ code: -32700, message: "parse error" }]);
    }
    // An id that is not a request id (null, a fraction, a boolean) cannot be answered: no `id: null`.
    for (const id of [null, 1.5, true, {}]) {
      const r = filter.fromClient(
        JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }),
      );
      assert.deepEqual(
        { id, forward: r.forward, reply: r.reply },
        {
          id,
          forward: [],
          reply: [],
        },
      );
      assert.equal(r.unread.length, 1);
    }
    assert.equal(
      filter.fromClient(
        JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" }),
      ).forward.length,
      1,
    );
  });

  it("filter: a server reply carrying tools is cut to the allow-list whatever its id; an unreadable reply is dropped", () => {
    const list = (id: unknown) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            { name: "browser_snapshot" },
            { name: "browser_run_code_unsafe" },
            { name: "browser_new_tool" },
            null,
          ],
        },
      });
    for (const id of [1, "x", null]) {
      const out = JSON.parse(filter.fromServer(list(id)) as string);
      assert.deepEqual(out.result.tools, [{ name: "browser_snapshot" }]);
    }
    const batch = JSON.parse(filter.fromServer(`[${list(1)}]`) as string);
    assert.deepEqual(batch[0].result.tools, [{ name: "browser_snapshot" }]);
    assert.equal(filter.fromServer("{broken"), null);
    assert.ok(
      filter
        .fromServer('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}')
        ?.includes('"ok":true'),
    );
  });

  it("filter: a partial line waits for its newline and a line past the cap is dropped to its newline, then reading resumes", () => {
    const lines: string[] = [];
    const over: string[][] = [];
    const feed = filter.lineReader(
      10,
      (l) => lines.push(l),
      (head, tail) => over.push([head, tail]),
    );
    feed("abc");
    feed("def\n\n  \nxy");
    feed("z\n");
    assert.deepEqual(lines, ["abcdef", "xyz"]);
    feed("0123456789ABCDEF");
    feed("GHIJ\nok\n");
    feed("01234567890\nnext\n");
    // Each dropped line is reported once, whole, with its start and its end.
    assert.deepEqual(over, [
      ["0123456789ABCDEF", "0123456789ABCDEFGHIJ"],
      ["01234567890", "01234567890"],
    ]);
    assert.deepEqual(lines, ["abcdef", "xyz", "ok", "next"]);
    const edge = 512;
    const long = `{"result":${"x".repeat(5000)},"jsonrpc":"2.0","id":7}`;
    const seen: string[][] = [];
    const feedLong = filter.lineReader(
      100,
      () => {},
      (head, tail) => seen.push([head, tail]),
    );
    for (let at = 0; at < long.length; at += 700)
      feedLong(long.slice(at, at + 700));
    feedLong("\n");
    assert.deepEqual(seen, [[long.slice(0, edge), long.slice(-edge)]]);
  });

  it("filter: a server reply too large to pass on is answered for the request it answers, and never for another", () => {
    const pending = new Set<number | string>([3, 4]);
    assert.equal(
      filter.idOfOversize(
        '{"result":{"content":[',
        '..."jsonrpc":"2.0","id":4}',
        pending,
      ),
      4,
    );
    assert.equal(filter.idOfOversize('{"id":3,"result":', "...", pending), 3);
    // An id that is nobody's, and two requests waiting: not clear, so no answer is invented.
    assert.equal(filter.idOfOversize("{", '..."id":99}', pending), undefined);
    assert.equal(filter.idOfOversize("{", "...", pending), undefined);
    // One request waiting: the reply can only be its own.
    assert.equal(filter.idOfOversize("{", "...", new Set(["a"])), "a");
    assert.equal(
      filter.idOfOversize("{", '..."id":"b"}', new Set(["a", "b"])),
      "b",
    );
  });

  it("runs the filter with a reply over the cap: the request it answers gets an error, the next one still works", async () => {
    const server = path.join(dir, "big-server.js");
    fs.writeFileSync(
      server,
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let at;
  while ((at = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, at));
    buf = buf.slice(at + 1);
    if (m.method !== "tools/call") continue;
    const big = m.params.arguments.big;
    console.log(JSON.stringify({ result: { text: big ? "x".repeat(${filter.MAX_DOWN} + 10) : "small" }, jsonrpc: "2.0", id: m.id }));
  }
});
`,
    );
    const child = spawn(process.execPath, [FILTER, server], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const seen = new Map<number, any>();
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      buf += c;
      let at;
      while ((at = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, at));
        buf = buf.slice(at + 1);
        seen.set(m.id, m);
      }
    });
    const call = (id: number, big: boolean) =>
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "browser_snapshot", arguments: { big } } })}\n`,
      );
    // A limit, not a delay: a loaded runner starts the filter and its server slowly, and 10 s was not enough.
    const until = async (id: number) => {
      for (let i = 0; i < 1200 && !seen.has(id); i += 1)
        await new Promise((r) => setTimeout(r, 25));
      return seen.get(id);
    };
    call(1, true);
    const first = await until(1);
    call(2, false);
    const second = await until(2);
    child.stdin.end();
    await new Promise((r) => child.on("exit", r));
    assert.equal(first.result, undefined);
    assert.deepEqual(first.error, {
      code: -32603,
      message: "the answer was too large to pass on",
    });
    assert.deepEqual(second.result, { text: "small" });
  });

  it("every tool the pinned server lists is classified, and the two sets do not overlap", () => {
    assert.deepEqual(
      [...filter.ALLOWED].filter((n) => filter.DENIED.has(n)),
      [],
    );
    assert.equal(filter.DENIED.has("browser_run_code_unsafe"), true);
    for (const n of [...filter.ALLOWED, ...filter.DENIED])
      assert.match(n, /^browser_[a-z_]+$/);
  });

  it("--check passes when every tool the server lists is classified and fails naming one that is not", () => {
    const fake = (names: string[]) => {
      const f = path.join(dir, `server-${names.length}.js`);
      fs.writeFileSync(
        f,
        `process.stdin.on("data", (c) => { for (const l of String(c).split("\\n")) { if (!l) continue; const m = JSON.parse(l);
  if (m.method === "tools/list") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: ${JSON.stringify(names)}.map((name) => ({ name })) } })); } });`,
      );
      return spawnSync(process.execPath, [FILTER, "--check", f], {
        encoding: "utf8",
      });
    };
    assert.equal(fake([...filter.ALLOWED, ...filter.DENIED]).status, 0);
    const bad = fake(["browser_snapshot", "browser_teleport"]);
    assert.equal(bad.status, 1);
    assert.ok(bad.stderr.includes("browser_teleport"), bad.stderr);
  });

  it("holds no secret: the preview origin is the only per-pod value in its argv", () => {
    const r = run({ FACTORY_BROKER_SECRET: "hunter2", GATEWAY_TOKEN: "tok" });
    assert.equal(r.status, 0);
    assert.doesNotMatch(calls().join("\n"), /hunter2|tok\b/);
  });

  it("takes a trailing slash off the URL and keeps a port", () => {
    run({ FACTORY_PREVIEW_URL: "http://localhost:3000/" });
    assert.ok(
      calls()[0]?.includes(
        "--allowed-origins http://localhost:3000;http://localhost:*",
      ),
    );
  });

  it("reads the pod record's default hostname when no override is set", () => {
    const pod = path.join(dir, "pod.json");
    fs.writeFileSync(
      pod,
      JSON.stringify({ pod: { hostname: "dev-bob.zone.test" } }),
    );
    const r = run({ FACTORY_PREVIEW_URL: "", FACTORY_POD_FILE: pod });
    assert.equal(r.status, 0);
    assert.ok(
      calls()[0]?.includes(
        "--allowed-origins https://dev-bob.zone.test;http://localhost:*",
      ),
    );
  });

  it("exits 78 with no preview URL, and for one that could widen the origin list", () => {
    const none = run({ FACTORY_PREVIEW_URL: "" });
    assert.equal(none.status, 78);
    assert.match(none.stderr, /no pod record/);
    for (const bad of [
      "dev-alice.example.test",
      "file:///etc",
      "https://a.test;https://evil.test",
      "https://a.test/path",
      "https://a.test *",
      "https://",
    ]) {
      const r = run({ FACTORY_PREVIEW_URL: bad });
      assert.deepEqual({ bad, status: r.status }, { bad, status: 78 });
    }
    assert.deepEqual(calls(), []);
  });

  it("exits 69 when the server is not in the image", () => {
    const r = run({ FACTORY_PREVIEW_MCP_DIR: path.join(dir, "absent") });
    assert.equal(r.status, 69);
    assert.match(r.stderr, /no @playwright\/mcp/);
    assert.deepEqual(calls(), []);
  });

  it("exits 69 when Chromium is not in the image, and says it never downloads one", () => {
    fs.rmSync(path.join(browsers, "chromium-1247"), { recursive: true });
    fs.mkdirSync(path.join(browsers, "chromium_headless_shell-1247"));
    const r = run();
    assert.equal(r.status, 69);
    assert.match(r.stderr, /no Chromium under/);
    assert.match(r.stderr, /never downloads/);
    assert.deepEqual(calls(), []);
  });

  it("exits 69 when Chromium is there but not the revision @playwright/mcp pins", () => {
    const core = path.join(mcpDir, "node_modules", "playwright-core");
    fs.mkdirSync(core, { recursive: true });
    fs.writeFileSync(
      path.join(core, "browsers.json"),
      JSON.stringify({ browsers: [{ name: "chromium", revision: "9999" }] }),
    );
    const r = run();
    assert.equal(r.status, 69);
    assert.match(r.stderr, /pins Chromium revision 9999/);
    assert.deepEqual(calls(), []);
    fs.mkdirSync(path.join(browsers, "chromium-9999"));
    assert.equal(run().status, 0);
  });

  it("exits 69 when the tool filter is not in the image", () => {
    const r = run({ FACTORY_PREVIEW_FILTER: path.join(dir, "absent.js") });
    assert.equal(r.status, 69);
    assert.match(r.stderr, /no tool filter/);
    assert.deepEqual(calls(), []);
  });

  it("exits 69 when node is missing", () => {
    const r = spawnSync("/bin/sh", [SCRIPT], {
      encoding: "utf8",
      env: {
        PATH: "/nonexistent",
        FACTORY_PREVIEW_MCP_DIR: mcpDir,
        FACTORY_PREVIEW_FILTER: FILTER,
        PLAYWRIGHT_BROWSERS_PATH: browsers,
        FACTORY_PREVIEW_URL: "https://a.test",
      },
    });
    assert.equal(r.status, 69);
    assert.match(r.stderr, /node is not installed/);
  });

  it("drops every PLAYWRIGHT_MCP_* variable so the environment cannot turn on the extension or widen the origins", () => {
    run({
      PLAYWRIGHT_MCP_EXTENSION: "true",
      PLAYWRIGHT_MCP_ALLOWED_ORIGINS: "https://evil.test",
      PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS: "true",
    });
    const seen = calls().slice(1);
    assert.deepEqual(seen, ["ENV PLAYWRIGHT_BROWSERS_PATH"]);
  });

  it("uses the image's browser directory when none is set, and never installs one", () => {
    const src = fs.readFileSync(SCRIPT, "utf8");
    assert.ok(
      src.includes("${PLAYWRIGHT_BROWSERS_PATH:-/opt/factory/browsers}"),
      src,
    );
    const code = src
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.doesNotMatch(
      code,
      /\bnpx\b|\binstall\b|npm |curl |playwright-core install/,
    );
  });
});
