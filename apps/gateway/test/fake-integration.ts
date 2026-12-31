// A FAKE integration for the tests: one loopback http server that is an OAuth issuer (discovery, a
// consent page that agrees at once, tokens, revocation) and the API of docs/integrations.md under
// `/api`. Its answers start from fixtures/integration-api.json, which are the
// answers of a real one, read with Executor's own schemas (that one's test suite writes and checks the file): a
// change of shape there is a change of that file here. The gateway's tests, the web app's browser
// tests and its screenshots all use this one.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { listen } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { madeOf, managedApi, managedState } from "./fake-managed.ts";

export const CONTRACT = JSON.parse(
  readFileSync(
    new URL("./fixtures/integration-api.json", import.meta.url),
    "utf8",
  ),
);
export const SCOPES = [
  "connector:list",
  "connector:connect",
  "library:read",
  "workflow:run",
  "offline_access",
];
const ORG = CONTRACT.context.organization;
const WORKFLOWS_APP = CONTRACT.app.id;

type Answer = [status: number, body?: unknown];

export async function startFakeIntegration() {
  const codes = new Map(); // authorization code -> its PKCE challenge
  const live = new Set(); // access tokens accepted
  const forApi = new Set(); // the ones of them issued for `/api`
  const calls: Json[] = []; // every API call: {method, path, bearer, body}
  const exchanges: { [k: string]: string }[] = []; // every token request's form
  const runs = new Map(); // id -> the run as it is answered
  const byKey = new Map(); // key -> {id, body}
  const accounts = new Map<string, Json>(
    CONTRACT.inventory.accounts.map((a: { id: string }) => [a.id, a]),
  );
  const pending = new Map(); // connection id -> catalog id
  const state = {
    /** `{ "<METHOD> <path under the organization>": {status, code} }`: refuse those calls. */
    refuse: {} as Record<
      string,
      {
        status: number;
        code?: string;
        body?: unknown;
        headers?: Record<string, string>;
      }
    >,
    /**
     * `{ <catalog id>: <its provider's `definition.auth`> }`: how an account of that app is connected, as an
     * integration that says so answers it. An app that is not here names no way, and its page is where it is done.
     */
    auth: {} as Record<string, Json>,
    /** The OAuth apps the team saved: `{id, clientId, clientSecret, issuer, revision}`. */
    clients: [] as Json[],
    expiresIn: 3600,
    /** What a manager changes there (fake-managed.ts). */
    managed: managedState(),
    /** The servers added by their address: they are its apps too. */
    servers: [] as Json[],
    catalog: [...CONTRACT.catalog],
    role: CONTRACT.context.role,
    /** The label of the accounts connected from now on. */
    who: undefined as string | undefined,
    workflows: [
      {
        name: "pr-review",
        description: "Review a pull request\u0007 and post notes",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", description: "The pull request" },
            deep: { type: "boolean" },
          },
          required: ["url"],
        },
      },
      {
        name: "nightly",
        description: "The nightly report",
        inputSchema: { type: "object" },
      },
      { name: "..", description: "not a name" },
    ],
  };
  let n = 0;
  let base = "";

  const appOfEntry = (entry: { id: string; name: string }) => {
    const text = JSON.stringify(CONTRACT.install)
      .replaceAll("github", entry.id)
      .replaceAll("GitHub", entry.name);
    return JSON.parse(text);
  };
  const entryOfAccount = (id: unknown) =>
    CONTRACT.catalog.find((e: { id: unknown }) => `acc_${e.id}` === id);
  const connected = () =>
    [...accounts.keys()].map((id) => ({
      entry: entryOfAccount(id),
      account: accounts.get(id),
    }));
  const connectionBody = (
    id: string | undefined,
    entry: { id: string; name: string },
  ) => {
    const account = accounts.get(`acc_${entry.id}`);
    return {
      ...JSON.parse(
        JSON.stringify(CONTRACT.connectionPending)
          .replaceAll("github", entry.id)
          .replaceAll("GitHub", entry.name),
      ),
      ...(state.auth[entry.id]
        ? {
            provider: {
              id: `prv_${entry.id}`,
              definition: { name: entry.name, auth: state.auth[entry.id] },
            },
          }
        : {}),
      id,
      url: `${base}/finish/${id}`,
      state: account ? { status: "completed", account } : { status: "pending" },
    };
  };
  const connect = (entry: { id: unknown; name: unknown }) =>
    accounts.set(`acc_${entry.id}`, {
      ...CONTRACT.inventory.accounts[0],
      id: `acc_${entry.id}`,
      provider: `prv_${entry.id}`,
      label: state.who ?? `me at ${entry.name}`,
    });

  /** The API below `/organizations/<org>`: [status, body]. */
  function api(
    method: string | undefined,
    path: string,
    query: URLSearchParams,
    body: Json,
  ): Answer {
    const add = (name: string) => {
      const app = {
        ...CONTRACT.app,
        id: `app_srv_${state.servers.length + 1}`,
        name,
      };
      state.servers.push(app);
      return app;
    };
    state.managed.provider ??= Object.values<Json>(
      CONTRACT.install.requirements.accounts,
    )[0].definition.name;
    const did = managedApi(state.managed, {
      method,
      path,
      query,
      body,
      manager: state.role !== "member",
      add,
      base,
    });
    if (did) return did as Answer;
    const missing: Answer = [
      404,
      {
        _tag: "AppNotFound",
        error: { code: "NOT_FOUND", message: "SECRET-SERVICE-TEXT" },
      },
    ];
    if (method === "GET" && path === "/inventory") {
      const on = connected();
      const made = madeOf(state.managed);
      return [
        200,
        {
          ...CONTRACT.inventory,
          apps: [
            CONTRACT.app,
            ...state.servers,
            ...on.map(({ entry }) => appOfEntry(entry)),
            ...made.apps,
          ],
          accounts: [...on.map(({ account }) => account), ...made.accounts],
          appLinks: [
            ...on.map(({ entry, account }) => ({
              app: appOfEntry(entry).id,
              requirement: "account",
              account: account.id,
              provider: account.provider,
              label: account.label,
            })),
            ...made.appLinks,
          ],
        },
      ];
    }
    if (method === "GET" && path === "/catalog")
      return [
        200,
        state.catalog.filter((e) =>
          e.name
            .toLowerCase()
            .includes((query.get("search") ?? "").toLowerCase()),
        ),
      ];
    if (method === "POST" && path === "/apps/install") {
      if (!body.name) return [400, { _tag: "RequestInvalid" }];
      const entry = CONTRACT.catalog.find(
        (e: { id: unknown }) => e.id === body.entry,
      );
      return entry
        ? [200, appOfEntry(entry)]
        : [
            422,
            {
              _tag: "CatalogImportFailed",
              error: { code: "NOT_FOUND", message: "SECRET-SERVICE-TEXT" },
            },
          ];
    }
    let m = /^\/connections\/([^/]+)$/.exec(path);
    if (m && method === "GET")
      return pending.has(m[1])
        ? [200, connectionBody(m[1], pending.get(m[1]))]
        : missing;
    m = /^\/connections\/([^/]+)\/(submit|oauth\/start)$/.exec(path);
    if (m && method === "POST") {
      const entry = pending.get(m[1]);
      const way = entry && state.auth[entry.id]?.[body.method];
      if (way?.type !== (m[2] === "submit" ? "secrets" : "oauth2"))
        return missing;
      if (m[2] === "submit") {
        if ((way.fields.required ?? []).some((k: string) => !body.fields[k]))
          return [
            422,
            {
              _tag: "FieldsInvalid",
              error: { code: "INVALID", message: "SECRET-SERVICE-TEXT" },
            },
          ];
        connect(entry);
        return [200, connectionBody(m[1], entry)];
      }
      return body.client.automatic ||
        state.clients.some((c) => c.id === body.client.id)
        ? [
            200,
            { status: "redirect", authorizationUrl: `${base}/finish/${m[1]}` },
          ]
        : missing;
    }
    if (
      method === "GET" &&
      /^\/providers\/prv_[^/]+\/oauth\/[^/]+\/setup$/.test(path)
    ) {
      const [, , provider, , method] = path.split("/");
      // The address its answer names, as a real one says it for a service that publishes nothing about itself.
      const issuer =
        state.auth[provider!.slice(4)]?.[method!]?.tokenUrl ??
        `https://${provider}.example`;
      return [
        200,
        {
          mode: "manual",
          issuer,
          clients: state.clients
            .filter((c) => c.issuer === issuer)
            .map(({ id, clientId }) => ({ id, clientId })),
        },
      ];
    }
    if (path === "/oauth-clients" && method === "GET")
      return [
        200,
        {
          clients: state.clients.map(({ id, clientId, revision }) => ({
            client: { id, clientId },
            access: { revision },
          })),
        },
      ];
    if (path === "/oauth-clients" && method === "POST") {
      state.clients.push({
        id: `ocl_${++n}`,
        clientId: body.clientId,
        clientSecret: body.clientSecret,
        issuer: body.issuer,
        revision: 1,
      });
      return [200, state.clients.at(-1)];
    }
    m = /^\/oauth-clients\/([^/]+)$/.exec(path);
    if (m && method === "PATCH") {
      const client = state.clients.find((c) => c.id === m![1]);
      if (!client) return missing;
      if (client.revision !== body.revision)
        return [
          409,
          {
            _tag: "RevisionConflict",
            error: { code: "CONFLICT", message: "SECRET-SERVICE-TEXT" },
          },
        ];
      Object.assign(client, {
        clientId: body.clientId,
        clientSecret: body.clientSecret,
        revision: client.revision + 1,
      });
      return [200, client];
    }
    m = /^\/accounts\/([^/]+)$/.exec(path);
    if (m && method === "DELETE")
      return accounts.delete(m[1]!) ? [200, { account: m[1] }] : missing;
    m = /^\/apps\/([^/]+)(\/.*)?$/.exec(path);
    if (!m) return missing;
    const entry = CONTRACT.catalog.find(
      (e: { id: string; name: string }) => appOfEntry(e).id === m![1],
    );
    const rest = m[2] ?? "";
    if (!entry && m[1] !== WORKFLOWS_APP) return missing;
    if (method === "GET" && rest === "")
      return [
        200,
        {
          ...(entry ? appOfEntry(entry) : CONTRACT.app),
          activeDeployment: state.managed.live,
        },
      ];
    if (
      method === "POST" &&
      entry &&
      rest === "/accounts/app/account/connections"
    ) {
      const id = `con_${++n}`;
      pending.set(id, entry);
      return [200, connectionBody(id, entry)];
    }
    if (method === "GET" && rest === "/workflows")
      return [200, entry ? [] : state.workflows];
    if (method === "GET" && rest === "/workflow-runs")
      return [200, { items: entry ? [] : [...runs.values()].reverse() }];
    if (method === "DELETE" && entry && rest === "")
      return accounts.delete(`acc_${entry.id}`) ? [200, {}] : missing;
    if (entry) return missing;
    if (method === "POST" && rest === "/workflow-runs") {
      const was = body.key === undefined ? undefined : byKey.get(body.key);
      const said = JSON.stringify([body.workflow, body.input]);
      if (was && was.said !== said)
        return [
          409,
          {
            _tag: "WorkflowFailure",
            error: { code: "CONFLICT", message: "SECRET-SERVICE-TEXT" },
          },
        ];
      if (was) return [200, runs.get(was.id)];
      const run = {
        ...CONTRACT.start,
        id: `run-${++n}`,
        workflow: body.workflow,
        createdAt: new Date().toISOString(),
      };
      runs.set(run.id, run);
      if (body.key !== undefined) byKey.set(body.key, { id: run.id, said });
      return [200, run];
    }
    m = /^\/workflow-runs\/([^/]+)\/terminate$/.exec(rest);
    if (m && method === "POST" && runs.has(m[1])) {
      const run = runs.get(m[1]);
      if (["queued", "running", "waiting", "paused"].includes(run.status))
        runs.set(run.id, { ...run, status: "terminated" });
      return [200, runs.get(run.id)];
    }
    return missing;
  }

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const u = new URL(req.url!, "http://x");
      const at = u.pathname;
      const send = (status: number, body?: unknown, headers = {}) => {
        res.writeHead(status, {
          "content-type": "application/json",
          ...headers,
        });
        res.end(typeof body === "string" ? body : JSON.stringify(body));
      };
      if (at === "/.well-known/oauth-protected-resource/api")
        return send(200, {
          resource: `${base}/api`,
          authorization_servers: [`${base}/as`],
        });
      if (at === "/.well-known/oauth-protected-resource/mcp")
        return send(200, {
          resource: `${base}/mcp/`,
          authorization_servers: [`${base}/as`],
        });
      if (at === "/.well-known/oauth-authorization-server/as")
        return send(200, {
          issuer: `${base}/as`,
          authorization_endpoint: `${base}/as/authorize`,
          token_endpoint: `${base}/as/token`,
          revocation_endpoint: `${base}/as/revoke`,
          code_challenge_methods_supported: ["S256"],
          client_id_metadata_document_supported: true,
        });
      if (at === "/as/authorize") {
        const back = new URL(u.searchParams.get("redirect_uri")!);
        back.searchParams.set(
          "code",
          issueCode(u.searchParams.get("code_challenge")),
        );
        back.searchParams.set("state", u.searchParams.get("state") ?? "");
        return send(302, "", { location: back.toString() });
      }
      if (at === "/as/token") {
        const form = Object.fromEntries(new URLSearchParams(raw));
        exchanges.push(form);
        if (form.grant_type === "authorization_code") {
          const challenge = codes.get(form.code);
          codes.delete(form.code);
          if (
            !challenge ||
            createHash("sha256")
              .update(form.code_verifier ?? "")
              .digest("base64url") !== challenge
          )
            return send(400, { error: "invalid_grant" });
        } else if (form.grant_type !== "refresh_token")
          return send(400, { error: "unsupported_grant_type" });
        const access = `itok-${exchanges.length}-secret`;
        live.add(access);
        // As a real one does: a token opens the resource it was asked for (RFC 8707) and nothing else.
        if (form.resource === `${base}/api`) forApi.add(access);
        return send(200, {
          access_token: access,
          token_type: "bearer",
          expires_in: state.expiresIn,
          refresh_token: `irt-${exchanges.length}`,
        });
      }
      if (at === "/as/revoke") return send(200, {});
      // Another server of the same service: the key the pods' agents use.
      if (req.method === "POST" && at === "/mint")
        return live.has((req.headers.authorization ?? "").slice(7))
          ? send(201, { key: "ck_pod_1" })
          : send(401, {});
      // The page a person finishes connecting an account at: it agrees at once.
      const finish = /^\/finish\/([^/]+)$/.exec(at);
      if (finish && pending.has(finish[1])) {
        connect(pending.get(finish[1]));
        return send(
          200,
          "<!doctype html><title>Connected</title><p>Connected. You can close this page.</p>",
          { "content-type": "text/html" },
        );
      }
      // The same for an app made from its files: signing in at GitHub, which agrees at once.
      const made = /^\/finish\/con_(app_made_\d+)_github$/.exec(at);
      if (made) {
        state.managed.made.find((a) => a.id === made[1])!.accounts.github = {};
        return send(
          200,
          "<!doctype html><title>Connected</title><p>Connected. You can close this page.</p>",
          { "content-type": "text/html" },
        );
      }
      if (at.startsWith("/api/")) {
        const path = at.slice(4);
        const bearer = (req.headers.authorization ?? "").replace(
          /^Bearer /,
          "",
        );
        const body = raw ? JSON.parse(raw) : undefined;
        calls.push({ method: req.method, path: path + u.search, bearer, body });
        if (!live.has(bearer) || !forApi.has(bearer))
          return send(401, {
            _tag: "Unauthorized",
            error: { code: "UNAUTHORIZED", message: "SECRET-SERVICE-TEXT" },
          });
        const under = path.startsWith(`/organizations/${ORG}/`)
          ? path.slice(`/organizations/${ORG}`.length)
          : path;
        const no = state.refuse[`${req.method} ${under}`];
        if (no)
          return send(
            no.status,
            no.body ?? {
              _tag: "Refused",
              error: {
                code: no.code ?? "FORBIDDEN",
                message: "SECRET-SERVICE-TEXT",
              },
            },
            no.headers,
          );
        if (path === "/context")
          return send(200, { ...CONTRACT.context, role: state.role });
        if (under !== path)
          return send(...api(req.method, under, u.searchParams, body));
      }
      send(404, {
        error: { code: "NOT_FOUND", message: "SECRET-SERVICE-TEXT" },
      });
    });
  });
  function issueCode(challenge: null | string) {
    const code = `code-${++n}`;
    codes.set(code, challenge);
    return code;
  }
  base = (await listen(server)).url;
  return {
    url: base,
    calls,
    exchanges,
    state,
    runs,
    issueCode,
    /** Its entry of GATEWAY_CONNECT_SERVERS. */
    entry: ({
      name = "tools",
      label = "Tools",
      manage,
    }: { name?: string; label?: string; manage?: boolean } = {}) => ({
      name,
      label,
      manage,
      url: `${base}/api`,
      scopes: SCOPES,
      mintUrl: null,
      revokeUrl: null,
      api: `${base}/api`,
    }),
    /** Every token it issued stops working (the grant was revoked there). */
    forget: () => live.clear(),
    close: () => new Promise((r) => server.close(r)),
  };
}
