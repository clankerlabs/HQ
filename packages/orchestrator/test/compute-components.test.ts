import * as pulumi from "@pulumi/pulumi";
import { orchestrator } from "../src/index.js";
import { installMocks, resolve, runProgram } from "./helpers/pulumi-mock.js";

beforeAll(async () => {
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
  expect(wrapped[SPECIAL_KEY]).toBe(SECRET_MARKER);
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
    expect(run.byName("origin-ssh-key").type).toBe(
      "hcloud:index/sshKey:SshKey",
    );
    expect(run.byName("origin-firewall").type).toBe(
      "hcloud:index/firewall:Firewall",
    );
    expect(run.byName("origin-server").type).toBe("hcloud:index/server:Server");
    expect(run.byName("origin-ssh-key").inputs).toMatchObject({
      name: "origin-key",
      publicKey: "ssh-ed25519 AAAA test",
    });
    expect(run.byName("origin-firewall").inputs).toMatchObject({
      name: "origin-firewall",
    });
  });

  it("opens only ping and 80/443 from the given ranges, and never 22 by default", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", args);
      return {};
    });
    const rules = rulesOf(run.byName("origin-firewall").inputs);
    expect(rules.map((r) => `${r.protocol}:${r.port ?? "-"}`)).toEqual([
      "icmp:-",
      "tcp:80",
      "tcp:443",
    ]);
    expect(rules.every((r) => r.direction === "in")).toBe(true);
    expect(rules.find((r) => r.protocol === "icmp")?.sourceIps).toEqual(
      EVERYWHERE,
    );
    for (const port of ["80", "443"])
      expect(rules.find((r) => r.port === port)?.sourceIps).toEqual(RANGES);
    expect(rules.some((r) => r.port === "22")).toBe(false);
  });

  it("opens 22 to the world only when ssh is true", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", { ...args, ssh: true });
      return {};
    });
    const ssh = rulesOf(run.byName("origin-firewall").inputs).find(
      (r) => r.port === "22",
    );
    expect(ssh).toMatchObject({ protocol: "tcp", sourceIps: EVERYWHERE });
  });

  it("accepts the ranges as an Output, the way a provider lookup returns them", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", {
        ...args,
        cloudflareRanges: pulumi.output(RANGES),
      });
      return {};
    });
    expect(
      rulesOf(run.byName("origin-firewall").inputs).find(
        (r) => r.port === "443",
      )?.sourceIps,
    ).toEqual(RANGES);
  });

  it("refuses an empty range list instead of closing the origin", () => {
    expect(
      () =>
        new orchestrator.Server("origin", { ...args, cloudflareRanges: [] }),
    ).toThrow(/cloudflareRanges is empty/);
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
    expect(s).toMatchObject({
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
    expect(run.byName("origin-server").inputs).toMatchObject({
      image: "debian-12",
      name: "demo-app-next",
    });
    expect(run.byName("origin-firewall").inputs).toMatchObject({
      name: "demo-app-next-firewall",
    });
    // The logical names do not follow the provider-side name.
    expect(run.resources.map((r) => r.name)).toContain("origin-server");
  });

  it("protects the server by default and only the server", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", args);
      new orchestrator.Server("scratch", { ...args, protect: false });
      return {};
    });
    expect(run.byName("origin-server").protect).toBe(true);
    expect(run.byName("origin-ssh-key").protect).toBe(false);
    expect(run.byName("origin-firewall").protect).toBe(false);
    expect(run.byName("scratch-server").protect).toBe(false);
  });

  it("exposes the address as its one output", async () => {
    const { outputs } = await runProgram(async () => {
      const s = new orchestrator.Server("origin", args);
      return { ip: s.ip };
    });
    expect(await resolve(outputs.ip)).toBe("203.0.113.7");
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
    expect(c.type).toBe("cloudflare:index/hyperdriveConfig:HyperdriveConfig");
    expect(c.inputs).toMatchObject({
      accountId: "acct",
      name: "db",
      caching: { disabled: true },
    });
    // The password makes the whole origin a secret, so it is sent wrapped.
    expect(secretValue(c.inputs.origin)).toEqual({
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
    expect(run.byName("db-config").inputs).toMatchObject({
      name: "demo-db-next",
      originConnectionLimit: 20,
      caching: { disabled: false, maxAge: 60, staleWhileRevalidate: 15 },
    });
    expect(secretValue(run.byName("db-config").inputs.origin)).toMatchObject({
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
    expect(secretValue(run.byName("db-config").inputs.origin)).toMatchObject({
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
    expect(run.byName("a-config").protect).toBe(true);
    expect(run.byName("b-config").protect).toBe(false);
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
    expect(seen).toContain("db-config-id");
    expect(seen).not.toContain("hunter2-unmistakable");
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
    expect(
      run.resources.some(
        (r) => r.type === "cloudflare:index/secretsStore:SecretsStore",
      ),
    ).toBe(false);
    const secret = run.resources.find(
      (r) =>
        r.type === "cloudflare:index/secretsStoreSecret:SecretsStoreSecret",
    )!;
    expect(secret.inputs.storeId).toBe("store-from-prod");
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
    expect(store.type).toBe("cloudflare:index/secretsStore:SecretsStore");
    expect(secret.type).toBe(
      "cloudflare:index/secretsStoreSecret:SecretsStoreSecret",
    );
    expect(store.inputs).toMatchObject({ accountId: "acct", name: "kms" });
    expect(secret.inputs).toMatchObject({
      accountId: "acct",
      storeId: "kms-store-id",
      name: "KMS_MASTER_KEY",
      scopes: ["workers"],
    });
    expect(secretValue(secret.inputs.value)).toBe("kek-value");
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
    expect(secretValue(run.byName("kms-secret").inputs.value)).toBe(
      "minted-elsewhere",
    );
    expect(run.byName("kms-store").inputs).toMatchObject({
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
    expect(run.byName("kms-store").protect).toBe(true);
    expect(run.byName("kms-secret").protect).toBe(true);
    expect(run.byName("tmp-store").protect).toBe(false);
    expect(run.byName("tmp-secret").protect).toBe(false);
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
    expect(seen).toContain("kms-store-id");
    expect(seen).toContain("KMS_MASTER_KEY");
    expect(seen).not.toContain("kek-unmistakable");
  });

  it("takes a generated secret straight from the framework", async () => {
    const { run } = await runProgram(async () => {
      const kek = new orchestrator.GeneratedSecret("kek", { length: 32 });
      new orchestrator.SecretsStore("kms", { ...args, value: kek.value });
      return {};
    });
    expect(run.byName("kms-secret").inputs).toHaveProperty("value");
  });
});
