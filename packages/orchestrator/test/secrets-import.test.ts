import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import {
  assertPrivateFile,
  envNamesFor,
  parseEnvFile,
  upperSnake,
} from "../src/secrets-import.js";
import { decodeSecretName } from "../src/infra/names.js";
import { fakeDeps } from "./helpers/fake-engine.js";
import { fakeSecretStore } from "./helpers/fake-store.js";
import { REPO_ROOT, TEST_SECRETS } from "./helpers/specs.js";
import { hostSecretNames, loadHostSpec } from "../src/host/engine.js";

/**
 * `orchestrator secrets import`: a private `NAME=value` file reaches the host's
 * store; a value goes to the provider on stdin and nowhere else.
 */
/** The host spec the import runs against: the example every copy carries, not a deployment's own. */
const HOST = path.join(REPO_ROOT, "examples", ".hq", "hosts", "acme.yml");
const CF = "cf-imported-LEAK-CANARY-0123456789";
const HZ = "hz-imported-LEAK-CANARY-0123456789";

function harness(store: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const logs: string[] = [];
  const inputs: (string | undefined)[] = [];
  const deps = fakeDeps();
  const fake = fakeSecretStore(store);
  deps.infraRun = async (args, opts) => {
    // The values sent; the record of when each was stored (a `Meta…` entry, infra/secret-meta.ts) holds no value.
    if (args[1] === "set" && !args[2]!.startsWith("Meta"))
      inputs.push(opts.input);
    return fake.run(args, opts);
  };
  deps.log = (l) => logs.push(l);
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {} as NodeJS.ProcessEnv,
    engineDeps: deps,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-"));
  const file = (text: string, mode = 0o600) => {
    const f = path.join(dir, `${Math.random().toString(36).slice(2)}.env`);
    fs.writeFileSync(f, text, { mode });
    fs.chmodSync(f, mode);
    return f;
  };
  const importFrom = (f: string, ...more: string[]) =>
    run(["secrets", "import", "--host", HOST, "--env-file", f, ...more], io);
  return { out, err, logs, inputs, fake, store, file, importFrom, deps };
}

describe("parsing", () => {
  it("reads NAME=value lines, quotes, export and comments, and expands nothing", () => {
    expect(
      parseEnvFile(
        [
          "# a comment",
          "A=1",
          "export B = two words # trailing",
          `C="line1\\nline2 with \\"quotes\\" and $HOME"`,
          "D='raw $x # not a comment'",
          "E=",
          "not a line",
        ].join("\n"),
      ),
    ).toEqual({
      A: "1",
      B: "two words",
      C: 'line1\nline2 with "quotes" and $HOME',
      D: "raw $x # not a comment",
      E: "",
    });
  });

  it("looks a secret up under a mapping, its own name, its UPPER_SNAKE form, then the conventional names", () => {
    expect(upperSnake("tailscaleOAuthClientId")).toBe(
      "TAILSCALE_OAUTH_CLIENT_ID",
    );
    expect(envNamesFor("cloudflareApiKey")).toEqual([
      "cloudflareApiKey",
      "CLOUDFLARE_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "CF_API_TOKEN",
    ]);
    expect(envNamesFor("gatewayAppId", { gatewayAppId: "APP" })[0]).toBe("APP");
  });

  it("refuses a file other users can read", () => {
    const h = harness({});
    expect(() => assertPrivateFile(h.file("A=1", 0o644))).toThrow(/chmod 600/);
    expect(() => assertPrivateFile(h.file("A=1", 0o600))).not.toThrow();
  });
});

