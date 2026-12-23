// The Redis REST endpoint of a sandbox that has no container runtime: the part of Upstash's REST
// protocol that `@upstash/redis` speaks, in front of the Redis on loopback. Where a daemon runs, the
// sandbox uses the image a pod uses (serverless-redis-http) instead of this.
//
//   POST /            ["SET","k","v"]          -> {"result":"OK"}            (400 {"error":...})
//   POST /pipeline    [["GET","k"],...]        -> [{"result":...},...]
//   POST /multi-exec  [["INCR","k"],...]       -> [{"result":...},...]      (one transaction)
//
// `Upstash-Encoding: base64` answers every string in base64 (never "OK"), as Upstash does. One Redis
// connection per request, so a transaction or a blocking command holds only its own. It listens on
// loopback and asks for the token in SRH_TOKEN. No dependency: it is copied out of the setup script.
import { createServer } from "node:http";
import { connect } from "node:net";

const PORT = Number(process.env.SRH_PORT || 8079);
const REDIS_PORT = Number(process.env.REDIS_PORT || 6379);
const TOKEN = process.env.SRH_TOKEN;
const MAX_BODY = 10 * 1024 * 1024;

if (!TOKEN) {
  process.stderr.write("redis-rest: SRH_TOKEN is not set\n");
  process.exit(1);
}

/** A command as RESP: an array of bulk strings. */
function encode(args) {
  const parts = [`*${args.length}\r\n`];
  for (const a of args) {
    const s = typeof a === "string" ? a : JSON.stringify(a);
    parts.push(`$${Buffer.byteLength(s)}\r\n${s}\r\n`);
  }
  return parts.join("");
}

/** One reply at `at`: `[value, next]`, or null when the bytes are not all there yet. */
function decode(buf, at) {
  const end = buf.indexOf("\r\n", at);
  if (end < 0) return null;
  const type = String.fromCharCode(buf[at]);
  const line = buf.toString("utf8", at + 1, end);
  const next = end + 2;
  if (type === "+") return [{ simple: line }, next];
  if (type === "-") return [{ error: line }, next];
  if (type === ":") return [Number(line), next];
  const n = Number(line);
  if (type === "$") {
    if (n < 0) return [null, next];
    if (buf.length < next + n + 2) return null;
    return [buf.subarray(next, next + n), next + n + 2];
  }
  if (type === "*") {
    if (n < 0) return [null, next];
    const items = [];
    let p = next;
    for (let i = 0; i < n; i += 1) {
      const got = p < buf.length ? decode(buf, p) : null;
      if (!got) return null;
      items.push(got[0]);
      p = got[1];
    }
    return [items, p];
  }
  throw new Error(`redis answered with ${JSON.stringify(type)}`);
}

/** Send `commands` on one connection and resolve with one reply each. */
function redis(commands) {
  return new Promise((resolve, reject) => {
    const socket = connect(REDIS_PORT, "127.0.0.1");
    const replies = [];
    let buf = Buffer.alloc(0);
    socket.on("connect", () => socket.write(commands.map(encode).join("")));
    socket.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      let at = 0;
      while (at < buf.length) {
        const got = decode(buf, at);
        if (!got) break;
        replies.push(got[0]);
        at = got[1];
      }
      buf = buf.subarray(at);
      if (replies.length >= commands.length) {
        socket.end();
        resolve(replies);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => {
      if (replies.length < commands.length)
        reject(new Error("redis closed the connection"));
    });
  });
}

const isError = (reply) =>
  reply !== null &&
  typeof reply === "object" &&
  !Array.isArray(reply) &&
  !Buffer.isBuffer(reply) &&
  "error" in reply;

/** A reply as the JSON value Upstash answers with. */
function value(reply, base64) {
  const text = (b) => b.toString(base64 ? "base64" : "utf8");
  if (Buffer.isBuffer(reply)) return text(reply);
  if (Array.isArray(reply)) return reply.map((r) => value(r, base64));
  if (isError(reply)) return reply.error;
  if (reply !== null && typeof reply === "object")
    return reply.simple === "OK" ? "OK" : text(Buffer.from(reply.simple));
  return reply;
}

const outcome = (reply, base64) =>
  isError(reply) ? { error: reply.error } : { result: value(reply, base64) };

const isCommand = (c) => Array.isArray(c) && c.length > 0;

async function answer(path, body, base64) {
  if (path === "/") {
    if (!isCommand(body))
      return [400, { error: "ERR a command is a non-empty array" }];
    const [reply] = await redis([body]);
    return [isError(reply) ? 400 : 200, outcome(reply, base64)];
  }
  if (path !== "/pipeline" && path !== "/multi-exec")
    return [404, { error: "ERR no such endpoint" }];
  if (!Array.isArray(body) || !body.every(isCommand))
    return [400, { error: "ERR a pipeline is an array of commands" }];
  if (body.length === 0) return [200, []];
  if (path === "/pipeline")
    return [200, (await redis(body)).map((r) => outcome(r, base64))];
  const replies = await redis([["MULTI"], ...body, ["EXEC"]]);
  const exec = replies.at(-1);
  if (!Array.isArray(exec)) {
    const refused = replies.find(isError);
    return [
      400,
      { error: refused?.error ?? "ERR the transaction was discarded" },
    ];
  }
  return [200, exec.map((r) => outcome(r, base64))];
}

createServer((req, res) => {
  const send = (status, json) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(json));
  };
  const url = new URL(req.url ?? "/", "http://localhost");
  const given =
    req.headers.authorization?.replace(/^Bearer\s+/i, "") ??
    url.searchParams.get("_token");
  if (given !== TOKEN) return send(401, { error: "Unauthorized" });
  const chunks = [];
  let size = 0;
  req.on("data", (d) => {
    size += d.length;
    if (size > MAX_BODY) req.destroy();
    else chunks.push(d);
  });
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return send(400, { error: "ERR the body is not JSON" });
    }
    const base64 = req.headers["upstash-encoding"] === "base64";
    answer(url.pathname, body, base64).then(
      ([status, json]) => send(status, json),
      (e) => send(500, { error: `ERR ${e.message}` }),
    );
  });
}).listen(PORT, "127.0.0.1");
