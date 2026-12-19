import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { initHost } from "../src/init-host.js";
import {
  hostSecretNames,
  loadHostSpec,
  optionalHostSecretNames,
} from "../src/host/engine.js";
import { credentialFor } from "../src/setup/credential-catalog.js";
import { renderSetupPlan, setupPlan } from "../src/setup/plan.js";
import { fakeDeps } from "./helpers/fake-engine.js";
import { fakeSecretStore } from "./helpers/fake-store.js";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-plan-"));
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
  expect(r.errors).toEqual([]);
  return { dir, spec: loadHostSpec(id, dir) };
}

function harness(dir: string, store: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const deps = fakeDeps();
  deps.root = dir;
  deps.infraRun = fakeSecretStore(store).run;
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
      expect(names.length).toBeGreaterThan(0);
      const bare = names.filter(
        (n) => credentialFor(spec, n).what === GENERIC_WHAT,
      );
      expect(bare).toEqual([]);
    });
  }

  it("a name no field accounts for gets the generic line, never a throw", () => {
    const { spec } = write("ssh", "h1");
    const c = credentialFor(spec, "someOtherName");
    expect(c.method).toBe("console");
    expect(c.how).toContain("secrets set someOtherName --host h1");
  });

  it("a server the engine creates mints its own key; one you run needs yours", () => {
    const own = write("ssh", "h1").spec;
    const aws = write("aws", "h2").spec;
    expect(credentialFor(own, "hostSshPrivateKey").method).toBe("ssh-keypair");
    expect(credentialFor(own, "hostSshPublicKey").how).toContain(
      "authorized_keys",
    );
    expect(credentialFor(aws, "hostSshPrivateKey").method).toBe("engine");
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
    expect(credentialFor(spec, "registryToken").scope).toContain(
      "read:packages",
    );
    expect(credentialFor(spec, "ghcrPullToken").what).toBe(GENERIC_WHAT);
  });
});

describe("setupPlan", () => {
  it("lists every required name as missing from an empty store and ok is false", async () => {
    const { spec } = write("hetzner", "h1");
    const store: Record<string, string> = {};
    const deps = fakeDeps();
    deps.infraRun = fakeSecretStore(store).run;
    const report = await setupPlan(spec, deps);
    expect(report.ok).toBe(false);
    const missing = report.rows
      .filter((r) => r.required && r.state === "missing")
      .map((r) => r.name)
      .sort();
    expect(missing).toEqual([...hostSecretNames(spec)].sort());
    const methods = new Set(report.rows.map((r) => r.method));
    expect(methods).toEqual(new Set(["console", "github-app", "engine"]));
  });

  it("ok is true once every required name is stored; an optional one never blocks", async () => {
    const { spec } = write("aws", "h1");
    const store: Record<string, string> = {};
    for (const n of hostSecretNames(spec)) store[n] = LEAK;
    const deps = fakeDeps();
    deps.infraRun = fakeSecretStore(store).run;
    const report = await setupPlan(spec, deps);
    expect(report.ok).toBe(true);
    expect(report.rows.every((r) => r.state !== "missing" || !r.required)).toBe(
      true,
    );
  });

  it("an unreadable store is reported, every credential is unknown, and ok is false", async () => {
    const { spec } = write("ssh", "h1");
    const deps = fakeDeps();
    deps.infraRun = async () => ({
      code: 1,
      stdout: "",
      stderr: "no state token",
    });
    const report = await setupPlan(spec, deps);
    expect(report.storeError).toBeTruthy();
    expect(report.ok).toBe(false);
    expect(new Set(report.rows.map((r) => r.state))).toEqual(
      new Set(["unknown"]),
    );
  });
});

describe("a host that reads no stored credential", () => {
  function docker() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-plan-"));
    const r = initHost({ dir, profile: "docker", id: "local" } as never);
    expect(r.errors).toEqual([]);
    return loadHostSpec("local", dir);
  }

  it("never opens the store: nothing is listed, installed or run, so no network is needed", async () => {
    const spec = docker();
    expect(hostSecretNames(spec)).toEqual([]);
    const ran: string[][] = [];
    const deps = fakeDeps();
    deps.infraRun = async (args) => {
      ran.push([...args]);
      return { code: 1, stdout: "", stderr: "must not be reached" };
    };
    const report = await setupPlan(spec, deps);
    expect(ran).toEqual([]);
    expect(report).toEqual({ host: "local", rows: [], ok: true });
    expect(renderSetupPlan(report)).toContain("nothing to do");
  });

  it("is still ok when the store could not be read, because nothing was asked of it", async () => {
    const spec = docker();
    const deps = fakeDeps();
    deps.infraRun = async () => {
      throw new Error(
        "installing the providers failed: network is unreachable",
      );
    };
    const report = await setupPlan(spec, deps);
    expect(report.storeError).toBeUndefined();
    expect(report.ok).toBe(true);
  });
});

describe("the verb", () => {
  it("prints what is missing by who acts, reads no value and exits 1", async () => {
    const { dir } = write("hetzner", "h1");
    const store: Record<string, string> = { hetznerToken: LEAK };
    const h = harness(dir, store);
    const code = await run(["setup", "plan", "--host", "h1"], h.io);
    const text = h.out.join("\n");
    expect(code).toBe(1);
    expect(text).toContain("Credentials for host h1");
    expect(text).toContain("One approval in your browser");
    expect(text).toContain("orchestrator setup github-app --host h1");
    expect(text).toContain("cloudflareApiKey");
    expect(text).toContain("permissions:");
    expect(text).toContain("already stored: hetznerToken");
    expect(text).toContain("secrets import --host h1 --env-file");
    expect(text).toContain(
      "No terminal? Run the host workflow with the action `secrets-inbox-open` for host h1",
    );
    expect(text.match(/No terminal\?/g)).toHaveLength(1);
    expect(text).not.toContain(LEAK);
    expect(h.err.join("")).not.toContain(LEAK);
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
    expect(code).toBe(0);
    expect(h.out.join("\n")).toContain("nothing to do");
  });

  it("--json is the report and carries no value", async () => {
    const { dir } = write("ssh", "h1");
    const h = harness(dir, { hostSshPrivateKey: LEAK });
    const code = await run(["setup", "plan", "--host", "h1", "--json"], h.io);
    const body = h.out.join("\n");
    expect(code).toBe(1);
    expect(JSON.parse(body).host).toBe("h1");
    expect(body).not.toContain(LEAK);
  });

  it("needs --host, and an unknown setup verb names the two that exist", async () => {
    const h = harness(os.tmpdir(), {});
    expect(await run(["setup", "plan"], h.io)).toBe(2);
    expect(h.err.join("\n")).toContain("setup plan needs --host");
    const g = harness(os.tmpdir(), {});
    expect(await run(["setup", "stripe-projects", "--id", "x"], g.io)).toBe(2);
    const msg = g.err.join("\n");
    expect(msg).toContain("setup github-app");
    expect(msg).toContain("setup plan");
    expect(msg).not.toMatch(/stripe/i);
  });
});
