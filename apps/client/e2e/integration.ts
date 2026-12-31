// apps/client/e2e/integration.ts -- the fake integration of gateway's own suite
// (apps/gateway/test/fake-integration.ts: the issuer, a consent page that agrees
// at once, and the API of docs/integrations.md), typed for the browser tests and
// the screens script, with the gateway settings that declare it.

import path from "node:path";

import { GATEWAY } from "./harness.ts";

export const NAME = "tools";
export const LABEL = "Tools";
export const KEYS = {
  GATEWAY_CONNECT_KEY: "0123456789abcdef0123456789abcdef".repeat(2),
};
/** The app every workflow of the fake is in. */
export const WORKFLOWS_APP = "app_workflows";
/** A workflow as the sheet's menu names it (src/composer/run-workflow.ts `workflowKey`). */
export const pick = (workflow: string): string =>
  JSON.stringify([WORKFLOWS_APP, workflow]);

/** One call the fake's API took. */
export interface Call {
  method: string;
  path: string;
  bearer: string;
  body?: unknown;
}

export interface FakeIntegration {
  url: string;
  calls: Call[];
  exchanges: Record<string, string>[];
  runs: Map<string, { id: string; workflow: string; status: string }>;
  state: {
    who?: string;
    role: string;
    refuse: Record<string, { status: number; code: string }>;
    auth: Record<string, unknown>;
    clients: {
      id?: string;
      issuer?: string;
      revision?: number;
      clientId: string;
      clientSecret: string | null;
    }[];
    managed: {
      made: {
        id: string;
        schedule: { settings: { enabled: boolean } | null };
        ran: number;
        accounts: { hq?: { address: string; key: string } };
      }[];
      files: { content: string }[];
      hooks: { id: string; status: string }[];
      groups: { name: string; memberIds: string[] }[];
      access: Map<string, { audience: { kind: string } }>;
    };
  };
  entry(options: {
    name: string;
    label: string;
    manage?: true;
  }): Record<string, unknown>;
  close(): Promise<void>;
}

interface Module {
  CONTRACT: { context: unknown; inventory: unknown };
  SCOPES: string[];
  startFakeIntegration(): Promise<FakeIntegration>;
}

export const { CONTRACT, SCOPES, startFakeIntegration } = (await import(
  path.join(GATEWAY, "test", "fake-integration.ts")
)) as Module;

/** How accounts are connected at an integration that says so: an OAuth app the team saves once, or a token typed in. */
export const WAYS = {
  oauth: {
    type: "oauth2",
    clientGuide: "Open **Developer settings** and make an integration.",
  },
  key: {
    type: "secrets",
    label: "API token",
    fields: {
      type: "object",
      properties: {
        token: {
          type: "string",
          title: "Token",
          description: "From your account settings.",
        },
      },
      required: ["token"],
    },
  },
};

/** Sign-ins whose app the team makes with less than typing it in: GitHub makes it at a press, Google hands over a file. */
export const MADE = {
  button: (github: string) => ({
    oauth: {
      type: "oauth2",
      label: "GitHub",
      tokenUrl: `${github}/login/oauth/access_token`,
    },
  }),
  file: {
    oauth: {
      type: "oauth2",
      label: "Google",
      tokenUrl: "https://accounts.google.com",
    },
  },
};

/** What an agent asks, as gateway answers it. */
export const ASK = {
  status: "pending",
  approval: true,
  app: "Mail",
  tool: "send",
  input: { to: "ana@example.com", text: "The report is ready." },
  fields: [],
  remember: ["session"],
};

/** The rows of the tools server beside the gateway, which the harness does not run: the person's agents, and the person. */
export const HOSTED_ROWS = {
  servers: [
    {
      name: "team-tools",
      label: "Connectors",
      service: "Connectors",
      purpose: "agents",
      hosted: true,
      connected: true,
    },
    {
      name: NAME,
      label: "Connectors",
      service: "Connectors",
      purpose: "app",
      hosted: true,
      connected: true,
    },
  ],
};
/** What the app reads of the team's own connectors: who may add one, and what is there. */
export const hostedApps = (
  managers: string[],
  canManage: boolean,
  apps: unknown[] = [],
) => ({
  organization: { id: "org_1", name: "Acme" },
  canManage,
  manages: true,
  managers,
  apps,
});
/** One connector as gateway answers it: `account` is whose it uses, null while it needs one. */
export const connector = (
  name: string,
  account: string | null,
  shared = false,
) => ({
  id: `app_${name.toLowerCase()}`,
  name,
  accounts: account
    ? [{ id: `acc_${name.toLowerCase()}`, label: account }]
    : [],
  needs: [
    { requirement: "account", name, shared, connected: account !== null },
  ],
});

/** The runs asked for so far, with what each was started with. */
export const started = (it: FakeIntegration): Call[] =>
  it.calls.filter(
    (c) => c.method === "POST" && c.path.endsWith("/workflow-runs"),
  );

/** The harness's gateway options that declare the fake. */
export const declared = (
  it: FakeIntegration,
  more: { manage?: true } = {},
) => ({
  settings: {
    GATEWAY_CONNECT_SERVERS: JSON.stringify([
      it.entry({ name: NAME, label: LABEL, ...more }),
    ]),
  },
  secrets: KEYS,
});
