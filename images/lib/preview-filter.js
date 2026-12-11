#!/usr/bin/env node
"use strict";
// A stdio filter between an MCP client and @playwright/mcp (factory-preview-mcp).
// The server's own flags cannot remove a tool, so this does: tools/list shows
// only ALLOWED, a tools/call for anything else is refused, and a frame it
// cannot read is never forwarded (fail closed).
//   preview-filter.js <server-entry.js> [server args...]   run the filter
//   preview-filter.js --check <server-entry.js>            exit 1 when the server
//     has a tool this file classifies as neither allowed nor denied (the image
//     build runs it, so a server bump cannot slip a new tool in unreviewed)

const { spawn } = require("node:child_process");

// What the agent needs to look at a page and drive it. Left out on purpose:
// browser_run_code_unsafe (runs code in the server process: any origin, the
// pod's files), browser_file_upload and browser_drop (read pod files into a
// page), browser_drag and browser_emulate_media (nothing a look needs).
const ALLOWED = new Set([
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_console_messages",
  "browser_network_requests",
  "browser_network_request",
  "browser_navigate",
  "browser_navigate_back",
  "browser_click",
  "browser_hover",
  "browser_type",
  "browser_press_key",
  "browser_fill_form",
  "browser_select_option",
  "browser_wait_for",
  "browser_tabs",
  "browser_resize",
  "browser_find",
  "browser_handle_dialog",
  "browser_evaluate",
  "browser_close",
]);
const DENIED = new Set([
  "browser_run_code_unsafe",
  "browser_file_upload",
  "browser_drop",
  "browser_drag",
  "browser_emulate_media",
]);

const MAX_UP = 1 << 20; // a client request: a few KiB
const MAX_DOWN = 32 << 20; // a server reply: a base64 screenshot

// The revision from which an error may leave `id` out when the request's id could not be read. Before
// it an error needs an id, so a request with none to read is not answered.
const ERROR_WITHOUT_ID_SINCE = "2025-11-25";

// A request id is a string or a whole number; null and anything else is not one.
const isRequestId = (v) => typeof v === "string" || Number.isInteger(v);

// An error answer. With no id (undefined) the line has none, which is a valid error from `2025-11-25` on
// and never `id: null`, which no revision allows.
const rpcError = (id, code, message) =>
  JSON.stringify({
    jsonrpc: "2.0",
    ...(id === undefined ? {} : { id }),
    error: { code, message },
  });

// One client frame -> { forward: [frames for the server], reply: [frames for the client],
// unread: [{ code, message }] for what could not be answered with an id }. A tool the filter does not
// allow is answered as an unknown tool (-32602), which is what a tool the server does not have gets.
function fromClient(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return {
      forward: [],
      reply: [],
      unread: [{ code: -32700, message: "parse error" }],
    };
  }
  const batch = Array.isArray(msg);
  const forward = [];
  const reply = [];
  const unread = [];
  for (const one of batch ? msg : [msg]) {
    if (one === null || typeof one !== "object" || Array.isArray(one)) {
      unread.push({ code: -32600, message: "invalid request" });
      continue;
    }
    if (one.id !== undefined && !isRequestId(one.id)) {
      unread.push({ code: -32600, message: "invalid request" });
      continue;
    }
    if (one.method === "tools/call") {
      const name = one.params && one.params.name;
      if (typeof name !== "string" || !ALLOWED.has(name)) {
        if (one.id !== undefined)
          reply.push(rpcError(one.id, -32602, `Unknown tool: ${String(name)}`));
        continue;
      }
    }
    forward.push(one);
  }
  const out = batch
    ? forward.length
      ? [JSON.stringify(forward)]
      : []
    : forward.map((f) => JSON.stringify(f));
  return { forward: out, reply, unread };
}

// The ids of the requests in a forwarded frame (a notification has none).
function requestIds(frame) {
  let msg;
  try {
    msg = JSON.parse(frame);
  } catch {
    return [];
  }
  return (Array.isArray(msg) ? msg : [msg])
    .filter((m) => m && typeof m.method === "string" && isRequestId(m.id))
    .map((m) => m.id);
}

// The id an oversized server line most likely answers: the one of `pending` that it names near its start
// or end (the server writes its id there), else the only one waiting. undefined when it is not clear.
function idOfOversize(head, tail, pending) {
  const found = (text, last) => {
    const all = [...text.matchAll(/"id"\s*:\s*(-?\d+|"(?:[^"\\]|\\.)*")/g)].map(
      (m) => JSON.parse(m[1]),
    );
    return last ? all.reverse() : all;
  };
  for (const id of [...found(tail, true), ...found(head, false)])
    if (pending.has(id)) return id;
  return pending.size === 1 ? [...pending][0] : undefined;
}

