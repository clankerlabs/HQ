import type { Json } from "@clankerlabs/common/testing";
// What the fake integration (fake-integration.ts) answers to whoever MANAGES its apps (src/integrations):
// who may use an app, groups, schedules, webhooks, code, the calls made, a server added by its address. The shapes are
// those of the real server this was tried against; every refusal carries SERVICE_TEXT, which no answer may repeat.

const SERVICE_TEXT = "SECRET-SERVICE-TEXT";
const refused = (status: number, tag: string, more = {}) => [
  status,
  { _tag: tag, error: { code: tag, message: SERVICE_TEXT }, ...more },
];
const FIRST = 'export default { tools: ["hello"] };\n';

export function managedState() {
  return {
    /** app id -> {audience, revision} */
    access: new Map(),
    groups: [
      { id: "grp_1", name: "Design", memberIds: ["usr_ada"], revision: "g1" },
    ],
    people: [
      { id: "usr_ada", name: "Ada", email: "ada@people.test" },
      { id: "usr_first", name: "First", email: "admin@tools.test" },
    ],
    schedules: [
      {
        name: "syncEveryHour",
        scope: "app",
        timing: { kind: "interval", milliseconds: 3_600_000 },
        settings: null as Json,
      },
      {
        name: "dailyDigest",
        scope: "user",
        timing: {
          kind: "cron",
          calendar: { expression: "30 9 * * *", timezone: "America/Sao_Paulo" },
        },
        settings: null as Json,
      },
    ],
    scheduled: [] as Json[],
    /** An app cannot say what it declares before its account is there. */
    undeclared: false,
    /** How the accounts of its apps are connected, once one is made. */
    provider: undefined as Json,
    /** Apps made from their files: {id, name, files, deployed, accounts: {requirement: fields}, schedule, ran}. */
    made: [] as MadeApp[],
    hooks: [] as Json[],
    config: {},
    files: [
      { path: "index.ts", content: FIRST },
      { path: "logo.png", content: "iVBOR", encoding: "base64" },
    ],
    commit: 1,
    versions: [{ id: "dep_1", createdAt: "2026-12-01T10:00:00.000Z" }],
    live: "dep_1",
    calls: [
      {
        id: "call_2",
        startedAt: "2026-12-02T10:00:00.000Z",
        app: { name: "Mail" },
        tool: "send",
        kind: "mutation",
        member: { name: "Ada" },
        source: { kind: "mcp" },
        status: "failed",
        errorType: "Timeout",
        durationMs: 120,
      },
      {
        id: "call_1",
        startedAt: "2026-12-02T09:00:00.000Z",
        app: { name: "Mail" },
        tool: "list",
        kind: "query",
        member: { name: "Ada" },
        source: { kind: "mcp" },
        status: "succeeded",
        errorType: null,
        durationMs: 20,
      },
    ],
  };
}

/** What the release checks declare (src/release-check/index.ts), as the server reads it from the code once it is built. */
const RELEASE_ACCOUNTS: Record<string, unknown> = {
  github: {
    name: "GitHub",
    auth: {
      oauth: {
        type: "oauth2",
        authorizationUrl: "https://github.com/login/oauth/authorize",
        tokenUrl: "https://github.com/login/oauth/access_token",
        scopes: ["repo"],
      },
    },
  },
  hq: {
    name: "HQ",
    auth: {
      key: {
        type: "secrets",
        label: "Key",
        plain: ["address"],
        fields: {
          type: "object",
          properties: { address: { type: "string" }, key: { type: "string" } },
          required: ["address", "key"],
        },
      },
    },
  },
};
/** An app made from files. */
interface MadeApp {
  id: string;
  name: string;
  deployed: boolean;
  accounts: Record<string, unknown>;
  files: Json;
  ran: number;
  schedule: Json;
}

