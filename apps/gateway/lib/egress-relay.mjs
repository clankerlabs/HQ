// The gateway's outbound requests through the machine's own proxy (a company network, a coding agent's
// sandbox), which `HTTPS_PROXY` names the standard way.
//
// workerd dials the internet itself and has no proxy setting: a gateway whose only way out is a proxy
// would fail every call to GitHub. So, with a proxy named, the server's outbound service is this
// relay instead (lib/serve.mjs, `egress`): workerd sends it each request as a plain HTTP request whose
// request line carries the absolute URL (`POST https://api.github.com/... HTTP/1.1`, workerd's
// `http = (style = proxy)`), on a unix socket of the data folder; the relay opens a CONNECT tunnel
// through the proxy, speaks TLS to the real host inside it (the system's roots, and the machine's CA
// where `NODE_EXTRA_CA_CERTS` names it) and streams the request and the answer.
//
// What it does not do, so that a mistake is a refusal and never a direct connection:
//   - it never dials the internet itself: a proxy that is not an `http://` or `https://` URL (a SOCKS
//     one) is refused at start, and a tunnel that fails is a 502 naming the host;
//   - it refuses what workerd's `allow = ["public"]` refuses where the relay can tell, a request whose
//     host is `localhost` or a literal loopback, private or link-local address (unless the server
//     allows the local network, the test double of lib/serve.mjs), because the proxy resolves every
//     other name, and what a name resolves to is the machine's proxy's to decide;
//   - it carries no WebSocket upgrade.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { rmSync } from "node:fs";

const PROXY_SCHEMES = ["http:", "https:"];

/** The proxy URL as the relay takes it, or a refusal that never prints the URL (it may carry a password). */
export function parseProxy(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("HTTPS_PROXY is not a URL");
  }
  if (!PROXY_SCHEMES.includes(url.protocol)) throw new Error(`HTTPS_PROXY is a ${url.protocol.slice(0, -1)} proxy: the gateway takes http:// or https:// proxies only`);
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  const auth = url.username ? `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}` : null;
  return { tls: url.protocol === "https:", host: url.hostname.replace(/^\[|\]$/g, ""), port, auth };
}

/** Does `NO_PROXY` (a comma list of names, `.suffix`, `*.suffix`, `*`) name this host? */
export function bypassesProxy(noProxy, host) {
  const h = host.toLowerCase();
  for (const raw of String(noProxy || "").split(",")) {
    const e = raw.trim().toLowerCase().replace(/:\d+$/, "");
    if (!e) continue;
    if (e === "*" || e === h) return true;
    const suffix = e.replace(/^\*/, "");
    if (suffix.startsWith(".") && (h.endsWith(suffix) || h === suffix.slice(1))) return true;
  }
  return false;
}

/** Is this host `localhost` or a literal loopback, private, link-local or unspecified address? */
export function isLocalTarget(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (net.isIPv6(h)) return h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^::ffff:/.test(h);
  if (!net.isIPv4(h)) return false;
  const [a, b] = h.split(".").map(Number);
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

const hopHeaders = new Set(["connection", "proxy-connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authorization"]);

function forwardedHeaders(headers, host) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (!hopHeaders.has(k.toLowerCase()) && k.toLowerCase() !== "host") out[k] = v;
  out.host = host;
  return out;
}

// A CONNECT tunnel to host:port through the proxy; resolves with the proxy's socket, already past the 200.
function tunnel(proxy, host, port) {
  return new Promise((resolve, reject) => {
    const headers = { host: `${host}:${port}` };
    if (proxy.auth) headers["proxy-authorization"] = proxy.auth;
    const connectOptions = { host: proxy.host, port: proxy.port, method: "CONNECT", path: `${host}:${port}`, headers };
    const req = (proxy.tls ? https : http).request(connectOptions);
    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`the proxy refused the tunnel to ${host}:${port} (${res.statusCode})`));
      } else resolve(socket);
    });
    req.once("error", (e) => reject(new Error(`the proxy could not be reached for ${host}:${port} (${e.code ?? e.message})`)));
    req.end();
  });
}

