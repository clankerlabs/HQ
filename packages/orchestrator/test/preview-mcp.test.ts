/**
 * `factory-preview-mcp`, EXECUTED against a `node` stub on PATH: the pod's
 * headless browser server is started with the fixed posture (headless, an
 * in-memory profile, no extension, no file access, the preview origin plus
 * localhost only, idle browsers closed), it fails loud (69) when the server,
 * the filter or the browser is not in the image and never downloads one, and
 * nothing in its environment can widen it. images/lib/preview-filter.js (the
 * fail-closed tool allow-list) is tested directly and as a child process.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BIN = path.resolve(__dirname, "../../../images/bin");
const SCRIPT = path.join(BIN, "factory-preview-mcp");
const FILTER = path.resolve(__dirname, "../../../images/lib/preview-filter.js");
const filter = require(FILTER) as {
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-mcp-"));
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
    expect({ status: r.status, stderr: r.stderr }).toEqual({
      status: 0,
      stderr: "",
    });
    const [line] = calls();
    expect(line).toBe(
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
      expect(line).not.toContain(never);
    expect(fs.statSync(out).mode & 0o777).toBe(0o700);
  });

  it.each(["2025-11-25", "2025-06-18"])(
    "runs the server behind the tool filter, as the entry point of the same node (revision %s)",
    async (revision) => {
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
      expect(
        list.result.tools.map((t: { name: string }) => t.name).sort(),
      ).toEqual([...filter.ALLOWED].sort());
      expect(blocked.error).toEqual({
        code: -32602,
        message: "Unknown tool: browser_run_code_unsafe",
      });
      expect(blocked.result).toBeUndefined();
      expect(allowed.result).toEqual({
        ran: "browser_navigate",
        argv: ["--headless"],
      });
      // A line that cannot be read has no id to answer. From `2025-11-25` an error may have none, and
      // never `id: null`; before it there is no valid answer, so there is none.
      expect(ping.result).toEqual({});
      const unread = lines.filter((l) => !("id" in l));
      expect(lines.filter((l) => l.id === null)).toEqual([]);
      expect(unread.map((l) => l.error.code)).toEqual(
        revision === "2025-11-25" ? [-32700] : [],
      );
      expect(code).toBe(0);
    },
  );

  it("filter: only an allow-listed tool reaches the server, in a single frame or a batch; anything it cannot read stays out", () => {
    const call = (id: number, name: unknown) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name },
    });
    const one = filter.fromClient(JSON.stringify(call(1, "browser_click")));
    expect(one.forward.map((f) => JSON.parse(f).id)).toEqual([1]);
    expect(one.reply).toEqual([]);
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
      expect({ name, forward: r.forward }).toEqual({ name, forward: [] });
      expect(JSON.parse(r.reply[0]!).error).toEqual({
        code: -32602,
        message: `Unknown tool: ${String(name)}`,
      });
    }
    const noParams = filter.fromClient(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call" }),
    );
    expect(noParams.forward).toEqual([]);
    const note = filter.fromClient(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "browser_drag" },
      }),
    );
    expect(note).toEqual({ forward: [], reply: [], unread: [] });
    const batch = filter.fromClient(
      JSON.stringify([
        call(4, "browser_run_code_unsafe"),
        call(5, "browser_snapshot"),
        9,
        null,
      ]),
    );
    expect(batch.forward).toHaveLength(1);
    expect(
      JSON.parse(batch.forward[0]!).map((m: { id: number }) => m.id),
    ).toEqual([5]);
    expect(batch.reply.map((r) => JSON.parse(r).error.code)).toEqual([-32602]);
    expect(batch.unread.map((u) => u.code)).toEqual([-32600, -32600]);
    for (const bad of ["{", "", "nope", '{"a":']) {
      const r = filter.fromClient(bad);
      expect({ bad, forward: r.forward, reply: r.reply }).toEqual({
        bad,
        forward: [],
        reply: [],
      });
      expect(r.unread).toEqual([{ code: -32700, message: "parse error" }]);
    }
    // An id that is not a request id (null, a fraction, a boolean) cannot be answered: no `id: null`.
    for (const id of [null, 1.5, true, {}]) {
      const r = filter.fromClient(
        JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }),
      );
      expect({ id, forward: r.forward, reply: r.reply }).toEqual({
        id,
        forward: [],
        reply: [],
      });
      expect(r.unread).toHaveLength(1);
    }
    expect(
      filter.fromClient(
        JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" }),
      ).forward,
    ).toHaveLength(1);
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
      expect(out.result.tools).toEqual([{ name: "browser_snapshot" }]);
    }
    const batch = JSON.parse(filter.fromServer(`[${list(1)}]`) as string);
    expect(batch[0].result.tools).toEqual([{ name: "browser_snapshot" }]);
    expect(filter.fromServer("{broken")).toBeNull();
    expect(
      filter.fromServer('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'),
    ).toContain('"ok":true');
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
    expect(lines).toEqual(["abcdef", "xyz"]);
    feed("0123456789ABCDEF");
    feed("GHIJ\nok\n");
    feed("01234567890\nnext\n");
    // Each dropped line is reported once, whole, with its start and its end.
    expect(over).toEqual([
      ["0123456789ABCDEF", "0123456789ABCDEFGHIJ"],
      ["01234567890", "01234567890"],
    ]);
    expect(lines).toEqual(["abcdef", "xyz", "ok", "next"]);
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
    expect(seen).toEqual([[long.slice(0, edge), long.slice(-edge)]]);
  });

  it("filter: a server reply too large to pass on is answered for the request it answers, and never for another", () => {
    const pending = new Set<number | string>([3, 4]);
    expect(
      filter.idOfOversize(
        '{"result":{"content":[',
        '..."jsonrpc":"2.0","id":4}',
        pending,
      ),
    ).toBe(4);
    expect(filter.idOfOversize('{"id":3,"result":', "...", pending)).toBe(3);
    // An id that is nobody's, and two requests waiting: not clear, so no answer is invented.
    expect(filter.idOfOversize("{", '..."id":99}', pending)).toBeUndefined();
    expect(filter.idOfOversize("{", "...", pending)).toBeUndefined();
    // One request waiting: the reply can only be its own.
    expect(filter.idOfOversize("{", "...", new Set(["a"]))).toBe("a");
    expect(filter.idOfOversize("{", '..."id":"b"}', new Set(["a", "b"]))).toBe(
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
    expect(first.result).toBeUndefined();
    expect(first.error).toEqual({
      code: -32603,
      message: "the answer was too large to pass on",
    });
    expect(second.result).toEqual({ text: "small" });
  });

  it("every tool the pinned server lists is classified, and the two sets do not overlap", () => {
    expect([...filter.ALLOWED].filter((n) => filter.DENIED.has(n))).toEqual([]);
    expect(filter.DENIED.has("browser_run_code_unsafe")).toBe(true);
    for (const n of [...filter.ALLOWED, ...filter.DENIED])
      expect(n).toMatch(/^browser_[a-z_]+$/);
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
    expect(fake([...filter.ALLOWED, ...filter.DENIED]).status).toBe(0);
    const bad = fake(["browser_snapshot", "browser_teleport"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("browser_teleport");
  });

  it("holds no secret: the preview origin is the only per-pod value in its argv", () => {
    const r = run({ FACTORY_BROKER_SECRET: "hunter2", GATEWAY_TOKEN: "tok" });
    expect(r.status).toBe(0);
    expect(calls().join("\n")).not.toMatch(/hunter2|tok\b/);
  });

  it("takes a trailing slash off the URL and keeps a port", () => {
    run({ FACTORY_PREVIEW_URL: "http://localhost:3000/" });
    expect(calls()[0]).toContain(
      "--allowed-origins http://localhost:3000;http://localhost:*",
    );
  });

  it("reads the pod record's default hostname when no override is set", () => {
    const pod = path.join(dir, "pod.json");
    fs.writeFileSync(
      pod,
      JSON.stringify({ pod: { hostname: "dev-bob.zone.test" } }),
    );
    const r = run({ FACTORY_PREVIEW_URL: "", FACTORY_POD_FILE: pod });
    expect(r.status).toBe(0);
    expect(calls()[0]).toContain(
      "--allowed-origins https://dev-bob.zone.test;http://localhost:*",
    );
  });

  it("exits 78 with no preview URL, and for one that could widen the origin list", () => {
    const none = run({ FACTORY_PREVIEW_URL: "" });
    expect(none.status).toBe(78);
    expect(none.stderr).toMatch(/no pod record/);
    for (const bad of [
      "dev-alice.example.test",
      "file:///etc",
      "https://a.test;https://evil.test",
      "https://a.test/path",
      "https://a.test *",
      "https://",
    ]) {
      const r = run({ FACTORY_PREVIEW_URL: bad });
      expect({ bad, status: r.status }).toEqual({ bad, status: 78 });
    }
    expect(calls()).toEqual([]);
  });

  it("exits 69 when the server is not in the image", () => {
    const r = run({ FACTORY_PREVIEW_MCP_DIR: path.join(dir, "absent") });
    expect(r.status).toBe(69);
    expect(r.stderr).toMatch(/no @playwright\/mcp/);
    expect(calls()).toEqual([]);
  });

  it("exits 69 when Chromium is not in the image, and says it never downloads one", () => {
    fs.rmSync(path.join(browsers, "chromium-1247"), { recursive: true });
    fs.mkdirSync(path.join(browsers, "chromium_headless_shell-1247"));
    const r = run();
    expect(r.status).toBe(69);
    expect(r.stderr).toMatch(/no Chromium under/);
    expect(r.stderr).toMatch(/never downloads/);
    expect(calls()).toEqual([]);
  });

  it("exits 69 when Chromium is there but not the revision @playwright/mcp pins", () => {
    const core = path.join(mcpDir, "node_modules", "playwright-core");
    fs.mkdirSync(core, { recursive: true });
    fs.writeFileSync(
      path.join(core, "browsers.json"),
      JSON.stringify({ browsers: [{ name: "chromium", revision: "9999" }] }),
    );
    const r = run();
    expect(r.status).toBe(69);
    expect(r.stderr).toMatch(/pins Chromium revision 9999/);
    expect(calls()).toEqual([]);
    fs.mkdirSync(path.join(browsers, "chromium-9999"));
    expect(run().status).toBe(0);
  });

  it("exits 69 when the tool filter is not in the image", () => {
    const r = run({ FACTORY_PREVIEW_FILTER: path.join(dir, "absent.js") });
    expect(r.status).toBe(69);
    expect(r.stderr).toMatch(/no tool filter/);
    expect(calls()).toEqual([]);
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
    expect(r.status).toBe(69);
    expect(r.stderr).toMatch(/node is not installed/);
  });

  it("drops every PLAYWRIGHT_MCP_* variable so the environment cannot turn on the extension or widen the origins", () => {
    run({
      PLAYWRIGHT_MCP_EXTENSION: "true",
      PLAYWRIGHT_MCP_ALLOWED_ORIGINS: "https://evil.test",
      PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS: "true",
    });
    const seen = calls().slice(1);
    expect(seen).toEqual(["ENV PLAYWRIGHT_BROWSERS_PATH"]);
  });

  it("uses the image's browser directory when none is set, and never installs one", () => {
    const src = fs.readFileSync(SCRIPT, "utf8");
    expect(src).toContain("${PLAYWRIGHT_BROWSERS_PATH:-/opt/factory/browsers}");
    const code = src
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    expect(code).not.toMatch(
      /\bnpx\b|\binstall\b|npm |curl |playwright-core install/,
    );
  });
});
