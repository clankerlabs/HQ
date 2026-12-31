import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import * as pulumi from "@pulumi/pulumi";
import { resolve, runProgram } from "./helpers/pulumi-monitor.ts";
import { orchestrator } from "../src/index.ts";
import { installMocks } from "./helpers/pulumi-mock.ts";

before(async () => {
  await installMocks();
});

/**
 * What a secret input looks like to the mock provider: the engine's secret
 * wrapper (`{ <special key>: <secret marker>, value }`), not the bare value.
 */
const SPECIAL_KEY = "4dabf18193072939515e22adb298388d";
const SECRET_MARKER = "1b47061264138c4ac30d75fd1eb44270";

/** The inner value of a secret input; fails when the input was NOT sent as a secret. */
function secretValue(v: unknown): unknown {
  const wrapped = v as Record<string, unknown>;
  assert.equal(wrapped[SPECIAL_KEY], SECRET_MARKER);
  return wrapped.value;
}
const RANGES = ["173.245.48.0/20", "2400:cb00::/32"];
const EVERYWHERE = ["0.0.0.0/0", "::/0"];

interface Rule {
  direction: string;
  protocol: string;
  port?: string;
  sourceIps: string[];
}

function rulesOf(inputs: Record<string, unknown>): Rule[] {
  return inputs.rules as Rule[];
}

describe("Server", () => {
  const args = {
    sshPublicKey: "ssh-ed25519 AAAA test",
    cloudflareRanges: RANGES,
    serverType: "cx22",
    location: "hel1",
  };

  it("registers a key, a firewall and a server under names derived from the component", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", args);
      return {};
    });
    assert.equal(
      run.byName("origin-ssh-key").type,
      "hcloud:index/sshKey:SshKey",
    );
    assert.equal(
      run.byName("origin-firewall").type,
      "hcloud:index/firewall:Firewall",
    );
    assert.equal(
      run.byName("origin-server").type,
      "hcloud:index/server:Server",
    );
    assertParts(run.byName("origin-ssh-key").inputs, {
      name: "origin-key",
      publicKey: "ssh-ed25519 AAAA test",
    });
    assertParts(run.byName("origin-firewall").inputs, {
      name: "origin-firewall",
    });
  });

  it("opens only ping and 80/443 from the given ranges, and never 22 by default", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", args);
      return {};
    });
    const rules = rulesOf(run.byName("origin-firewall").inputs);
    assert.deepEqual(
      rules.map((r) => `${r.protocol}:${r.port ?? "-"}`),
      ["icmp:-", "tcp:80", "tcp:443"],
    );
    assert.equal(
      rules.every((r) => r.direction === "in"),
      true,
    );
    assert.deepEqual(
      rules.find((r) => r.protocol === "icmp")?.sourceIps,
      EVERYWHERE,
    );
    for (const port of ["80", "443"])
      assert.deepEqual(rules.find((r) => r.port === port)?.sourceIps, RANGES);
    assert.equal(
      rules.some((r) => r.port === "22"),
      false,
    );
  });

  it("opens 22 to the world only when ssh is true", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", { ...args, ssh: true });
      return {};
    });
    const ssh = rulesOf(run.byName("origin-firewall").inputs).find(
      (r) => r.port === "22",
    );
    assertParts(ssh, {
      protocol: "tcp",
      sourceIps: EVERYWHERE,
    });
  });

  it("accepts the ranges as an Output, the way a provider lookup returns them", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", {
        ...args,
        cloudflareRanges: pulumi.output(RANGES),
      });
      return {};
    });
    assert.deepEqual(
      rulesOf(run.byName("origin-firewall").inputs).find(
        (r) => r.port === "443",
      )?.sourceIps,
      RANGES,
    );
  });

  it("refuses an empty range list instead of closing the origin", () => {
    assert.throws(
      () =>
        new orchestrator.Server("origin", { ...args, cloudflareRanges: [] }),
      { message: /cloudflareRanges is empty/ },
    );
  });

  it("passes image, size, place, first-boot script, labels, key and firewall to the server", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", {
        ...args,
        userData: "#!/bin/bash\necho hi\n",
        labels: { app: "demo", stage: "production" },
      });
      return {};
    });
    const s = run.byName("origin-server").inputs;
    assertParts(s, {
      name: "origin",
      serverType: "cx22",
      image: "ubuntu-24.04",
      location: "hel1",
      userData: "#!/bin/bash\necho hi\n",
      sshKeys: ["origin-key"],
      firewallIds: [4242],
      labels: {
        app: "demo",
        stage: "production",
        "managed-by": "hq-infra",
      },
    });
    assert.equal((s.sshKeys as unknown[]).length, 1);
    assert.equal((s.firewallIds as unknown[]).length, 1);
  });

  it("takes a custom image and provider-side name", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", {
        ...args,
        image: "debian-12",
        hostname: "demo-app-next",
      });
      return {};
    });
    assertParts(run.byName("origin-server").inputs, {
      image: "debian-12",
      name: "demo-app-next",
    });
    assertParts(run.byName("origin-firewall").inputs, {
      name: "demo-app-next-firewall",
    });
    // The logical names do not follow the provider-side name.
    assert.ok(run.resources.map((r) => r.name).includes("origin-server"));
  });

  it("protects the server by default and only the server", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", args);
      new orchestrator.Server("scratch", { ...args, protect: false });
      return {};
    });
    assert.equal(run.byName("origin-server").protect, true);
    assert.equal(run.byName("origin-ssh-key").protect, false);
    assert.equal(run.byName("origin-firewall").protect, false);
    assert.equal(run.byName("scratch-server").protect, false);
  });

  it("exposes the address as its one output", async () => {
    const { outputs } = await runProgram(async () => {
      const s = new orchestrator.Server("origin", args);
      return { ip: s.ip };
    });
    assert.equal(await resolve(outputs.ip), "203.0.113.7");
  });
});

