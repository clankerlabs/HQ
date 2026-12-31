import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import { initHost } from "../src/init/init-host.ts";
import {
  hostSecretNames,
  optionalHostSecretNames,
} from "../src/host/secrets.ts";
import { loadHostSpec } from "../src/host/spec-file.ts";
import { credentialFor } from "../src/setup/credential-catalog.ts";
import { renderSetupPlan, setupPlan } from "../src/setup/plan.ts";
import { fakeDeps } from "./helpers/fake-engine.ts";
import {
  brokenInfra,
  fakeInfra,
  fakeSecretStore,
} from "./helpers/fake-infra.ts";

/**
 * `orchestrator setup plan`: the credentials a host still needs, read from the
 * spec's own required names and the store's NAMES. Every profile the engine
 * writes is covered, so a credential cannot be added without a row saying how
 * it is obtained.
 */
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const LEAK = "plan-LEAK-CANARY-0123456789";

const PROFILES: Record<string, Record<string, unknown>> = {
  ssh: { address: "203.0.113.10", email: "a@b.co" },
  aws: {
    region: "eu-west-1",
    stateBucket: "acme-hq-state",
    hostedZone: "Z0123456789ABCDEFGHIJ",
    email: "a@b.co",
  },
  hetzner: { account: ACCOUNT },
};

function write(
  profile: string,
  id: string,
  extra: Record<string, unknown> = {},
) {
  const dir = tempDir("setup-plan-");
  const r = initHost({
    dir,
    profile,
    id,
    zone: "example.com",
    gateway: true,
    privateImages: true,
    ...PROFILES[profile],
    ...extra,
  } as never);
  assert.deepEqual(r.errors, []);
  return { dir, spec: loadHostSpec(id, dir) };
}

function harness(dir: string, store: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const deps = fakeDeps();
  deps.root = dir;
  deps.infra = fakeSecretStore(store).io;
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {} as NodeJS.ProcessEnv,
    engineDeps: deps,
  };
  return { out, err, io, deps };
}

/** What the generic fallback says: a name no field of the spec accounts for. */
const GENERIC_WHAT = "a credential the host spec reads";

describe("every profile's credentials have a row", () => {
  for (const profile of Object.keys(PROFILES)) {
    it(`${profile}: each name the spec reads is accounted for by a field of the spec`, () => {
      const { spec } = write(profile, "h1");
      const names = [
        ...hostSecretNames(spec),
        ...optionalHostSecretNames(spec),
      ];
      assert.ok(names.length > 0);
      const bare = names.filter(
        (n) => credentialFor(spec, n).what === GENERIC_WHAT,
      );
      assert.deepEqual(bare, []);
    });
  }

  it("a name no field accounts for gets the generic line, never a throw", () => {
    const { spec } = write("ssh", "h1");
    const c = credentialFor(spec, "someOtherName");
    assert.equal(c.method, "console");
    assert.ok(c.how.includes("secrets set someOtherName --host h1"), c.how);
  });

  it("a server the engine creates mints its own key; one you run needs yours", () => {
    const own = write("ssh", "h1").spec;
    const aws = write("aws", "h2").spec;
    assert.equal(credentialFor(own, "hostSshPrivateKey").method, "ssh-keypair");
    assert.ok(
      credentialFor(own, "hostSshPublicKey").how.includes("authorized_keys"),
    );
    assert.equal(credentialFor(aws, "hostSshPrivateKey").method, "engine");
  });

  it("classifies by the field that names a secret, not by a fixed name", () => {
    const { dir } = write("ssh", "h1");
    const file = path.join(dir, "hosts", "h1.yml");
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf8")
        .replace("secret:ghcrPullToken", "secret:registryToken"),
    );
    const spec = loadHostSpec("h1", dir);
    assert.ok(
      credentialFor(spec, "registryToken").scope?.includes("read:packages"),
    );
    assert.equal(credentialFor(spec, "ghcrPullToken").what, GENERIC_WHAT);
  });
});

describe("setupPlan", () => {
  it("lists every required name as missing from an empty store and ok is false", async () => {
    const { spec } = write("hetzner", "h1");
    const store: Record<string, string> = {};
    const deps = fakeDeps();
    deps.infra = fakeSecretStore(store).io;
    const report = await setupPlan(spec, deps);
    assert.equal(report.ok, false);
    const missing = report.rows
      .filter((r) => r.required && r.state === "missing")
      .map((r) => r.name)
      .sort();
    assert.deepEqual(missing, [...hostSecretNames(spec)].sort());
    const methods = new Set(report.rows.map((r) => r.method));
    assert.deepEqual(methods, new Set(["console", "github-app", "engine"]));
  });

  it("ok is true once every required name is stored; an optional one never blocks", async () => {
    const { spec } = write("aws", "h1");
    const store: Record<string, string> = {};
    for (const n of hostSecretNames(spec)) store[n] = LEAK;
    const deps = fakeDeps();
    deps.infra = fakeSecretStore(store).io;
    const report = await setupPlan(spec, deps);
    assert.equal(report.ok, true);
    assert.equal(
      report.rows.every((r) => r.state !== "missing" || !r.required),
      true,
    );
  });

  it("an unreadable store is reported, every credential is unknown, and ok is false", async () => {
    const { spec } = write("ssh", "h1");
    const deps = fakeDeps();
    deps.infra = brokenInfra("no state token");
    const report = await setupPlan(spec, deps);
    assert.ok(report.storeError);
    assert.equal(report.ok, false);
    assert.deepEqual(
      new Set(report.rows.map((r) => r.state)),
      new Set(["unknown"]),
    );
  });
});

