import { request as httpRequest } from "node:http";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import { isLoopbackName } from "../schema/origin.js";

/**
 * The engine's fetch. A URL under the `localhost` zone (`http://gateway.localhost`, a pod's
 * `http://dev-alice.localhost:8080`) names this machine's loopback, as browsers and curl read it,
 * but Node's resolver asks the system's, which knows `localhost` alone. So such a request is sent
 * to 127.0.0.1 itself, with its name kept as the Host header Traefik routes on. Nothing else
 * changes: every other URL goes to `fetch` as it is.
 */
export function engineFetch(
  fetchFn: FetchLike = (u, i) => fetch(u, i),
): FetchLike {
  return (url, init) => {
    const u = new URL(url);
    if (!isLoopbackName(u.hostname)) return fetchFn(url, init);
    if (u.protocol !== "http:")
      return Promise.reject(
        new Error(
          `${u.origin}: a name under localhost is served over http on this machine, not ${u.protocol}`,
        ),
      );
    return loopbackRequest(u, init);
  };
}

function loopbackRequest(
  u: URL,
  init: Parameters<FetchLike>[1],
): ReturnType<FetchLike> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: u.port ? Number(u.port) : 80,
        method: init?.method ?? "GET",
        path: `${u.pathname}${u.search}`,
        headers: { ...init?.headers, host: u.host },
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString("utf8");
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => body,
            headers: {
              get: (name: string) => {
                const v = res.headers[name.toLowerCase()];
                return v === undefined
                  ? null
                  : Array.isArray(v)
                    ? v.join(", ")
                    : v;
              },
            },
          });
        });
      },
    );
    req.on("timeout", () =>
      req.destroy(new Error(`${u.origin} did not answer in 30s`)),
    );
    req.on("error", reject);
    if (init?.body !== undefined) req.write(init.body);
    req.end();
  });
}
