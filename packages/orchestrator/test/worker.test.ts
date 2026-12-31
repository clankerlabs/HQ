import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { runProgram } from "./helpers/pulumi-monitor.ts";
import { orchestrator, DURABLE_SCRIPT_SUFFIX } from "../src/index.ts";
import {
  REPO_ROOT_ENV,
  pendingMigrations,
  resolveRepoPath,
} from "../src/components/worker.ts";
import { installMocks } from "./helpers/pulumi-mock.ts";

before(async () => {
  await installMocks();
});

const SPECIAL_KEY = "4dabf18193072939515e22adb298388d";
const SECRET_MARKER = "1b47061264138c4ac30d75fd1eb44270";

const dir = tempDir("worker-test-");
const moduleFile = path.join(dir, "api.mjs");
fs.writeFileSync(
  moduleFile,
  "export default { fetch() { return new Response('ok'); } };\n",
);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A property holding a secret arrives wrapped; a list that carries one is a secret as a whole. */
function bindingsOf(inputs: Record<string, unknown>): {
  wrapped: boolean;
  list: Binding[];
} {
  const b = inputs.bindings as unknown;
  const w = b as Record<string, unknown>;
  if (w[SPECIAL_KEY] === SECRET_MARKER)
    return { wrapped: true, list: w.value as Binding[] };
  return { wrapped: false, list: b as Binding[] };
}

interface Binding {
  name: string;
  type: string;
  [k: string]: unknown;
}

const base = {
  accountId: "acct",
  scriptName: "demo-api",
  module: moduleFile,
  compatibilityDate: "2025-01-01",
};

const HISTORY = [
  { tag: "v1", newSqliteClasses: ["Room"] },
  { tag: "v2", newClasses: ["Lobby"] },
  { tag: "v3", renamedClasses: [{ from: "Lobby", to: "Hall" }] },
];