describe("secrets import", () => {
  const spec = loadHostSpec(HOST, fakeDeps().root);
  const required = hostSecretNames(spec);

  it("stores what the file holds for this host, keeps what is stored, and prints names only", async () => {
    const { cloudflareApiKey: _c, hetznerToken: _h, ...rest } = TEST_SECRETS;
    const h = harness({ ...rest });
    expect(required).toEqual(
      expect.arrayContaining(["cloudflareApiKey", "hetznerToken"]),
    );
    const f = h.file(
      [
        `CLOUDFLARE_API_TOKEN=${CF}`,
        `hetznerToken="${HZ}"`,
        "gatewayBridgeSecret=would-replace-a-stored-one",
        "UNRELATED=x",
      ].join("\n"),
    );
    expect(await h.importFrom(f)).toBe(0);
    expect(h.store["cloudflareApiKey"]).toBe(CF);
    expect(h.store["hetznerToken"]).toBe(HZ);
    // A stored secret is left alone without --overwrite.
    expect(h.store["gatewayBridgeSecret"]).toBe(
      TEST_SECRETS["gatewayBridgeSecret"],
    );
    expect(h.inputs.sort()).toEqual([CF, HZ].sort());
    const text = h.out.join("\n");
    expect(text).toContain(
      "stored cloudflareApiKey (from CLOUDFLARE_API_TOKEN)",
    );
    expect(text).toContain("stored hetznerToken (from hetznerToken)");
    expect(text).toContain("kept gatewayBridgeSecret");
    expect(text).toContain("not used by this host: UNRELATED");
    for (const line of [
      ...h.out,
      ...h.err,
      ...h.logs,
      ...h.fake.calls.map((c) => c.join(" ")),
    ]) {
      expect(line).not.toContain(CF);
      expect(line).not.toContain(HZ);
    }
    const sets = h.fake.calls.filter((c) => c[1] === "set");
    expect(sets.map((c) => decodeSecretName(c[2]!)).sort()).toEqual([
      "cloudflareApiKey",
      "hetznerToken",
    ]);
  });

  it("a dry run writes nothing; a missing required secret is named and exits 1; --overwrite and --map do what they say", async () => {
    const { cloudflareApiKey: _c, hetznerToken: _h, ...rest } = TEST_SECRETS;
    const h = harness({ ...rest });
    const f = h.file(
      `MY_CF=${CF}\ngatewayBridgeSecret=fresh-bridge-secret-value`,
    );
    expect(
      await h.importFrom(f, "--dry-run", "--map", "cloudflareApiKey=MY_CF"),
    ).toBe(1);
    expect(h.inputs).toEqual([]);
    expect(h.store["cloudflareApiKey"]).toBeUndefined();
    expect(h.out.join("\n")).toContain(
      "would store cloudflareApiKey (from MY_CF)",
    );
    expect(h.out.join("\n")).toContain("missing hetznerToken");

    expect(
      await h.importFrom(f, "--overwrite", "--map", "cloudflareApiKey=MY_CF"),
    ).toBe(1);
    expect(h.store["cloudflareApiKey"]).toBe(CF);
    expect(h.store["gatewayBridgeSecret"]).toBe("fresh-bridge-secret-value");
  });

  it("needs both flags, a well-formed --map and a private file", async () => {
    const h = harness({ ...TEST_SECRETS });
    expect(
      await run(["secrets", "import", "--host", "x"], {
        out: () => {},
        err: (s) => h.err.push(s),
        env: {} as NodeJS.ProcessEnv,
        engineDeps: h.deps,
      }),
    ).toBe(2);
    expect(await h.importFrom(h.file("A=1"), "--map", "nope")).toBe(2);
    expect(await h.importFrom(h.file("A=1", 0o640))).toBe(1);
    expect(h.err.join("\n")).toMatch(/chmod 600/);
    expect(h.inputs).toEqual([]);
  });

  it("--from-env says that a session token makes the AWS keys temporary", async () => {
    const h = harness({ ...TEST_SECRETS });
    const io: Io = {
      out: (s) => h.out.push(s),
      err: (s) => h.err.push(s),
      env: { AWS_SESSION_TOKEN: "x", PATH: "/usr/bin" } as NodeJS.ProcessEnv,
      engineDeps: h.deps,
    };
    await run(["secrets", "import", "--host", HOST, "--from-env"], io);
    expect(h.err.join("\n")).toContain("AWS_SESSION_TOKEN is set");
  });

  it("--from-env reads the process environment, the way a workflow holds its secrets, and prints names only", async () => {
    const { cloudflareApiKey: _c, hetznerToken: _h, ...rest } = TEST_SECRETS;
    const h = harness({ ...rest });
    const io: Io = {
      out: (s) => h.out.push(s),
      err: (s) => h.err.push(s),
      env: {
        CLOUDFLARE_API_TOKEN: CF,
        HCLOUD_TOKEN: HZ,
        PATH: "/usr/bin",
      } as NodeJS.ProcessEnv,
      engineDeps: h.deps,
    };
    expect(
      await run(["secrets", "import", "--host", HOST, "--from-env"], io),
    ).toBe(0);
    expect(h.store["cloudflareApiKey"]).toBe(CF);
    expect(h.store["hetznerToken"]).toBe(HZ);
    const text = h.out.join("\n");
    expect(text).toContain("stored hetznerToken (from HCLOUD_TOKEN)");
    // The environment's other variables are not a finding.
    expect(text).not.toContain("not used by this host");
    for (const line of [...h.out, ...h.err, ...h.logs]) {
      expect(line).not.toContain(CF);
      expect(line).not.toContain(HZ);
    }
  });

  it("takes one source: a file or the environment, never both or neither", async () => {
    const h = harness({ ...TEST_SECRETS });
    const io: Io = {
      out: () => {},
      err: (s) => h.err.push(s),
      env: {} as NodeJS.ProcessEnv,
      engineDeps: h.deps,
    };
    const f = h.file("A=1");
    expect(
      await run(
        ["secrets", "import", "--host", HOST, "--env-file", f, "--from-env"],
        io,
      ),
    ).toBe(2);
    expect(await run(["secrets", "import", "--host", HOST], io)).toBe(2);
  });

  it("--mint writes the gateway secret the engine generates when the store lacks it, and never replaces a held one", async () => {
    const { gatewayBridgeSecret: _g, ...rest } = TEST_SECRETS;
    const h = harness({ ...rest });
    const io: Io = {
      out: (s) => h.out.push(s),
      err: (s) => h.err.push(s),
      env: {} as NodeJS.ProcessEnv,
      engineDeps: h.deps,
    };
    const args = ["secrets", "import", "--host", HOST, "--from-env", "--mint"];
    expect(await run(args, io)).toBe(0);
    const minted = h.store["gatewayBridgeSecret"];
    expect(minted).toMatch(/^[0-9a-f]{64}$/);
    expect(h.out.join("\n")).toContain("minted gatewayBridgeSecret");
    expect(h.out.join("\n")).not.toContain(minted!);
    // A second run keeps it.
    expect(await run(args, io)).toBe(0);
    expect(h.store["gatewayBridgeSecret"]).toBe(minted);
  });
});
