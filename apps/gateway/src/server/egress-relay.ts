// The gateway's outbound requests through the machine's own proxy (a company network, a coding agent's
// sandbox), which `HTTPS_PROXY` names the standard way.
//
// workerd dials the internet itself and has no proxy setting: a gateway whose only way out is a proxy
// would fail every call to GitHub. So, with a proxy named, the server's outbound service is this
// relay instead (workerd-config.ts, `egress`): workerd sends it each request as a plain HTTP request whose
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
//     allows the local network, a test double: `allowsLocalNetwork`), because the proxy resolves every
//     other name, and what a name resolves to is the machine's proxy's to decide;
//   - it carries no WebSocket upgrade.
import { rmSync } from "node:fs";
import http, {
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
  type RequestOptions,
} from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { messageOf } from "@clankerlabs/common/core/values";

const HTTP_SCHEMES = ["http:", "https:"];

interface Proxy {
  readonly tls: boolean;
  readonly host: string;
  readonly port: number;
  /** The `proxy-authorization` it asks for, or null. */
  readonly auth: string | null;
}
interface Target {
  readonly host: string;
  readonly port: number;
}
/** What failed, with the system's code for it where it has one. */
class RelayError extends Error {
  readonly code: string | undefined;
  constructor(message: string, cause: unknown) {
    super(message);
    this.code = codeOf(cause);
  }
}
const codeOf = (error: unknown): string | undefined =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

/** A host as a connection takes it: an IPv6 address without its brackets. */
const bareHost = (host: string): string => host.replace(/^\[|\]$/g, "");
const portOf = ({ port, protocol }: URL): number =>
  Number(port) || (protocol === "https:" ? 443 : 80);