describe("a host that reads no stored credential", () => {
  function docker() {
    const dir = tempDir("setup-plan-");
    const r = initHost({ dir, profile: "docker", id: "local" } as never);
    assert.deepEqual(r.errors, []);
    return loadHostSpec("local", dir);
  }

  it("never opens the store: nothing is listed, installed or run, so no network is needed", async () => {
    const spec = docker();
    assert.deepEqual(hostSecretNames(spec), []);
    const deps = fakeDeps();
    const { io, calls } = fakeInfra();
    const opened = mock.fn(io.secrets.read);
    deps.infra = { ...io, secrets: { ...io.secrets, read: opened } };
    const report = await setupPlan(spec, deps);
    assert.deepEqual(calls, []);
    assert.equal(opened.mock.callCount(), 0);
    assert.deepEqual(report, { host: "local", rows: [], ok: true });
    assert.ok(renderSetupPlan(report).includes("nothing to do"));
  });

  it("is still ok when the store could not be read, because nothing was asked of it", async () => {
    const spec = docker();
    const deps = fakeDeps();
    deps.infra = brokenInfra("network is unreachable");
    const report = await setupPlan(spec, deps);
    assert.equal(report.storeError, undefined);
    assert.equal(report.ok, true);
  });
});

describe("the verb", () => {
  it("prints what is missing by who acts, reads no value and exits 1", async () => {
    const { dir } = write("hetzner", "h1");
    const store: Record<string, string> = { hetznerToken: LEAK };
    const h = harness(dir, store);
    const code = await run(["setup", "plan", "--host", "h1"], h.io);
    const text = h.out.join("\n");
    assert.equal(code, 1);
    assert.ok(text.includes("Credentials for host h1"), text);
    assert.ok(text.includes("One approval in your browser"), text);
    assert.ok(text.includes("hq setup github-app --host h1"), text);
    assert.ok(text.includes("cloudflareApiKey"), text);
    assert.ok(text.includes("permissions:"), text);
    assert.ok(text.includes("already stored: hetznerToken"), text);
    assert.ok(text.includes("secrets import --host h1 --env-file"), text);
    assert.ok(
      text.includes(
        "No terminal? Run the host workflow with the action `secrets-inbox-open` for host h1",
      ),
      text,
    );
    assert.equal(text.match(/No terminal\?/g)?.length, 1);
    assert.ok(!text.includes(LEAK), text);
    assert.ok(!h.err.join("").includes(LEAK));
  });

  it("exits 0 and says nothing is left when the store holds every required name", async () => {
    const { dir, spec } = write("aws", "h1");
    const store: Record<string, string> = {};
    for (const n of [
      ...hostSecretNames(spec),
      ...optionalHostSecretNames(spec),
    ])
      store[n] = LEAK;
    const h = harness(dir, store);
    const code = await run(["setup", "plan", "--host", "h1"], h.io);
    assert.equal(code, 0);
    assert.ok(h.out.join("\n").includes("nothing to do"));
  });

  it("--json is the report and carries no value", async () => {
    const { dir } = write("ssh", "h1");
    const h = harness(dir, { hostSshPrivateKey: LEAK });
    const code = await run(["setup", "plan", "--host", "h1", "--json"], h.io);
    const body = h.out.join("\n");
    assert.equal(code, 1);
    assert.equal(JSON.parse(body).host, "h1");
    assert.ok(!body.includes(LEAK), body);
  });

  it("needs --host, and an unknown setup verb names the two that exist", async () => {
    const h = harness(os.tmpdir(), {});
    assert.equal(await run(["setup", "plan"], h.io), 2);
    assert.ok(h.err.join("\n").includes("setup plan needs --host"));
    const g = harness(os.tmpdir(), {});
    assert.equal(await run(["setup", "stripe-projects", "--id", "x"], g.io), 2);
    const msg = g.err.join("\n");
    assert.ok(msg.includes("setup github-app"), msg);
    assert.ok(msg.includes("setup plan"), msg);
    assert.doesNotMatch(msg, /stripe/i);
  });
});
