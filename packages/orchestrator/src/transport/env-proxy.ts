import { BlockList, isIP } from "node:net";

/**
 * THE PROXY a process is told to use, from the environment, for one server: `HTTPS_PROXY` for an
 * `https:` server and `HTTP_PROXY` for an `http:` one (either spelling of the name), unless `NO_PROXY`
 * names the server. A sandbox that reaches the network only through an HTTPS proxy (a cloud agent)
 * sets these; the client library of the `kube` transport reads a proxy only from the kubeconfig's
 * `proxy-url`, so the transport hands it this one when the kubeconfig names none.
 *
 * `NO_PROXY` is a comma or space separated list, as every client reads it: `*` is every host; `host`
 * is that host and the names under it; `.suffix` and `*.suffix` are the names under it; `host:port`
 * is that port alone; an address range is `10.0.0.0/8`. There is no implicit exception for loopback:
 * only the list decides, as it does for Node's own proxy support.
 */
export function proxyFromEnv(
  server: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return undefined;
  }
  const secure = url.protocol === "https:";
  const proxy = (
    secure
      ? (env.HTTPS_PROXY ?? env.https_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy)
  )?.trim();
  if (!proxy) return undefined;
  const port = url.port || (secure ? "443" : "80");
  if (bypasses(url.hostname, port, env.NO_PROXY ?? env.no_proxy ?? ""))
    return undefined;
  return proxy;
}

function bypasses(rawHost: string, port: string, list: string): boolean {
  // A URL writes an IPv6 address in brackets; the list does not.
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  for (const raw of list.split(/[\s,]+/)) {
    let entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    let entryPort: string | undefined;
    // `[::1]:6443` and `host:6443` carry a port; a bare IPv6 address or range does not.
    const withPort =
      /^\[(.*)\]:(\d+)$/.exec(entry) ?? /^([^:/]+):(\d+)$/.exec(entry);
    if (withPort) {
      entry = withPort[1]!;
      entryPort = withPort[2];
    }
    if (entryPort !== undefined && entryPort !== port) continue;
    entry = entry.replace(/^\[|\]$/g, "");
    const slash = entry.indexOf("/");
    if (slash > 0) {
      const family = isIP(entry.slice(0, slash));
      const bits = Number(entry.slice(slash + 1));
      if (family === isIP(host) && family !== 0 && Number.isInteger(bits)) {
        const range = new BlockList();
        try {
          range.addSubnet(
            entry.slice(0, slash),
            bits,
            family === 4 ? "ipv4" : "ipv6",
          );
          if (range.check(host, family === 4 ? "ipv4" : "ipv6")) return true;
        } catch {
          // a range the list got wrong matches nothing
        }
      }
      continue;
    }
    const name = entry.replace(/^\*?\./, "");
    if (host === name || host.endsWith(`.${name}`)) return true;
  }
  return false;
}
