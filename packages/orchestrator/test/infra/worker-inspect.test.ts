import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../../src/cli.ts";
import { fakeSecretStore } from "../helpers/fake-infra.ts";
import {
  inspectWorkers,
  renderWorkerInspection,
} from "../../src/infra/worker-inspect.ts";

/**
 * `orchestrator infra worker inspect`: the live facts a wrangler-deployed Worker's
 * declaration is written from. The
 * Cloudflare API is faked; no run touches the network, and nothing here prints
 * the token.
 */
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const TOKEN = "cf-token-secret-value-9";
const CONFIG = path.join(
  import.meta.dirname,
  "fixtures",
  "orchestrator.config.ts",
);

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
    assert.deepEqual(Object.keys(by), ["marketplace", "sandbox", "workspace"]);

    assertParts(by.sandbox, {
      migrationTag: "v1",
      compatibilityDate: "2025-01-01",
      compatibilityFlags: ["nodejs_compat"],
      routes: ["sandbox.example.test/*"],
    });
    assert.equal(by.sandbox!.compatibilityFlags.length, 1);
    assert.equal(by.sandbox!.routes.length, 1);
    // the entrypoint has no storage kind: it is an export, not a Durable Object
    assert.deepEqual(by.sandbox?.durableObjects, [
      { name: "SandboxDO", type: "durable_object", storage: "sqlite" },
    ]);
    assert.deepEqual(
      by.sandbox?.exports.map((e) => e.name),
      ["Entry", "SandboxDO"],
    );

    // a list-shaped `exports` reads the same as a keyed one, sorted by name
    assert.equal(by.workspace?.migrationTag, "v3");
    assert.deepEqual(
      by.workspace?.durableObjects.map((d) => d.name),
      ["ChatDO", "WorkspaceDO"],
    );

    // a script that never had a migration reports none
    assert.equal(by.marketplace?.migrationTag, "");
    assert.deepEqual(by.marketplace?.durableObjects, []);

    assert.ok(cf.calls.length > 0);
    for (const c of cf.calls) {
      assert.equal(c.method, "GET");
      assert.equal(c.authorization, `Bearer ${TOKEN}`);
      assert.ok(c.url.includes(`/accounts/${ACCOUNT}/workers/`), c.url);
    }
  });

  it("keeps only the scripts asked for, and names one the account does not hold", async () => {
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      only: ["sandbox", "sandbxo"],
      fetch: cloudflare().fetch,
    });
    assert.deepEqual(
      r.workers.map((w) => w.name),
      ["sandbox"],
    );
    assert.deepEqual(r.missing, ["sandbxo"]);
  });

  it("lists the custom domains of the scripts it reports and no others", async () => {
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cloudflare().fetch,
    });
    assert.deepEqual(r.customDomains, [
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
    assert.equal(r.workers.length, 3);
    assert.deepEqual(r.customDomains, []);
    assert.match(
      r.notes.join(" "),
      /custom domains were not read: .*HTTP 500.*boom/,
    );
  });

  it("refuses with Cloudflare's own words and the permission it needs, never the token", async () => {
    const p = inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cloudflare({ status: 403 }).fetch,
    });
    await assert.rejects(p, { message: /HTTP 403: Authentication error/ });
    await assert.rejects(p, { message: /Workers Scripts: Read/ });
    await assert.rejects(p, (e: Error) => !e.message.includes(TOKEN));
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
    assert.ok(
      text.includes(
        "workspace  (Durable Objects: needs the migration tag below)",
      ),
      text,
    );
    assert.ok(
      text.includes("Durable Object classes: not reported by this endpoint"),
      text,
    );
    // marketplace has no Durable Object history, and still says so
    assert.ok(
      text.includes(
        "migration tag: (none: no Durable Object migration applied)",
      ),
      text,
    );
  });

  it("prints the tag, the classes with their storage kind and the routes: names and tags only", async () => {
    const r = await inspectWorkers({
      accountId: ACCOUNT,
      token: TOKEN,
      fetch: cloudflare().fetch,
    });
    const text = renderWorkerInspection(r).join("\n");
    assert.ok(
      text.includes(
        "sandbox  (Durable Objects: needs the migration tag below)",
      ),
      text,
    );
    assert.ok(text.includes("migration tag: v1"), text);
    assert.ok(
      text.includes("Durable Object classes: SandboxDO (sqlite)"),
      text,
    );
    assert.ok(text.includes("routes: sandbox.example.test/*"), text);
    assert.ok(
      text.includes(
        "migration tag: (none: no Durable Object migration applied)",
      ),
      text,
    );
    assert.ok(
      text.includes("sandbox.example.test -> sandbox (production)"),
      text,
    );
    assert.ok(!text.includes(TOKEN), text);
  });
});

describe("infra worker inspect (the verb)", () => {
  const stored: Record<string, string> = {
    cloudflareApiToken: TOKEN,
    cloudflareAccountId: ACCOUNT,
  };
  const infra = fakeSecretStore(stored).io;
  const env = {
    REPLICATOR_STATE_TOKEN: "state-token-value",
    ORCHESTRATOR_WORKDIR: tempDir("wd-"),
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
        infra,
      },
    );
    return { code, out: out.join("\n"), err: err.join("\n"), cf };
  };

  it("reads the stage's stored token and account, and prints JSON with --json", async () => {
    const r = await drive(["--json"]);
    assert.equal(r.code, 0);
    const json = JSON.parse(
      r.out
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .pop()!,
    );
    assert.equal(json.account, ACCOUNT);
    assert.deepEqual(
      json.workers.map((w: { name: string }) => w.name),
      ["marketplace", "sandbox", "workspace"],
    );
    assert.equal(
      r.cf.calls.every((c) => c.authorization === `Bearer ${TOKEN}`),
      true,
    );
    assert.ok(!(r.out + r.err).includes(TOKEN));
  });

  it("exits 1 when a --only name is not in the account", async () => {
    const r = await drive(["--only", "sandbox,typo"]);
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("not found in the account: typo"), r.out);
  });

  it("says which stored name is missing instead of calling Cloudflare", async () => {
    delete stored.cloudflareApiToken;
    try {
      const r = await drive([]);
      assert.equal(r.code, 1);
      assert.ok(r.err.includes("cloudflareApiToken is not stored"), r.err);
      assert.deepEqual(r.cf.calls, []);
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
      assert.equal(r.code, 0);
      assert.ok(
        r.cf.calls[0]?.url?.includes("/accounts/abc123/workers/scripts"),
      );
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
      { out: (s) => out.push(s), err: (s) => err.push(s), env, infra },
    );
    assert.equal(code, 2);
    assert.ok(err.join("\n").includes("infra worker inspect"));
  });
});