describe("Hyperdrive", () => {
  const origin = {
    host: "db.example.com",
    database: "app",
    user: "app_user",
  };

  it("builds a Postgres origin with caching off by default", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Hyperdrive("db", {
        accountId: "acct",
        origin: { ...origin, password: "hunter2" },
      });
      return {};
    });
    const c = run.byName("db-config");
    assert.equal(c.type, "cloudflare:index/hyperdriveConfig:HyperdriveConfig");
    assertParts(c.inputs, {
      accountId: "acct",
      name: "db",
      caching: { disabled: true },
    });
    // The password makes the whole origin a secret, so it is sent wrapped.
    assert.deepEqual(secretValue(c.inputs.origin), {
      scheme: "postgres",
      host: "db.example.com",
      port: 5432,
      database: "app",
      user: "app_user",
      password: "hunter2",
    });
  });

  it("takes caching settings, a port, a name and a connection limit", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Hyperdrive("db", {
        accountId: "acct",
        configName: "demo-db-next",
        origin: { ...origin, port: 6543, password: "pw" },
        caching: { disabled: false, maxAge: 60, staleWhileRevalidate: 15 },
        originConnectionLimit: 20,
      });
      return {};
    });
    assertParts(run.byName("db-config").inputs, {
      name: "demo-db-next",
      originConnectionLimit: 20,
      caching: { disabled: false, maxAge: 60, staleWhileRevalidate: 15 },
    });
    assertParts(secretValue(run.byName("db-config").inputs.origin), {
      port: 6543,
    });
  });

  it("accepts the password as an Output and sends it as a secret", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Hyperdrive("db", {
        accountId: "acct",
        origin: { ...origin, password: pulumi.output("from-another-resource") },
      });
      return {};
    });
    assertParts(secretValue(run.byName("db-config").inputs.origin), {
      password: "from-another-resource",
    });
  });

  it("is protected unless told otherwise", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Hyperdrive("a", {
        accountId: "acct",
        origin: { ...origin, password: "pw" },
      });
      new orchestrator.Hyperdrive("b", {
        accountId: "acct",
        origin: { ...origin, password: "pw" },
        protect: false,
      });
      return {};
    });
    assert.equal(run.byName("a-config").protect, true);
    assert.equal(run.byName("b-config").protect, false);
  });

  it("outputs the id and the name and never the password", async () => {
    const { outputs } = await runProgram(async () => {
      const h = new orchestrator.Hyperdrive("db", {
        accountId: "acct",
        origin: { ...origin, password: "hunter2-unmistakable" },
      });
      return { id: h.id, name: h.name };
    });
    const seen = JSON.stringify({
      id: await resolve(outputs.id),
      name: await resolve(outputs.name),
    });
    assert.ok(seen.includes("db-config-id"), seen);
    assert.ok(!seen.includes("hunter2-unmistakable"), seen);
  });
});

