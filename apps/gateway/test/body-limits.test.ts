// Request bodies are bounded on every route that reads one, before anything parses them:
//   - the JSON routes (sign-in, tokens, workspaces, connections, workflows) share one limit in the
//     server's entry point (test/signin-hardening.test.ts drives it through three of them);
//   - a request to a board has its own, because it carries a file (`BOARD_BODY_MAX_BYTES`);
//   - an incoming hook has 16 KB (test/hooks.test.ts);
//   - a WebSocket message has the JSON limit.
// The last test reads the source: a file that reads a body and is not named here fails it, so a new
// reader has to say which limit holds it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { projectRoot, testServer, wsClient } from "./helpers.ts";
import { call } from "./two-hqs-kit.ts";

const WS = "bodies";
let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

/**
 * Sends `bytes` of body in small pieces and stops writing the moment an answer starts: a server that
 * answers 413 and closes under megabytes still in flight resets the connection and would take the
 * answer with it, so the answer is read as it comes.
 */
function sendOver(
  method: string,
  p: string,
  bytes: number,
  { token = "alice", declare = true } = {},
) {
  return new Promise<{ status: number | undefined; body: string }>(
    (resolve, reject) => {
      const u = new URL(srv.url + p);
      let answered = false;
      let failTimer: ReturnType<typeof setTimeout> | null = null;
      const req = http.request({
        host: u.hostname,
        port: u.port,
        path: u.pathname,
        method,
        agent: false,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          ...(declare ? { "content-length": String(bytes) } : {}),
        },
      });
      req.on("response", (res) => {
        answered = true;
        clearTimeout(failTimer!);
        let text = "";
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve({ status: res.statusCode, body: text });
        };
        res.setEncoding("utf8");
        res.on("data", (d) => (text += d));
        res.on("end", finish);
        res.on("close", finish);
        res.on("error", finish);
      });
      req.on("error", (e) => {
        if (answered) return;
        clearTimeout(failTimer!);
        failTimer = setTimeout(() => reject(e), 1500);
      });
      (async () => {
        const piece = Buffer.alloc(16384, "a");
        for (let sent = 0; sent < bytes && !answered; sent += piece.length) {
          await new Promise<void>((ok) =>
            req.write(
              piece.subarray(0, Math.min(piece.length, bytes - sent)),
              () => ok(),
            ),
          );
          await new Promise((ok) => setTimeout(ok, 2));
        }
        if (!answered) req.end();
      })().catch(() => {});
    },
  );
}

const json = (method: string, p: string, body: unknown, token = "alice") =>
  call(srv.url, token, method, p, body);

test("a request to a board over its limit is 413 in the protocol's own error shape, declared or not", async () => {
  assert.equal((await json("POST", "/b", { name: WS })).status, 201);
  for (const declare of [true, false]) {
    const r = await sendOver("POST", `/b/${WS}/messages`, 9 * 1024 * 1024, {
      declare,
    });
    assert.equal(r.status, 413, `declared: ${declare}`);
    assert.equal(JSON.parse(r.body).error.code, "too_large");
  }
  // The frontends of a board are this server's own routes, and take less.
  const frontend = await sendOver(
    "POST",
    `/b/${WS}/x/frontends`,
    9 * 1024 * 1024,
  );
  assert.equal(frontend.status, 413);
  // A board's own routes are bounded the same way as the ones that make one.
  const made = await sendOver("POST", "/b", 9 * 1024 * 1024);
  assert.equal(made.status, 413);
});

test("a request to a board under its limit still goes through", async () => {
  const posted = await json("POST", `/b/${WS}/messages`, {
    channel: "dev",
    text: "a short message",
  });
  assert.equal(posted.status, 201, JSON.stringify(posted.data));
  // A body of several hundred kilobytes (a long message with its envelope) is under the limit: the board answers, not the gateway.
  const long = await json("POST", `/b/${WS}/messages`, {
    channel: "dev",
    text: "x".repeat(10_000),
  });
  assert.equal(long.status, 201, JSON.stringify(long.data));
});

test("a WebSocket message over the JSON limit is refused before it is parsed; a small one is answered", async () => {
  const ws = wsClient(srv.url, "wsbig", { agent: "alice.pod" });
  await ws.opened;
  ws.send({ type: "ping" });
  await ws.next((f) => f.kind === "pong");
  ws.send(
    JSON.stringify({
      type: "hello",
      agent: "alice.pod",
      pad: "p".repeat(3 * 1024 * 1024),
    }),
  );
  const refused = await ws.next(
    (f) => f.kind === "error" && f.code === "too_large",
    10000,
  );
  assert.match(refused.error, /at most/);
  ws.send({ type: "ping" });
  await ws.next(
    (f) =>
      f.kind === "pong" && ws.frames.indexOf(f) > ws.frames.indexOf(refused),
  );
  ws.close();
});

// Every file of the server that reads a request's body, and what bounds it. A file not listed is a new
// reader: it needs a limit, then a line here.
const ENTRY = "the entry point's limit (index.ts, `boundedBody`)";
const READERS = {
  "auth/routes.ts": ENTRY,
  "auth/web-sign-in.ts": ENTRY,
  "board/frontends.ts": "FRONTEND_BODY_MAX_BYTES",
  "board/routes.ts": "BOARD_BODY_MAX_BYTES, before each read",
  "connect/addresses.ts": ENTRY,
  "connect/routes.ts": ENTRY,
  "integrations/routes.ts": `${ENTRY}, and a smaller one for each kind of call`,
  "push/routes.ts": ENTRY,
  "shares/routes.ts": "bounded by board/routes.ts, which hands it the request",
  "shared/body.ts": "it is the limit: it reads no further than it allows",
  "tools/routes.ts": ENTRY,
  "tools/sign-in.ts": ENTRY,
  "workspace/hook-route.ts": "BODY_MAX_BYTES of its own",
  "workspace/object.ts": ENTRY,
};
const READS =
  /\b(?:request|bounded)\.(?:json|text|formData|arrayBuffer|blob)\(|\brequest\.body\b|\bread(?:Json|Object)\((?:await bounded\()?(?:request|bounded)\b/;

test("every file that reads a request body is bounded, and a new one has to say how", () => {
  const src = path.join(projectRoot, "src");
  // On one line, so that where the formatter breaks a line does not matter.
  const source = (file: string) =>
    readFileSync(path.join(src, file), "utf8").replace(/\s+/g, " ");
  const readers = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.startsWith("server/") &&
        READS.test(source(file)),
    )
    .sort();
  assert.deepEqual(readers, Object.keys(READERS).sort());
  const entry = source("index.ts");
  assert.match(
    entry,
    /BOUNDS_ITS_OWN\.test\(url\.pathname\) \? request : await boundedBody\(request\)/,
    "the entry point bounds every route but those",
  );
  assert.match(
    source("board/call.ts"),
    /boundedBody\(request, BOARD_BODY_MAX_BYTES\)/,
    "a board request is bounded where it is forwarded",
  );
  assert.match(
    source("workspace/hook-route.ts"),
    /readBounded\(request\.body, BODY_MAX_BYTES\)/,
    "the hook ingress counts what it reads",
  );
});
