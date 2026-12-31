// apps/client/e2e/issuer.ts -- a FAKE connected service, shaped like the real
// one, for the browser tests and the screens script: two loopback http servers,
// the API host (the MCP resource, its protected-resource metadata, /mint,
// /revoke-key and the integration's API) and a SECOND host, the issuer, under a path (`<app>/auth`).
// `servers(issuer)` is GATEWAY_CONNECT_SERVERS for it: the key the pod's agents
// use and the app's own connection to its API, one service, two permissions.

import http from "node:http";

import { portOf } from "./harness.ts";
import { CONTRACT } from "./integration.ts";

export const MINTED_KEY = "ck_e2e_minted_key_0001";
/** What the fake service was asked, for a test to read. */
export interface Issued {
  discovery: string[];
  clientDocs: (ClientDocument | null)[];
  authorize: Record<string, string>[];
  token: Record<string, string>[];
  mint: { authorization: string; workspace: string | string[] | null }[];
  revoke: { authorization: string | undefined }[];
}

/** The client metadata document a client id names, as far as the fake issuer reads it. */
export interface ClientDocument {
  client_id?: string;
  scope?: string;
  redirect_uris?: unknown;
}

export const issued: Issued = {
  discovery: [],
  clientDocs: [],
  authorize: [],
  token: [],
  mint: [],
  revoke: [],
};
// `refuse.code` set: the mint answers 403 with that code, the way the service says "your team has no access".
export const refuse: { code: string | null } = { code: null };

/** One of the two loopback servers of the fake service. */
export interface Listener {
  server: http.Server;
  url: string;
}

export interface Issuer {
  api: Listener;
  app: Listener;
  url: string;
  close(): Promise<void[]>;
}