// A TLS connection to host:port, through the proxy's tunnel unless NO_PROXY names the host; resolves once
// the handshake is done. The error listener stays, so a later reset is never an unhandled one.
async function connectTls(proxy, host, port, direct) {
  const socket = direct ? net.connect(port, host) : await tunnel(proxy, host, port);
  return new Promise((resolve, reject) => {
    const secureSocket = tls.connect({ socket, servername: net.isIP(host) ? undefined : host });
    const fail = (e) => reject(Object.assign(new Error(`TLS to ${host}: ${e.message}`), { code: e.code }));
    secureSocket.on("error", fail);
    secureSocket.once("close", () => fail({ message: "the connection closed during the handshake", code: "ECONNRESET" }));
    secureSocket.once("secureConnect", () => resolve(secureSocket));
  });
}

/**
 * Starts the relay on a unix socket. `proxy` is HTTPS_PROXY's value; `noProxy` NO_PROXY's.
 * Returns `{ server, close }`; a failure to listen is the caller's (it is an `error` event on `server`).
 */
export function startEgressRelay({ socketPath, proxy: proxyUrl, noProxy = "", allowLocal = false, log = console.error }) {
  const proxy = parseProxy(proxyUrl);
  rmSync(socketPath, { force: true });
  // workerd's proxy-style request has the absolute URL in its request line and no Host header.
  const server = http.createServer({ requireHostHeader: false }, async (req, res) => {
    let target;
    try {
      target = new URL(req.url);
      if (!["http:", "https:"].includes(target.protocol)) throw new Error("not http(s)");
    } catch {
      log(`[gateway] egress relay: ${req.method} request that is not an absolute http(s) URL`);
      res.writeHead(400).end("the relay takes absolute http(s) URLs only");
      return;
    }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const secure = target.protocol === "https:";
    const port = Number(target.port) || (secure ? 443 : 80);
    if (!allowLocal && isLocalTarget(host)) {
      res.writeHead(403).end(`the gateway does not reach local addresses (${host})`);
      return;
    }
    const direct = bypassesProxy(noProxy, host);
    const fail = (e) => {
      log(`[gateway] egress relay: ${req.method} ${target.origin}: ${e.message}${e.code ? ` (${e.code})` : ""}`);
      if (!res.headersSent) res.writeHead(502);
      res.end(e.message);
    };
    try {
      const path = `${target.pathname}${target.search}`;
      const headers = forwardedHeaders(req.headers, target.host);
      let upstream;
      if (secure) {
        // Nothing of the request is sent before the handshake is done, so a reset there is safe to try again, once.
        const secureSocket = await connectTls(proxy, host, port, direct).catch((e) => {
          if (e.code !== "ECONNRESET") throw e;
          log(`[gateway] egress relay: ${e.message} (${e.code}), trying once more`);
          return connectTls(proxy, host, port, direct);
        });
        if (req.socket.destroyed) return void secureSocket.destroy();
        // The request goes over the socket already open: an agent that hands it out once.
        const agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => secureSocket;
        upstream = http.request({ host, port, method: req.method, path, headers, agent });
      } else if (direct) {
        upstream = http.request({ host, port, method: req.method, path, headers, agent: false });
      } else {
        const viaProxy = { ...headers, ...(proxy.auth ? { "proxy-authorization": proxy.auth } : {}) };
        upstream = http.request({ host: proxy.host, port: proxy.port, method: req.method, path: target.href, headers: viaProxy, agent: false });
      }
      upstream.once("response", (r) => {
        res.writeHead(r.statusCode, r.statusMessage, Object.fromEntries(Object.entries(r.headers).filter(([k]) => !hopHeaders.has(k))));
        r.pipe(res);
      });
      upstream.once("error", fail);
      req.once("aborted", () => {
        // Named, so a reset the far end reports as a bare "socket hang up" can be told from the caller leaving.
        log(`[gateway] egress relay: ${req.method} ${target.origin}: the caller went away`);
        upstream.destroy();
      });
      req.pipe(upstream);
    } catch (e) {
      fail(e);
    }
  });
  server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n"));
  server.listen(socketPath);
  return {
    server,
    close() {
      server.close();
      rmSync(socketPath, { force: true });
    },
  };
}
