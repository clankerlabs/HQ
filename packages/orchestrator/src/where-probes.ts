import * as fs from "node:fs";
import * as net from "node:net";
import * as tls from "node:tls";
import { proxyFromEnv } from "./transport/env-proxy.js";
import { execProgram } from "./readiness.js";
import type { ApiAnswer, HostAnswer, Route, WhereProbes } from "./where.js";

/**
 * THE REAL PROBES of `hq where`: programs of this machine, files, and one anonymous connection per host.
 *
 * A connection leaves this machine the way the engine's own do: through the proxy of the environment
 * (an HTTP CONNECT to the host's port, with the proxy's credentials when its URL carries them: never
 * printed), unless `NO_PROXY` names the host. Then the TLS handshake runs over it, verifying the host's
 * certificate against the system's roots and the CA file when there is one (the probe reads the file to
 * do that and prints nothing of it), so a proxy that re-signs with a CA the machine does not trust shows as
 * `untrusted`, not as an answer. Nothing is sent after the handshake, except for a cluster's API: one
 * `GET /version`, with no credential, whose HTTP status of any kind is the answer.
 */

/** Node's error codes of a name that does not resolve. */
const UNRESOLVED = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NODATA",
  "EAI_NONAME",
]);

/** Node's error codes of a certificate the probe does not trust. */
const UNTRUSTED = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_UNTRUSTED",
]);

type Failure = Exclude<
  HostAnswer,
  { state: "answers" } | { state: "unprobed" }
>;

const codeOf = (e: unknown): string =>
  (e as NodeJS.ErrnoException | undefined)?.code ?? "error";

/** An error of the connection phase, as the answer it is. */
function failureOf(e: unknown, phase: "proxy" | "host"): Failure {
  const code = codeOf(e);
  if (phase === "host" && UNTRUSTED.has(code))
    return { state: "untrusted", reason: code };
  if (phase === "host" && UNRESOLVED.has(code)) return { state: "unresolved" };
  return {
    state: "unreachable",
    reason: phase === "proxy" ? `the proxy: ${code}` : code,
  };
}

/** The sockets of one probe, closed together. */
interface Tunnel {
  socket: net.Socket;
  via: "direct" | "proxy";
}

/**
 * A connection to host:port: direct, or through the proxy by CONNECT. Resolves with the connected socket
 * (the tunnel's, past the proxy's `200`), or with why not.
 */