const madeApp = (a: MadeApp) => ({
  id: a.id,
  name: a.name,
  activeVersion: a.deployed ? "dpl_1" : null,
  copiedFrom: null,
  requirements: {
    accounts: a.deployed
      ? Object.fromEntries(
          Object.entries(RELEASE_ACCOUNTS).map(([k, definition]) => [
            k,
            {
              scope: "app",
              provider: `prv_${k}`,
              definition,
              cardinality: "one",
            },
          ]),
        )
      : {},
  },
});

/** The apps made from files, for the inventory: them, and the accounts linked to them. */
export const madeOf = (m: { made: MadeApp[] }) => ({
  apps: m.made.map(madeApp),
  accounts: m.made.flatMap((a) =>
    Object.keys(a.accounts).map((k) => ({
      id: `acc_${a.id}_${k}`,
      provider: `prv_${k}`,
      label: k === "github" ? "ada" : "HQ",
    })),
  ),
  appLinks: m.made.flatMap((a) =>
    Object.keys(a.accounts).map((k) => ({
      app: a.id,
      requirement: k,
      account: `acc_${a.id}_${k}`,
      provider: `prv_${k}`,
      label: k === "github" ? "ada" : "HQ",
    })),
  ),
});

/** What is asked of an app made from files, or of a connection of one (`con_<app>_<requirement>`); null for anything else. */
function madeApi(
  m: { made: MadeApp[] },
  {
    method,
    path,
    body,
    manager,
    base,
  }: {
    method?: string;
    path: string;
    body: Json;
    manager: unknown;
    base: string;
  },
) {
  if (method === "POST" && path === "/apps") {
    if (!manager) return refused(403, "Forbidden");
    m.made.push({
      id: `app_made_${m.made.length + 1}`,
      name: body.name,
      files: body.files,
      deployed: false,
      accounts: {},
      schedule: {
        name: "makeTasksForReleases",
        scope: "app",
        timing: {
          kind: "cron",
          calendar: { expression: "12 5 * * *", timezone: "UTC" },
        },
        settings: null as Json,
      },
      ran: 0,
    });
    return [200, madeApp(m.made.at(-1)!)];
  }
  const c =
    /^\/connections\/con_(app_made_\d+)_(github|hq)(\/submit|\/oauth\/start)?$/.exec(
      path,
    );
  const at = c ?? /^\/apps\/(app_made_\d+)(\/.*)?$/.exec(path);
  if (!at) return null;
  const app = m.made.find((a) => a.id === at[1]);
  if (!app) return refused(404, "AppNotFound");
  const connection = (k: string) => ({
    id: `con_${app.id}_${k}`,
    target: { name: app.name, app: app.id, requirement: k },
    provider: { id: `prv_${k}`, definition: RELEASE_ACCOUNTS[k] },
    redirectUri: `${base}/back`,
    url: `${base}/finish/con_${app.id}_${k}`,
    state: app.accounts[k]
      ? { status: "completed", account: { label: "ada" } }
      : { status: "pending" },
  });
  if (c) {
    if (c[3] === "/submit") app.accounts[c[2]!] = body.fields;
    return c[3] === "/oauth/start"
      ? [
          200,
          {
            status: "redirect",
            authorizationUrl: `${base}/finish/con_${app.id}_${c[2]}`,
          },
        ]
      : [200, connection(c[2]!)];
  }
  const rest = at[2] ?? "";
  if (method === "GET" && rest === "") return [200, madeApp(app)];
  if (method === "DELETE" && rest === "") {
    m.made = m.made.filter((a: unknown) => a !== app);
    return [200, {}];
  }
  if (rest === "/deploy") {
    Object.assign(app, { deployed: true, files: body.files });
    return [200, { app: madeApp(app) }];
  }
  const connecting = /^\/accounts\/app\/(github|hq)\/connections$/.exec(rest);
  if (connecting) return [200, connection(connecting[1]!)];
  if (rest.startsWith("/webhook")) return [200, []];
  if (
    /^\/(schedules|workflow)/.test(rest) &&
    !(app.accounts.github && app.accounts.hq)
  )
    return refused(409, "AccountRequired");
  if (rest === "/schedules/definitions") return [200, [app.schedule]];
  if (rest === "/workflows")
    return [
      200,
      [
        {
          name: "Release checks",
          description: "Looks for new releases.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    ];
  if (rest.startsWith("/schedules/makeTasksForReleases")) {
    if (method === "PATCH" && body.scope === "app")
      app.schedule.settings = {
        id: `sch_${app.id}`,
        enabled: body.enabled,
        nextAt: new Date(Date.now() + 15 * 3_600_000).toISOString(),
      };
    else if (!app.schedule.settings?.enabled)
      return refused(404, "ScheduleNotFound");
    else app.ran += 1;
    return [200, {}];
  }
  return null;
}

/** Answers `[status, body]` for a call under the organization, or null when it is not one of managing. */
export function managedApi(
  m: ReturnType<typeof managedState>,
  {
    method,
    path,
    query,
    body,
    manager,
    add,
    base,
  }: {
    method?: string;
    path: string;
    query: URLSearchParams;
    body: Json;
    manager: boolean;
    add: (name: string) => unknown;
    base: string;
  },
) {
  const made = madeApi(m, { method, path, body, manager, base });
  if (made) return made;
  const at = (verb: string, re: RegExp) =>
    method === verb ? re.exec(path) : null;
  if (at("POST", /^\/apps\/import$/)) {
    const { name, url } = body.source;
    if (url.includes("token-only"))
      return refused(422, "CatalogImportFailed", {
        detection: { _tag: "CredentialsRequired" },
      });
    return url.includes("nothing-there")
      ? refused(422, "CatalogImportFailed", { detection: { _tag: "NotFound" } })
      : [200, add(name)];
  }

  if (at("GET", /^\/groups$/))
    return manager
      ? [200, { groups: m.groups, members: m.people }]
      : refused(403, "Forbidden");
  if (at("POST", /^\/groups$/)) {
    m.groups.push({
      id: `grp_${m.groups.length + 1}`,
      revision: "g1",
      ...body,
    });
    return [200, m.groups.at(-1)];
  }
  const g = /^\/groups\/([^/]+)$/.exec(path);
  if (g) {
    const group = m.groups.find((x: { id: unknown }) => x.id === g[1]);
    if (!group) return refused(404, "NotFound");
    if (method === "GET") return [200, group];
    if (body.revision !== group.revision)
      return refused(409, "RevisionConflict");
    if (method === "DELETE")
      m.groups = m.groups.filter((x: unknown) => x !== group);
    else
      Object.assign(group, {
        name: body.name,
        memberIds: body.memberIds,
        revision: `${group.revision}+`,
      });
    return [200, group];
  }

  if (at("GET", /^\/scheduled-runs$/)) return [200, m.scheduled];
  if (at("GET", /^\/tool-calls$/)) {
    const items = m.calls.filter(
      (c: { status: unknown }) =>
        !query.get("status") || c.status === query.get("status"),
    );
    return [
      200,
      query.get("cursor")
        ? { items: items.slice(1), next: null }
        : {
            items: items.slice(0, 1),
            next: items.length > 1 ? "next_1" : null,
          },
    ];
  }

  const app = /^\/apps\/([^/]+)(\/.+)$/.exec(path);
  if (!app) return null;
  const [, id, rest] = app;
  const on = (verb: string, re: RegExp) =>
    method === verb ? re.exec(rest!) : null;
  if (rest === "/access") {
    const now = m.access.get(id) ?? {
      audience: { kind: "private" },
      revision: "a1",
    };
    if (method === "PATCH") {
      if (!manager) return refused(403, "Forbidden");
      if (body.revision !== now.revision)
        return refused(409, "RevisionConflict");
      m.access.set(id, {
        audience: body.audience,
        revision: `${now.revision}+`,
      });
    }
    return [200, { ...(m.access.get(id) ?? now), canManage: manager }];
  }
  if (on("GET", /^\/schedules\/definitions$/))
    return m.undeclared ? refused(409, "AccountRequired") : [200, m.schedules];
  let x = on("PATCH", /^\/schedules\/([^/]+)$/);
  if (x) {
    // The same name is asked for apart, as the app's own or as the person's: the wrong one is not there.
    const s = m.schedules.find(
      (d: { name: unknown; scope: unknown }) =>
        d.name === x![1] && d.scope === (body.scope ?? "user"),
    );
    if (!s) return refused(404, "NotFound");
    s.settings = {
      ...s.settings,
      id: `sch_${s.name}`,
      enabled: body.enabled,
      nextAt: "2026-12-03T09:30:00.000Z",
      ...(body.approvalMode ? { approvalMode: body.approvalMode } : {}),
    };
    return [200, s];
  }
  x = on("POST", /^\/schedules\/([^/]+)\/run$/);
  if (x) {
    m.scheduled.unshift({
      id: `srun_${m.scheduled.length + 1}`,
      scheduleId: `sch_${x[1]}`,
      status: "succeeded",
      finishedAt: "2026-12-02T12:00:00.000Z",
    });
    return [200, {}];
  }
  if (on("GET", /^\/webhook-definitions$/))
    return m.undeclared
      ? refused(409, "AccountRequired")
      : [
          200,
          [
            {
              name: "issueEvents",
              account: "account",
              configSchema: {
                type: "object",
                properties: { project: { type: "string" } },
                required: ["project"],
              },
            },
          ],
        ];
  if (on("GET", /^\/webhook-sources$/))
    return [
      200,
      m.undeclared
        ? []
        : [
            {
              account: "acc_hooks",
              label: "Acme team",
              providerName: m.provider,
              config: m.config,
            },
          ],
    ];
  if (on("GET", /^\/webhooks$/)) return [200, m.hooks];
  if (on("PUT", /^\/webhook-sources\/acc_hooks\/config$/)) {
    m.config = body.config;
    for (const h of m.hooks) if (h.status !== "stopped") h.status = "disabled";
    m.hooks.push({
      id: `whk_${m.hooks.length + 1}`,
      name: "issueEvents",
      sourceAccount: "acc_hooks",
      status: "setup-required",
      failure: null,
    });
    return [200, {}];
  }
  x = on("POST", /^\/webhooks\/([^/]+)\/reconcile$/);
  if (x) {
    const hook = m.hooks.find((h: { id: unknown }) => h.id === x[1]);
    if (!hook) return refused(404, "NotFound");
    Object.assign(hook, { status: "active", failure: null });
    return [200, hook];
  }

  const work = () => ({
    revision: { commit: `c${m.commit}` },
    canEdit: manager,
    files: m.files,
  });
  if (on("GET", /^\/workspace$/)) return [200, work()];
  if (on("GET", /^\/deployments$/)) return [200, m.versions];
  if (on("POST", /^\/commits$/)) {
    if (!manager) return refused(403, "Forbidden");
    if (body.expected !== `c${m.commit}`)
      return refused(409, "RevisionConflict");
    m.commit += 1;
    m.files = body.files;
    return [200, work()];
  }
  if (on("POST", /^\/deploy$/)) {
    if (m.files[0]!.content.includes("{{"))
      return [
        422,
        {
          _tag: "VersionBuildFailed",
          message: "index.ts:1:17: Expected identifier",
        },
      ];
    const n = m.versions.length + 1;
    m.versions.unshift({
      id: `dep_${n}`,
      createdAt: "2026-12-02T10:00:00.000Z",
    });
    m.live = `dep_${n}`;
    return [200, {}];
  }
  if (on("POST", /^\/activate$/)) {
    if (body.expectedDeployment !== m.live)
      return refused(409, "RevisionConflict");
    m.live = body.deployment;
    return [200, {}];
  }
  return null;
}