// The fake service: the discovery documents, a consent page that checks the
// client document and consents at once, a token endpoint, a minting
// endpoint, and a revocation endpoint -- each on the host it lives on.
export async function startIssuer(): Promise<Issuer> {
  const codes = new Map<
    string,
    {
      client_id: string | null;
      redirect_uri: string | null;
      code_challenge: string | null;
    }
  >(); // code -> what it was issued for
  const tokens = new Set<string>();
  const listen = (handler: http.RequestListener) =>
    new Promise<Listener>((resolve) => {
      const server = http.createServer(handler);
      server.listen(0, "127.0.0.1", () =>
        resolve({ server, url: `http://127.0.0.1:${portOf(server)}` }),
      );
    });
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  // The issuer's host: its metadata and its OAuth endpoints, under `/auth`.
  const app = await listen(async (req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    const issuerUrl = `${app.url}/auth`;
    if (
      req.method === "GET" &&
      url.pathname === "/.well-known/oauth-authorization-server/auth"
    ) {
      issued.discovery.push(`app${url.pathname}`);
      return json(res, 200, {
        issuer: issuerUrl,
        authorization_endpoint: `${issuerUrl}/oauth2/authorize`,
        token_endpoint: `${issuerUrl}/oauth2/token`,
        revocation_endpoint: `${issuerUrl}/oauth2/revoke`,
        code_challenge_methods_supported: ["S256"],
        client_id_metadata_document_supported: true,
      });
    }
    if (req.method === "GET" && url.pathname === "/auth/oauth2/authorize") {
      const p = url.searchParams;
      issued.authorize.push(Object.fromEntries(p));
      // A client metadata document: the client id IS the URL to fetch.
      let doc: ClientDocument | null = null;
      try {
        const r = await fetch(p.get("client_id") ?? "", { redirect: "manual" });
        doc = r.ok ? ((await r.json()) as ClientDocument) : null;
      } catch {
        doc = null;
      }
      issued.clientDocs.push(doc);
      const listed = String(doc?.scope ?? "").split(" ");
      if (
        !doc ||
        doc.client_id !== p.get("client_id") ||
        !Array.isArray(doc.redirect_uris) ||
        !doc.redirect_uris.includes(p.get("redirect_uri"))
      ) {
        return json(res, 400, {
          error: "invalid_client",
          error_description: "the client document does not match",
        });
      }
      if (
        !String(p.get("scope") ?? "")
          .split(" ")
          .every((x) => listed.includes(x))
      ) {
        return json(res, 400, {
          error: "invalid_scope",
          error_description: "a scope the client document does not list",
        });
      }
      const code = `code-${issued.authorize.length}`;
      codes.set(code, {
        client_id: p.get("client_id"),
        redirect_uri: p.get("redirect_uri"),
        code_challenge: p.get("code_challenge"),
      });
      const back = new URL(p.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", p.get("state") || "");
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const form: Record<string, string> = Object.fromEntries(
        new URLSearchParams(body),
      );
      if (req.method === "POST" && url.pathname === "/auth/oauth2/token") {
        issued.token.push(form);
        const c = codes.get(form.code ?? "");
        if (
          !c ||
          c.client_id !== form.client_id ||
          c.redirect_uri !== form.redirect_uri
        )
          return json(res, 400, { error: "invalid_grant" });
        codes.delete(form.code ?? ""); // one use
        const token = `at-${issued.token.length}`;
        tokens.add(token);
        return json(res, 200, {
          access_token: token,
          token_type: "bearer",
          expires_in: 300,
          scope: "apikey:pod",
        });
      }
      return json(res, 404, { error: "not here" });
    });
    return undefined;
  });
  // The API host: the MCP resource's metadata, the mint and the key revocation.
  const api = await listen((req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    if (
      req.method === "GET" &&
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      issued.discovery.push(`api${url.pathname}`);
      return json(res, 200, {
        resource: `${api.url}/mcp/`,
        authorization_servers: [`${app.url}/auth`],
        scopes_supported: ["apikey:pod"],
      });
    }
    if (req.method === "DELETE" && url.pathname === "/revoke-key") {
      issued.revoke.push({
        authorization:
          req.headers.authorization === `Bearer ${MINTED_KEY}`
            ? "Bearer <the minted key>"
            : req.headers.authorization,
      });
      return json(res, 200, {});
    }
    // The integration's own API, as far as the card reads it.
    if (req.method === "GET" && url.pathname === "/api/context")
      return json(res, 200, CONTRACT.context);
    if (
      req.method === "GET" &&
      /^\/api\/organizations\/[^/]+\/inventory$/.test(url.pathname)
    )
      return json(res, 200, CONTRACT.inventory);
    if (req.method === "POST" && url.pathname === "/mint") {
      const auth = req.headers.authorization || "";
      issued.mint.push({
        authorization: auth.startsWith("Bearer ") ? "Bearer <token>" : auth,
        workspace: req.headers["x-workspace-id"] || null,
      });
      if (!tokens.has(auth.replace(/^Bearer /, "")))
        return json(res, 401, {
          error: { code: "UNAUTHORIZED", message: "no such token" },
        });
      if (refuse.code)
        return json(res, 403, {
          error: { code: refuse.code, message: "the service's own text" },
        });
      // The summary the service answers beside the key: whose account, the
      // workspaces chosen on its consent page, where to change them.
      return json(res, 201, {
        key: MINTED_KEY,
        name: "pod:ada via gateway",
        account: { id: "acct_7", label: "Ada at Acme" },
        workspaces: [
          { id: "ws_1", label: "Acme" },
          { id: "ws_2", label: "Acme Labs" },
        ],
        manageUrl: `${api.url}/manage`,
      });
    }
    return json(res, 404, { error: "not here" });
  });
  return {
    api,
    app,
    url: api.url,
    close: () =>
      Promise.all(
        [api, app].map(
          (x) =>
            new Promise<void>((resolve) => x.server.close(() => resolve())),
        ),
      ),
  };
}

/** GATEWAY_CONNECT_SERVERS for the fake service: the pod's key and the app's own connection. */
export function servers(
  issuer: Pick<Issuer, "url">,
  { app = true }: { app?: boolean } = {},
) {
  const pod = {
    name: "service",
    label: "service",
    url: `${issuer.url}/mcp/`,
    mintUrl: `${issuer.url}/mint`,
    revokeUrl: `${issuer.url}/revoke-key`,
    scopes: ["apikey:pod"],
  };
  const own = {
    name: "service-app",
    label: "Shared workspace",
    url: `${issuer.url}/mcp/`,
    api: `${issuer.url}/api`,
    scopes: ["workflow:run"],
  };
  return app ? [pod, own] : [pod];
}
