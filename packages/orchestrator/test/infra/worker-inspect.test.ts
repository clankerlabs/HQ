import * as os from "node:os";
import * as path from "node:path";
import { run } from "../../src/cli.js";
import type { SstRunner } from "../../src/infra/driver.js";
import { encodeSecretName } from "../../src/infra/names.js";
import {
  inspectWorkers,
  renderWorkerInspection,
} from "../../src/infra/worker-inspect.js";

/**
 * `orchestrator infra worker inspect`: the live facts a wrangler-deployed Worker's
 * declaration is written from. The
 * Cloudflare API is faked; no run touches the network, and nothing here prints
 * the token.
 */
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const TOKEN = "cf-token-secret-value-9";
const CONFIG = path.join(__dirname, "fixtures", "orchestrator.config.ts");

const SCRIPTS = [
  {
    id: "sandbox",
    migration_tag: "v1",
    compatibility_date: "2025-01-01",
    compatibility_flags: ["nodejs_compat"],
    handlers: ["fetch"],
    exports: {
      SandboxDO: { type: "durable_object", storage: "sqlite" },
      Entry: { type: "worker_entrypoint", storage: "" },
    },
    routes: [
      { id: "r1", pattern: "sandbox.example.test/*", script: "sandbox" },
    ],
    modified_on: "2026-11-20T10:00:00Z",
  },
  {
    id: "workspace",
    migration_tag: "v3",
    compatibility_date: "2025-01-01",
    handlers: ["fetch", "scheduled"],
    exports: [
      { name: "WorkspaceDO", type: "durable_object", storage: "sqlite" },
      { name: "ChatDO", type: "durable_object", storage: "sqlite" },
    ],
    routes: [],
  },
  { id: "marketplace", compatibility_date: "2024-09-23", handlers: ["fetch"] },
];

const DOMAINS = [
  {
    hostname: "sandbox.example.test",
    service: "sandbox",
    environment: "production",
  },
  {
    hostname: "other.example.test",
    service: "not-ours",
    environment: "production",
  },
];

interface Call {
  url: string;
  method: string;
  authorization: string;
}

function cloudflare(
  over: { domains?: "fail" | typeof DOMAINS; status?: number } = {},
) {
  const calls: Call[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const f = (async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init.method ?? "GET",
      authorization: headers.authorization ?? "",
    });
    if (over.status && over.status !== 200)
      return json(over.status, {
        success: false,
        errors: [{ code: 10000, message: "Authentication error" }],
      });
    if (url.endsWith("/workers/scripts"))
      return json(200, { success: true, errors: [], result: SCRIPTS });
    if (url.endsWith("/workers/domains"))
      return over.domains === "fail"
        ? json(500, { success: false, errors: [{ message: "boom" }] })
        : json(200, {
            success: true,
            errors: [],
            result: over.domains ?? DOMAINS,
          });
    return json(404, { success: false, errors: [{ message: "no route" }] });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe("inspectWorkers", () => {
  it("reads each script's migration tag, Durable Object classes and routes, with GETs only", async () => {
    const cf = cloudflare();
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cf.fetch,
    });
    const by = Object.fromEntries(r.workers.map((w) => [w.name, w]));
    expect(Object.keys(by)).toEqual(["marketplace", "sandbox", "workspace"]);

    expect(by.sandbox).toMatchObject({
      migrationTag: "v1",
      compatibilityDate: "2025-01-01",
      compatibilityFlags: ["nodejs_compat"],
      routes: ["sandbox.example.test/*"],
    });
    // the entrypoint has no storage kind: it is an export, not a Durable Object
    expect(by.sandbox?.durableObjects).toEqual([
      { name: "SandboxDO", type: "durable_object", storage: "sqlite" },
    ]);
    expect(by.sandbox?.exports.map((e) => e.name)).toEqual([
      "Entry",
      "SandboxDO",
    ]);

    // a list-shaped `exports` reads the same as a keyed one, sorted by name
    expect(by.workspace?.migrationTag).toBe("v3");
    expect(by.workspace?.durableObjects.map((d) => d.name)).toEqual([
      "ChatDO",
      "WorkspaceDO",
    ]);

    // a script that never had a migration reports none
    expect(by.marketplace?.migrationTag).toBe("");
    expect(by.marketplace?.durableObjects).toEqual([]);

    expect(cf.calls.length).toBeGreaterThan(0);
    for (const c of cf.calls) {
      expect(c.method).toBe("GET");
      expect(c.authorization).toBe(`Bearer ${TOKEN}`);
      expect(c.url).toContain(`/accounts/${ACCOUNT}/workers/`);
    }
  });

  it("keeps only the scripts asked for, and names one the account does not hold", async () => {
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      only: ["sandbox", "sandbxo"],
      fetch: cloudflare().fetch,
    });
    expect(r.workers.map((w) => w.name)).toEqual(["sandbox"]);
    expect(r.missing).toEqual(["sandbxo"]);
  });

  it("lists the custom domains of the scripts it reports and no others", async () => {
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cloudflare().fetch,
    });
    expect(r.customDomains).toEqual([
      {
        hostname: "sandbox.example.test",
        service: "sandbox",
        environment: "production",
      },
    ]);
  });

  it("still answers when the domains cannot be read, and says so", async () => {
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cloudflare({ domains: "fail" }).fetch,
    });
    expect(r.workers).toHaveLength(3);
    expect(r.customDomains).toEqual([]);
    expect(r.notes.join(" ")).toMatch(
      /custom domains were not read: .*HTTP 500.*boom/,
    );
  });

  it("refuses with Cloudflare's own words and the permission it needs, never the token", async () => {
    const p = inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cloudflare({ status: 403 }).fetch,
    });
    await expect(p).rejects.toThrow(/HTTP 403: Authentication error/);
    await expect(p).rejects.toThrow(/Workers Scripts: Read/);
    await expect(p).rejects.not.toThrow(TOKEN);
  });
});