describe("Worker", () => {
  it("uploads the built module under the script name with every binding kind", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("api", {
        ...base,
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          vars: { APP_ENV: "staging" },
          secrets: { KEY: "s3cr3t-value-123" },
          secretsStore: { KMS: { storeId: "store-1", secretName: "kms-key" } },
          r2: { BLOBS: "demo-blobs" },
          hyperdrive: { DB: "hd-1" },
          kv: { CACHE: "kv-1" },
          services: { OTHER: "demo-other" },
          sendEmail: {
            MAIL: {},
            ONE: { destinationAddress: "ops@example.com" },
          },
          durableObjects: {
            ROOM: "Room",
            FOREIGN: { className: "X", scriptName: "other" },
          },
        },
        durableObjects: { migrations: HISTORY.slice(0, 1) },
      });
      return {};
    });
    const script = run.byName(`api${DURABLE_SCRIPT_SUFFIX}`);
    assert.equal(script.type, "cloudflare:index/workersScript:WorkersScript");
    assertParts(script.inputs, {
      accountId: "acct",
      scriptName: "demo-api",
      mainModule: "api.mjs",
      compatibilityDate: "2025-01-01",
      compatibilityFlags: ["nodejs_compat"],
    });
    assert.equal((script.inputs.compatibilityFlags as unknown[]).length, 1);
    assert.match(String(script.inputs.contentSha256), /^[0-9a-f]{64}$/);
    const by = Object.fromEntries(
      bindingsOf(script.inputs).list.map((b) => [b.name, b]),
    );
    assertParts(by.APP_ENV, {
      type: "plain_text",
      text: "staging",
    });
    assertParts(by.KMS, {
      type: "secrets_store_secret",
      storeId: "store-1",
      secretName: "kms-key",
    });
    assertParts(by.BLOBS, {
      type: "r2_bucket",
      bucketName: "demo-blobs",
    });
    assertParts(by.DB, { type: "hyperdrive", id: "hd-1" });
    assertParts(by.CACHE, {
      type: "kv_namespace",
      namespaceId: "kv-1",
    });
    assertParts(by.OTHER, {
      type: "service",
      service: "demo-other",
    });
    assert.deepEqual(by.MAIL, { name: "MAIL", type: "send_email" });
    assertParts(by.ONE, {
      type: "send_email",
      destinationAddress: "ops@example.com",
    });
    assertParts(by.ROOM, {
      type: "durable_object_namespace",
      className: "Room",
    });
    assertParts(by.FOREIGN, {
      className: "X",
      scriptName: "other",
    });
  });

  it("sends a secret binding as a secret, never as plain text", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("secretive", {
        ...base,
        bindings: { secrets: { KEY: "s3cr3t-value-123" } },
      });
      return {};
    });
    const { wrapped, list } = bindingsOf(run.byName("secretive-script").inputs);
    // The whole list is sent as a secret, so the value never shows in a plan or the state's readable part.
    assert.equal(wrapped, true);
    assertParts(
      list.find((b) => b.name === "KEY"),
      {
        type: "secret_text",
        text: "s3cr3t-value-123",
      },
    );
  });

  it("a stateless Worker is unprotected, named `<name>-script`, and sends no migrations", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("plain", base);
      return {};
    });
    const script = run.byName("plain-script");
    assert.equal(script.protect, false);
    assert.ok(!("migrations" in script.inputs));
  });

  it("a Worker with Durable Objects is protected and carries the durable marker", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("rooms", {
        ...base,
        durableObjects: { migrations: HISTORY.slice(0, 1) },
      });
      return {};
    });
    assert.equal(run.byName(`rooms${DURABLE_SCRIPT_SUFFIX}`).protect, true);
  });

  it("a first deploy runs every migration step; an adopted script runs only the later ones", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("fresh", {
        ...base,
        durableObjects: { migrations: HISTORY },
      });
      new orchestrator.Worker("adopted", {
        ...base,
        durableObjects: { migrations: HISTORY, adoptedTag: "v2" },
      });
      new orchestrator.Worker("current", {
        ...base,
        durableObjects: { migrations: HISTORY, adoptedTag: "v3" },
      });
      return {};
    });
    const fresh = run.byName(`fresh${DURABLE_SCRIPT_SUFFIX}`).inputs as {
      migrations: Record<string, unknown[]>;
    };
    assertParts(fresh.migrations, {
      newTag: "v3",
      newSqliteClasses: ["Room"],
      newClasses: ["Lobby"],
      renamedClasses: [{ from: "Lobby", to: "Hall" }],
    });
    assert.equal(fresh.migrations.newSqliteClasses!.length, 1);
    assert.equal(fresh.migrations.newClasses!.length, 1);
    assert.equal(fresh.migrations.renamedClasses!.length, 1);
    assert.ok(!("oldTag" in fresh.migrations));

    const adopted = run.byName(`adopted${DURABLE_SCRIPT_SUFFIX}`).inputs as {
      migrations: Record<string, unknown[]>;
    };
    assertParts(adopted.migrations, {
      oldTag: "v2",
      newTag: "v3",
      renamedClasses: [{ from: "Lobby", to: "Hall" }],
    });
    assert.equal(adopted.migrations.renamedClasses!.length, 1);
    assert.ok(!("newSqliteClasses" in adopted.migrations));
    assert.ok(!("newClasses" in adopted.migrations));

    const current = run.byName(`current${DURABLE_SCRIPT_SUFFIX}`).inputs;
    assert.ok(!("migrations" in current));
  });

  it("refuses an adopted tag the history does not hold, naming the list", () => {
    assert.throws(() => pendingMigrations(HISTORY, "v9"), {
      message: /v9.*v1, v2, v3/,
    });
  });

  it("refuses a repeated tag, a missing module, a duplicate binding and an unowned class", async () => {
    assert.throws(
      () => pendingMigrations([{ tag: "v1" }, { tag: "v1" }], undefined),
      { message: /twice/ },
    );
    await assert.rejects(
      runProgram(async () => {
        new orchestrator.Worker("nomodule", {
          ...base,
          module: path.join(dir, "missing.mjs"),
        });
        return {};
      }),
      { message: /does not exist/ },
    );
    await assert.rejects(
      runProgram(async () => {
        new orchestrator.Worker("dup", {
          ...base,
          bindings: { vars: { A: "1" }, kv: { A: "kv" } },
        });
        return {};
      }),
      { message: /used twice/ },
    );
    await assert.rejects(
      runProgram(async () => {
        new orchestrator.Worker("noclass", {
          ...base,
          bindings: { durableObjects: { ROOM: "Room" } },
        });
        return {};
      }),
      { message: /no migration creates/ },
    );
  });

  it("registers routes and custom domains pointing at the script", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("edge", {
        ...base,
        routes: [{ zoneId: "zone-1", pattern: "api.example.com/*" }],
        domains: [{ zoneId: "zone-1", hostname: "api.example.com" }],
      });
      return {};
    });
    assertParts(run.byName("edge-route-0").inputs, {
      zoneId: "zone-1",
      pattern: "api.example.com/*",
    });
    assertParts(run.byName("edge-domain-api-example-com").inputs, {
      accountId: "acct",
      hostname: "api.example.com",
    });
  });

  it("manages a script's cron schedules as one resource bound to the script", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("tick", {
        ...base,
        triggers: { crons: ["0 6 * * *", "*/15 * * * *"] },
      });
      return {};
    });
    assertParts(run.byName("tick-cron").inputs, {
      accountId: "acct",
      schedules: [{ cron: "0 6 * * *" }, { cron: "*/15 * * * *" }],
    });
  });

  it("leaves the schedules alone when none are declared: no cron resource is made", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("quiet", base);
      return {};
    });
    assert.throws(() => run.byName("quiet-cron"), {
      message: /no resource named quiet-cron/,
    });
  });

  it("refuses a cron that is not five fields, before anything is uploaded", async () => {
    await assert.rejects(
      runProgram(async () => {
        new orchestrator.Worker("bad", {
          ...base,
          triggers: { crons: ["0 6 * *"] },
        });
        return {};
      }),
      { message: /cron `0 6 \* \*` is not a five-field schedule/ },
    );
  });

  it("renders the golden resource names", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Worker("api", {
        ...base,
        durableObjects: { migrations: HISTORY },
        routes: [{ zoneId: "z", pattern: "api.example.com/*" }],
        domains: [{ zoneId: "z", hostname: "api.example.com" }],
      });
      new orchestrator.Worker("static", base);
      return {};
    });
    const rendered = JSON.stringify(
      run.resources
        .filter((r) => r.type.startsWith("cloudflare:"))
        .map((r) => ({ type: r.type, name: r.name, protect: r.protect })),
      null,
      2,
    );
    const file = path.join(
      import.meta.dirname,
      "fixtures",
      "worker-names.golden.json",
    );
    if (process.env.UPDATE_GOLDEN === "1")
      fs.writeFileSync(file, `${rendered}\n`);
    assert.equal(`${rendered}\n`, fs.readFileSync(file, "utf8"));
  });
});