describe("SecretsStore in a store another stack owns", () => {
  it("creates only the secret, in that store", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.SecretsStore("kms", {
        accountId: "acct",
        secretName: "kek",
        value: "v",
        existingStoreId: "store-from-prod",
      });
      return {};
    });
    assert.equal(
      run.resources.some(
        (r) => r.type === "cloudflare:index/secretsStore:SecretsStore",
      ),
      false,
    );
    const secret = run.resources.find(
      (r) =>
        r.type === "cloudflare:index/secretsStoreSecret:SecretsStoreSecret",
    )!;
    assert.equal(secret.inputs.storeId, "store-from-prod");
  });
});

describe("SecretsStore", () => {
  const args = { accountId: "acct", secretName: "KMS_MASTER_KEY" };

  it("makes a store and one workers-scoped secret in it", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.SecretsStore("kms", { ...args, value: "kek-value" });
      return {};
    });
    const store = run.byName("kms-store");
    const secret = run.byName("kms-secret");
    assert.equal(store.type, "cloudflare:index/secretsStore:SecretsStore");
    assert.equal(
      secret.type,
      "cloudflare:index/secretsStoreSecret:SecretsStoreSecret",
    );
    assertParts(store.inputs, {
      accountId: "acct",
      name: "kms",
    });
    assertParts(secret.inputs, {
      accountId: "acct",
      storeId: "kms-store-id",
      name: "KMS_MASTER_KEY",
      scopes: ["workers"],
    });
    assert.equal((secret.inputs.scopes as unknown[]).length, 1);
    assert.equal(secretValue(secret.inputs.value), "kek-value");
  });

  it("accepts the value as an Output and sends it as a secret", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.SecretsStore("kms", {
        ...args,
        storeName: "demo-kms-next",
        value: pulumi.output("minted-elsewhere"),
      });
      return {};
    });
    assert.equal(
      secretValue(run.byName("kms-secret").inputs.value),
      "minted-elsewhere",
    );
    assertParts(run.byName("kms-store").inputs, {
      name: "demo-kms-next",
    });
  });

  it("protects the store and the key by default, and not when told so", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.SecretsStore("kms", { ...args, value: "v" });
      new orchestrator.SecretsStore("tmp", {
        ...args,
        value: "v",
        protect: false,
      });
      return {};
    });
    assert.equal(run.byName("kms-store").protect, true);
    assert.equal(run.byName("kms-secret").protect, true);
    assert.equal(run.byName("tmp-store").protect, false);
    assert.equal(run.byName("tmp-secret").protect, false);
  });

  it("outputs the store id and the secret's name and never the value", async () => {
    const { outputs } = await runProgram(async () => {
      const s = new orchestrator.SecretsStore("kms", {
        ...args,
        value: "kek-unmistakable",
      });
      return { storeId: s.storeId, secretName: s.secretName };
    });
    const seen = JSON.stringify({
      storeId: await resolve(outputs.storeId),
      secretName: await resolve(outputs.secretName),
    });
    assert.ok(seen.includes("kms-store-id"), seen);
    assert.ok(seen.includes("KMS_MASTER_KEY"), seen);
    assert.ok(!seen.includes("kek-unmistakable"), seen);
  });

  it("takes a generated secret straight from the framework", async () => {
    const { run } = await runProgram(async () => {
      const kek = new orchestrator.GeneratedSecret("kek", { length: 32 });
      new orchestrator.SecretsStore("kms", { ...args, value: kek.value });
      return {};
    });
    assert.ok("value" in run.byName("kms-secret").inputs);
  });
});