/** The proxy URL as the relay takes it, or a refusal that never prints the URL (it may carry a password). */
export function parseProxy(raw: string): Proxy {
  if (!URL.canParse(raw)) throw new Error("HTTPS_PROXY is not a URL");
  const url = new URL(raw);
  if (!HTTP_SCHEMES.includes(url.protocol))
    throw new Error(
      `HTTPS_PROXY is a ${url.protocol.slice(0, -1)} proxy: the gateway takes http:// or https:// proxies only`,
    );
  const auth = url.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}`
    : null;
  return {
    tls: url.protocol === "https:",
    host: bareHost(url.hostname),
    port: portOf(url),
    auth,
  };
}

/** Does `NO_PROXY` (a comma list of names, `.suffix`, `*.suffix`, `*`) name this host? */
export function bypassesProxy(noProxy: string, host: string): boolean {
  const name = host.toLowerCase();
  return noProxy
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/:\d+$/, ""))
    .some((entry) => {
      if (entry === "") return false;
      if (entry === "*" || entry === name) return true;
      const suffix = entry.replace(/^\*/, "");
      return (
        suffix.startsWith(".") &&
        (name.endsWith(suffix) || name === suffix.slice(1))
      );
    });
}

/** The addresses that are this machine's or a private network's. */
const LOCAL_ADDRESSES = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const)
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
] as const)
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv6");

/** Is this host `localhost` or a literal loopback, private, link-local or unspecified address? */
export function isLocalTarget(host: string): boolean {
  const name = bareHost(host.toLowerCase());
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  // An IPv4 address written as IPv6: nothing public is named that way.
  if (name.startsWith("::ffff:")) return true;
  const family = net.isIP(name);
  return (
    family !== 0 && LOCAL_ADDRESSES.check(name, family === 6 ? "ipv6" : "ipv4")
  );
}

/** Headers of one hop, which a relay never passes on. */
const HOP_HEADERS = new Set([
  "connection",
  "proxy-connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
]);
const endToEnd = (headers: IncomingHttpHeaders): OutgoingHttpHeaders =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => !HOP_HEADERS.has(name)),
  );

/** A CONNECT tunnel to a host through the proxy: the proxy's socket, already past its 200. */
function openTunnel(proxy: Proxy, { host, port }: Target): Promise<Duplex> {
  const authority = `${host}:${port}`;
  return new Promise((resolve, reject) => {
    const headers = {
      host: authority,
      ...(proxy.auth ? { "proxy-authorization": proxy.auth } : {}),
    };
    const request = (proxy.tls ? https : http).request({
      host: proxy.host,
      port: proxy.port,
      method: "CONNECT",
      path: authority,
      headers,
    });
    request.once("connect", ({ statusCode }, socket) => {
      if (statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(
        new Error(
          `the proxy refused the tunnel to ${authority} (${statusCode})`,
        ),
      );
    });
    request.once("error", (error) =>
      reject(
        new Error(
          `the proxy could not be reached for ${authority} (${codeOf(error) ?? error.message})`,
        ),
      ),
    );
    request.end();
  });
}

/** A TLS connection to a host over `socket`, once its handshake is done. */
function secure(socket: Duplex, host: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const connection = tls.connect({
      socket,
      ...(net.isIP(host) ? {} : { servername: host }),
    });
    const fail = (error: Error): void =>
      reject(new RelayError(`TLS to ${host}: ${error.message}`, error));
    // The listener stays, so a later reset is never an unhandled one.
    connection.on("error", fail);
    connection.once("close", () =>
      fail(
        Object.assign(new Error("the connection closed during the handshake"), {
          code: "ECONNRESET",
        }),
      ),
    );
    connection.once("secureConnect", () => resolve(connection));
  });
}

export interface EgressRelayOptions {
  /** The unix socket it listens on. */
  readonly socketPath: string;
  /** What HTTPS_PROXY says, and NO_PROXY. */
  readonly proxy: string;
  readonly noProxy?: string;
  readonly allowLocal?: boolean;
  readonly log?: (line: string) => void;
}
export interface EgressRelay {
  /** A failure to listen is its `error` event. */
  readonly server: http.Server;
  close(): void;
}

/** Starts the relay on a unix socket. */
export function startEgressRelay({
  socketPath,
  proxy: proxyUrl,
  noProxy = "",
  allowLocal = false,
  log = console.error,
}: EgressRelayOptions): EgressRelay {
  const proxy = parseProxy(proxyUrl);
  const isDirect = (host: string): boolean => bypassesProxy(noProxy, host);
  const connect = async (target: Target): Promise<Duplex> =>
    secure(
      isDirect(target.host)
        ? net.connect(target.port, target.host)
        : await openTunnel(proxy, target),
      target.host,
    );

  /** How a request to `url` is sent on: over a TLS connection of its own, straight to its host, or as the proxy's own request. */
  async function route(url: URL): Promise<RequestOptions> {
    const target = { host: bareHost(url.hostname), port: portOf(url) };
    const path = `${url.pathname}${url.search}`;
    if (url.protocol === "https:") {
      // Nothing of the request is sent before the handshake is done, so a reset there is safe to try again, once.
      const connection = await connect(target).catch((error: unknown) => {
        if (codeOf(error) !== "ECONNRESET") throw error;
        log(
          `[gateway] egress relay: ${messageOf(error)} (ECONNRESET), trying once more`,
        );
        return connect(target);
      });
      return { ...target, path, createConnection: () => connection };
    }
    if (isDirect(target.host)) return { ...target, path, agent: false };
    return {
      host: proxy.host,
      port: proxy.port,
      path: url.href,
      agent: false,
      headers: proxy.auth ? { "proxy-authorization": proxy.auth } : {},
    };
  }

  async function relay(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    const { method, url: address = "" } = request;
    const url = URL.canParse(address) ? new URL(address) : null;
    if (!url || !HTTP_SCHEMES.includes(url.protocol)) {
      log(
        `[gateway] egress relay: ${method} request that is not an absolute http(s) URL`,
      );
      response.writeHead(400).end("the relay takes absolute http(s) URLs only");
      return;
    }
    if (!allowLocal && isLocalTarget(url.hostname)) {
      response
        .writeHead(403)
        .end(
          `the gateway does not reach local addresses (${bareHost(url.hostname)})`,
        );
      return;
    }
    const fail = (error: unknown): void => {
      const code = codeOf(error);
      log(
        `[gateway] egress relay: ${method} ${url.origin}: ${messageOf(error)}${code ? ` (${code})` : ""}`,
      );
      if (!response.headersSent) response.writeHead(502);
      response.end(messageOf(error));
    };
    try {
      const options = await route(url);
      if (request.socket.destroyed)
        return void options.createConnection?.({}, () => {})?.destroy();
      const upstream = http.request({
        ...options,
        method,
        headers: {
          ...endToEnd(request.headers),
          host: url.host,
          ...options.headers,
        },
      });
      upstream.once("response", (answer) => {
        response.writeHead(
          answer.statusCode ?? 502,
          answer.statusMessage,
          endToEnd(answer.headers),
        );
        answer.pipe(response);
      });
      upstream.once("error", fail);
      request.once("aborted", () => {
        // Named, so a reset the far end reports as a bare "socket hang up" can be told from the caller leaving.
        log(
          `[gateway] egress relay: ${method} ${url.origin}: the caller went away`,
        );
        upstream.destroy();
      });
      request.pipe(upstream);
    } catch (error) {
      fail(error);
    }
  }

  rmSync(socketPath, { force: true });
  // workerd's proxy-style request has the absolute URL in its request line and no Host header.
  const server = http.createServer(
    { requireHostHeader: false },
    (request, response) => void relay(request, response),
  );
  server.on("upgrade", (_request, socket) =>
    socket.end("HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n"),
  );
  server.listen(socketPath);
  return {
    server,
    close() {
      server.close();
      rmSync(socketPath, { force: true });
    },
  };
}