// One server frame -> the frame to send on, or null to drop it. `seen` (optional) gets the id of each
// answer and the revision the server agreed to at initialize.
function fromServer(line, seen) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  for (const one of Array.isArray(msg) ? msg : [msg]) {
    if (seen && one && typeof one === "object") {
      if (isRequestId(one.id) && (one.result || one.error))
        seen.answered?.(one.id);
      if (one.result && typeof one.result.protocolVersion === "string")
        seen.revision?.(one.result.protocolVersion);
    }
    if (one && one.result && Array.isArray(one.result.tools)) {
      one.result.tools = one.result.tools.filter(
        (t) => t && ALLOWED.has(String(t.name)),
      );
    }
  }
  return JSON.stringify(msg);
}

// How much of the start and the end of a discarded line is kept to tell whose answer it was.
const EDGE = 512;

// Split a stream into lines; a line past `max` is discarded to its newline and reported with its first
// and last EDGE characters, once the line has ended.
function lineReader(max, onLine, onOversize) {
  let buf = "";
  let skipping = false;
  let head = "";
  let tail = "";
  return (chunk) => {
    buf += chunk;
    let at;
    while ((at = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      if (skipping) {
        skipping = false;
        onOversize(head, (tail + line).slice(-EDGE));
      } else if (line.length > max)
        onOversize(line.slice(0, EDGE), line.slice(-EDGE));
      else if (line.trim()) onLine(line);
    }
    if (buf.length > max) {
      if (!skipping) {
        head = buf.slice(0, EDGE);
        tail = "";
      }
      tail = (tail + buf).slice(-EDGE);
      buf = "";
      skipping = true;
    }
  };
}

function check(entry) {
  const child = spawn(process.execPath, [entry, "--headless", "--isolated"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const send = (m) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  let buf = "";
  const timer = setTimeout(() => {
    console.error("preview-filter: the server did not list its tools");
    process.exit(1);
  }, 30000);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (const line of buf.split("\n").slice(0, -1)) {
      const m = JSON.parse(line);
      if (m.id !== 2) continue;
      const unknown = m.result.tools
        .map((t) => t.name)
        .filter((n) => !ALLOWED.has(n) && !DENIED.has(n));
      clearTimeout(timer);
      child.kill();
      if (unknown.length)
        console.error(
          `preview-filter: unclassified tools: ${unknown.join(", ")}`,
        );
      process.exit(unknown.length ? 1 : 0);
    }
    buf = buf.slice(buf.lastIndexOf("\n") + 1);
  });
  send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "check", version: "1" },
    },
  });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
}

function main() {
  if (process.argv[2] === "--check") return check(process.argv[3]);
  const [entry, ...args] = process.argv.slice(2);
  const child = spawn(process.execPath, [entry, ...args], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const toClient = (frame) => process.stdout.write(`${frame}\n`);
  // The revision the server agreed to at initialize, and the requests forwarded and not yet answered.
  let revision = null;
  const pending = new Set();
  // What cannot be answered with an id: an error with none from `2025-11-25` on, else only the log.
  const unanswered = (code, message) => {
    if (revision !== null && revision >= ERROR_WITHOUT_ID_SINCE)
      toClient(rpcError(undefined, code, message));
    else
      console.error(
        `preview-filter: ${message}: not answered, the request's id could not be read`,
      );
  };
  const up = lineReader(
    MAX_UP,
    (line) => {
      const { forward, reply, unread } = fromClient(line);
      for (const f of forward) {
        for (const id of requestIds(f)) pending.add(id);
        child.stdin.write(`${f}\n`);
      }
      for (const r of reply) toClient(r);
      for (const u of unread) unanswered(u.code, u.message);
    },
    () => unanswered(-32600, "request too large"),
  );
  const seen = {
    answered: (id) => pending.delete(id),
    revision: (v) => {
      revision = v;
    },
  };
  const down = lineReader(
    MAX_DOWN,
    (line) => {
      const frame = fromServer(line, seen);
      if (frame !== null) toClient(frame);
    },
    // An answer too large to pass on is replaced by an error for the request it answers, so that
    // request does not wait for ever.
    (head, tail) => {
      const id = idOfOversize(head, tail, pending);
      if (id === undefined)
        return console.error(
          "preview-filter: a server reply was too large and is dropped",
        );
      pending.delete(id);
      toClient(rpcError(id, -32603, "the answer was too large to pass on"));
    },
  );
  process.stdin.setEncoding("utf8");
  child.stdout.setEncoding("utf8");
  process.stdin.on("data", up);
  process.stdin.on("end", () => child.stdin.end());
  child.stdout.on("data", down);
  child.on("exit", (code, sig) =>
    process.exit(code === null ? (sig ? 1 : 0) : code),
  );
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(sig, () => child.kill(sig));
}

if (require.main === module) main();
module.exports = {
  ALLOWED,
  DENIED,
  fromClient,
  fromServer,
  idOfOversize,
  lineReader,
  MAX_UP,
  MAX_DOWN,
};