function open(
  host: string,
  port: number,
  route: Route,
  timeoutMs: number,
): Promise<Tunnel | Failure> {
  const proxy =
    route.proxy !== undefined
      ? proxyFromEnv(`https://${host}:${port}`, {
          HTTPS_PROXY: route.proxy,
          ...(route.noProxy ? { NO_PROXY: route.noProxy } : {}),
        })
      : undefined;
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: Tunnel | Failure): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if ("state" in r) socket?.destroy();
      else socket?.setTimeout(0);
      resolve(r);
    };
    const timer = setTimeout(() => finish({ state: "timeout" }), timeoutMs);
    let socket: net.Socket | undefined;
    if (proxy === undefined) {
      socket = net.connect({ host, port });
      socket.once("connect", () => finish({ socket: socket!, via: "direct" }));
      socket.once("error", (e) => finish(failureOf(e, "host")));
      return;
    }
    let url: URL;
    try {
      url = new URL(proxy);
    } catch {
      finish({ state: "unreachable", reason: "the proxy is not a URL" });
      return;
    }
    if (url.protocol !== "http:") {
      // `https:` and `socks5:` proxies are the engine's to use; the probe speaks CONNECT over plain TCP only.
      finish({
        state: "unreachable",
        reason: `the proxy is ${url.protocol.replace(":", "")}, which the probe does not speak`,
      });
      return;
    }
    socket = net.connect({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port || 80),
    });
    socket.once("error", (e) => finish(failureOf(e, "proxy")));
    socket.once("connect", () => {
      const auth =
        url.username || url.password
          ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}\r\n`
          : "";
      socket!.write(
        `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`,
      );
    });
    let head = "";
    const onData = (chunk: Buffer): void => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 16_384)
          finish({
            state: "unreachable",
            reason: "the proxy's answer is not HTTP",
          });
        return;
      }
      socket!.off("data", onData);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head);
      if (!status)
        finish({
          state: "unreachable",
          reason: "the proxy's answer is not HTTP",
        });
      else if (status[1] === "200") finish({ socket: socket!, via: "proxy" });
      else finish({ state: "refused", status: Number(status[1]) });
    };
    socket.on("data", onData);
  });
}

/** The roots a handshake verifies against: the system's, and the CA file's content when there is a file. */
function rootsOf(route: Route): string[] | undefined {
  if (!route.caFile) return undefined;
  try {
    return [...tls.rootCertificates, fs.readFileSync(route.caFile, "utf8")];
  } catch {
    // A CA file that cannot be read is reported by the report's own `egress` line; the handshake then uses the system's roots.
    return undefined;
  }
}

/** The handshake over a connected socket, then `then` with the secure socket, or why not. */
function handshake(
  t: Tunnel,
  host: string,
  verify: boolean,
  route: Route,
  timeoutMs: number,
): Promise<tls.TLSSocket | Failure> {
  return new Promise((resolve) => {
    const ca = rootsOf(route);
    const s = tls.connect({
      socket: t.socket,
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: verify,
      ...(ca ? { ca } : {}),
    });
    const timer = setTimeout(() => {
      s.destroy();
      resolve({ state: "timeout" });
    }, timeoutMs);
    s.once("secureConnect", () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once("error", (e) => {
      clearTimeout(timer);
      s.destroy();
      resolve(failureOf(e, "host"));
    });
  });
}

async function reach(
  host: string,
  route: Route,
  timeoutMs: number,
): Promise<HostAnswer> {
  const start = Date.now();
  const t = await open(host, 443, route, timeoutMs);
  if ("state" in t) return t;
  const s = await handshake(
    t,
    host,
    true,
    route,
    Math.max(500, timeoutMs - (Date.now() - start)),
  );
  if ("state" in s) {
    t.socket.destroy();
    return s;
  }
  s.destroy();
  return { state: "answers", via: t.via };
}

async function reachApi(
  server: string,
  route: Route,
  timeoutMs: number,
): Promise<ApiAnswer> {
  const url = new URL(server);
  const secure = url.protocol === "https:";
  const port = Number(url.port || (secure ? 443 : 80));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const start = Date.now();
  const t = await open(host, port, route, timeoutMs);
  const why = (f: Failure): ApiAnswer => ({
    state: "unreachable",
    reason:
      f.state === "refused"
        ? `the proxy refused it (HTTP ${f.status})`
        : f.state === "unreachable"
          ? f.reason
          : f.state === "untrusted"
            ? f.reason
            : f.state,
  });
  if ("state" in t) return why(t);
  // The cluster's certificate is its own CA's, which the probe does not hold: it asks whether the API answers, not whether to trust it.
  const conn: net.Socket | tls.TLSSocket | Failure = secure
    ? await handshake(
        t,
        host,
        false,
        route,
        Math.max(500, timeoutMs - (Date.now() - start)),
      )
    : t.socket;
  if ("state" in conn) {
    t.socket.destroy();
    return why(conn);
  }
  return new Promise((resolve) => {
    let head = "";
    const timer = setTimeout(
      () => {
        conn.destroy();
        resolve({ state: "unreachable", reason: "no answer" });
      },
      Math.max(500, timeoutMs - (Date.now() - start)),
    );
    conn.on("data", (c: Buffer) => {
      head += c.toString("latin1");
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
      if (m || head.length > 64) {
        clearTimeout(timer);
        conn.destroy();
        resolve(
          m
            ? { state: "answers", status: Number(m[1]) }
            : { state: "unreachable", reason: "the answer is not HTTP" },
        );
      }
    });
    conn.once("error", (e) => {
      clearTimeout(timer);
      conn.destroy();
      resolve({ state: "unreachable", reason: codeOf(e) });
    });
    conn.write(
      `GET /version HTTP/1.1\r\nHost: ${url.host}\r\nAccept: application/json\r\nConnection: close\r\n\r\n`,
    );
  });
}

/** The probes of this machine. */
export function defaultWhereProbes(env: NodeJS.ProcessEnv): WhereProbes {
  return {
    exec: execProgram(env),
    env,
    platform: process.platform,
    arch: process.arch,
    readText: (file) => {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return undefined;
      }
    },
    reach,
    reachApi,
  };
}