describe("renderWorkerInspection", () => {
  it("says a Durable Object Worker's classes are not listed here, rather than hiding them", async () => {
    // The live list endpoint carries the migration tag but no exports: the
    // classes must come from the wrangler history, and the output must say so.
    const cf = cloudflare();
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cf.fetch,
    });
    const bare = {
      ...r,
      workers: r.workers.map((w) => ({
        ...w,
        exports: [],
        durableObjects: [],
      })),
    };
    const text = renderWorkerInspection(bare).join("\n");
    expect(text).toContain(
      "workspace  (Durable Objects: needs the migration tag below)",
    );
    expect(text).toContain(
      "Durable Object classes: not reported by this endpoint",
    );
    // marketplace has no Durable Object history, and still says so
    expect(text).toContain(
      "migration tag: (none: no Durable Object migration applied)",
    );
  });

  it("prints the tag, the classes with their storage kind and the routes: names and tags only", async () => {
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cloudflare().fetch,
    });
    const text = renderWorkerInspection(r).join("\n");
    expect(text).toContain(
      "sandbox  (Durable Objects: needs the migration tag below)",
    );
    expect(text).toContain("migration tag: v1");
    expect(text).toContain("Durable Object classes: SandboxDO (sqlite)");
    expect(text).toContain("routes: sandbox.example.test/*");
    expect(text).toContain(
      "migration tag: (none: no Durable Object migration applied)",
    );
    expect(text).toContain("sandbox.example.test -> sandbox (production)");
    expect(text).not.toContain(TOKEN);
  });
});

describe("infra worker inspect (the verb)", () => {
  const stored: Record<string, string> = {
    cloudflareApiToken: TOKEN,
    cloudflareAccountId: ACCOUNT,
  };
  const infraRun: SstRunner = async (args) => {
    if (args[0] === "secret" && args[1] === "list")
      return {
        code: 0,
        stderr: "",
        stdout: `# fixture-app/staging\n${Object.entries(stored)
          .map(([k, v]) => `${encodeSecretName(k)}=${v}`)
          .join("\n")}\n`,
      };
    return { code: 0, stdout: "", stderr: "" };
  };
  const env = {
    REPLICATOR_STATE_TOKEN: "state-token-value",
    ORCHESTRATOR_WORKDIR: os.tmpdir(),
  };
  const drive = async (extra: string[], cf = cloudflare()) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(
      [
        "infra",
        "worker",
        "inspect",
        "--config",
        CONFIG,
        "--stage",
        "staging",
        ...extra,
      ],
      {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        env,
        fetch: cf.fetch,
        infraRun,
      },
    );
    return { code, out: out.join("\n"), err: err.join("\n"), cf };
  };

  it("reads the stage's stored token and account, and prints JSON with --json", async () => {
    const r = await drive(["--json"]);
    expect(r.code).toBe(0);
    const json = JSON.parse(
      r.out
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .pop()!,
    );
    expect(json.account).toBe(ACCOUNT);
    expect(json.workers.map((w: { name: string }) => w.name)).toEqual([
      "marketplace",
      "sandbox",
      "workspace",
    ]);
    expect(r.cf.calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(
      true,
    );
    expect(r.out + r.err).not.toContain(TOKEN);
  });

  it("exits 1 when a --only name is not in the account", async () => {
    const r = await drive(["--only", "sandbox,typo"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("not found in the account: typo");
  });

  it("says which stored name is missing instead of calling Cloudflare", async () => {
    delete stored.cloudflareApiToken;
    try {
      const r = await drive([]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("cloudflareApiToken is not stored");
      expect(r.cf.calls).toEqual([]);
    } finally {
      stored.cloudflareApiToken = TOKEN;
    }
  });

  it("takes other stored names and an explicit account from flags", async () => {
    stored.cfToken = TOKEN;
    try {
      const r = await drive([
        "--token-secret",
        "cfToken",
        "--account",
        "abc123",
        "--json",
      ]);
      expect(r.code).toBe(0);
      expect(r.cf.calls[0]?.url).toContain("/accounts/abc123/workers/scripts");
    } finally {
      delete stored.cfToken;
    }
  });

  it("refuses an unknown sub-verb", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(
      [
        "infra",
        "worker",
        "frobnicate",
        "--config",
        CONFIG,
        "--stage",
        "staging",
      ],
      { out: (s) => out.push(s), err: (s) => err.push(s), env, infraRun },
    );
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("infra worker inspect");
  });
});