describe("a relative module", () => {
  it("is read from the repository's root (ORCHESTRATOR_REPO_ROOT), not from where the engine runs", () => {
    assert.equal(
      resolveRepoPath("/abs/x.mjs", { [REPO_ROOT_ENV]: "/repo" }),
      "/abs/x.mjs",
    );
    assert.equal(
      resolveRepoPath("worker/index.mjs", { [REPO_ROOT_ENV]: "/repo" }),
      "/repo/worker/index.mjs",
    );
    assert.equal(resolveRepoPath("w.mjs", {}), path.resolve("w.mjs"));
  });

  it("uploads the file under the root, and a missing one names what was asked for", async () => {
    fs.mkdirSync(path.join(dir, "worker"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "worker", "index.mjs"),
      "export default {};\n",
    );
    process.env[REPO_ROOT_ENV] = dir;
    try {
      const { run } = await runProgram(async () => {
        new orchestrator.Worker("rel", {
          ...base,
          module: "worker/index.mjs",
        });
        return {};
      });
      assert.equal(
        run.resources.some((r) => r.type.includes("WorkersScript")),
        true,
      );
      await assert.rejects(
        runProgram(async () => {
          new orchestrator.Worker("gone", {
            ...base,
            module: "worker/none.mjs",
          });
          return {};
        }),
        { message: /`worker\/none.mjs` does not exist/ },
      );
    } finally {
      delete process.env[REPO_ROOT_ENV];
    }
  });
});
