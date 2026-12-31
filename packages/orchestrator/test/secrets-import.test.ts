import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import {
  assertPrivateFile,
  envNamesFor,
  parseEnvFile,
  upperSnake,
} from "../src/host/secrets-import.ts";
import { fakeDeps } from "./helpers/fake-engine.ts";
import { fakeSecretStore } from "./helpers/fake-infra.ts";
import { REPO_ROOT, TEST_SECRETS } from "./helpers/specs.ts";
import { hostSecretNames } from "../src/host/secrets.ts";
import { loadHostSpec } from "../src/host/spec-file.ts";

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
  const deps = fakeDeps();
  const fake = fakeSecretStore(store);
  deps.infra = fake.io;
  deps.log = (l) => logs.push(l);
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {} as NodeJS.ProcessEnv,
    engineDeps: deps,
  };
  const dir = tempDir("import-");
  const file = (text: string, mode = 0o600) => {
    const f = path.join(dir, `${Math.random().toString(36).slice(2)}.env`);
    fs.writeFileSync(f, text, { mode });
    fs.chmodSync(f, mode);
    return f;
  };
  const importFrom = (f: string, ...more: string[]) =>
    run(["secrets", "import", "--host", HOST, "--env-file", f, ...more], io);
  return { out, err, logs, fake, store, file, importFrom, deps };
}

describe("parsing", () => {
  it("reads NAME=value lines, quotes, export and comments, and expands nothing", () => {
    assert.deepEqual(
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
      {
        A: "1",
        B: "two words",
        C: 'line1\nline2 with "quotes" and $HOME',
        D: "raw $x # not a comment",
        E: "",
      },
    );
  });

  it("looks a secret up under a mapping, its own name, its UPPER_SNAKE form, then the conventional names", () => {
    assert.equal(
      upperSnake("tailscaleOAuthClientId"),
      "TAILSCALE_OAUTH_CLIENT_ID",
    );
    assert.deepEqual(envNamesFor("cloudflareApiKey"), [
      "cloudflareApiKey",
      "CLOUDFLARE_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "CF_API_TOKEN",
    ]);
    assert.equal(
      envNamesFor("gatewayAppId", { gatewayAppId: "APP" })[0],
      "APP",
    );
  });

  it("refuses a file other users can read", () => {
    const h = harness({});
    assert.throws(() => assertPrivateFile(h.file("A=1", 0o644)), {
      message: /chmod 600/,
    });
    assert.doesNotThrow(() => assertPrivateFile(h.file("A=1", 0o600)));
  });
});

describe("secrets import", () => {
  const spec = loadHostSpec(HOST, fakeDeps().root);
  const required = hostSecretNames(spec);

  it("stores what the file holds for this host, keeps what is stored, and prints names only", async () => {
    const { cloudflareApiKey: _c, hetznerToken: _h, ...rest } = TEST_SECRETS;
    const h = harness({ ...rest });
    assert.deepEqual(
      ["cloudflareApiKey", "hetznerToken"].filter((x) => !required.includes(x)),
      [],
    );
    const f = h.file(
      [
        `CLOUDFLARE_API_TOKEN=${CF}`,
        `hetznerToken="${HZ}"`,
        "gatewayBridgeSecret=would-replace-a-stored-one",
        "UNRELATED=x",
      ].join("\n"),
    );
    assert.equal(await h.importFrom(f), 0);
    assert.equal(h.store["cloudflareApiKey"], CF);
    assert.equal(h.store["hetznerToken"], HZ);
    // A stored secret is left alone without --overwrite.
    assert.equal(
      h.store["gatewayBridgeSecret"],
      TEST_SECRETS["gatewayBridgeSecret"],
    );
    assert.deepEqual(h.fake.writes.map((w) => w.value).sort(), [CF, HZ].sort());
    const text = h.out.join("\n");
    assert.ok(
      text.includes("stored cloudflareApiKey (from CLOUDFLARE_API_TOKEN)"),
      text,
    );
    assert.ok(text.includes("stored hetznerToken (from hetznerToken)"), text);
    assert.ok(text.includes("kept gatewayBridgeSecret"), text);
    assert.ok(text.includes("not used by this host: UNRELATED"), text);
    for (const line of [
      ...h.out,
      ...h.err,
      ...h.logs,
      ...h.fake.calls.map((c) => c.args.join(" ")),
    ]) {
      assert.ok(!line.includes(CF), line);
      assert.ok(!line.includes(HZ), line);
    }
    assert.deepEqual(h.fake.writes.map((w) => w.name).sort(), [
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
    assert.equal(
      await h.importFrom(f, "--dry-run", "--map", "cloudflareApiKey=MY_CF"),
      1,
    );
    assert.deepEqual(
      h.fake.writes.map((w) => w.value),
      [],
    );
    assert.equal(h.store["cloudflareApiKey"], undefined);
    assert.ok(
      h.out.join("\n").includes("would store cloudflareApiKey (from MY_CF)"),
    );
    assert.ok(h.out.join("\n").includes("missing hetznerToken"));

    assert.equal(
      await h.importFrom(f, "--overwrite", "--map", "cloudflareApiKey=MY_CF"),
      1,
    );
    assert.equal(h.store["cloudflareApiKey"], CF);
    assert.equal(h.store["gatewayBridgeSecret"], "fresh-bridge-secret-value");
  });

  it("needs both flags, a well-formed --map and a private file", async () => {
    const h = harness({ ...TEST_SECRETS });
    assert.equal(
      await run(["secrets", "import", "--host", "x"], {
        out: () => {},
        err: (s) => h.err.push(s),
        env: {} as NodeJS.ProcessEnv,
        engineDeps: h.deps,
      }),
      2,
    );
    assert.equal(await h.importFrom(h.file("A=1"), "--map", "nope"), 2);
    assert.equal(await h.importFrom(h.file("A=1", 0o640)), 1);
    assert.match(h.err.join("\n"), /chmod 600/);
    assert.deepEqual(
      h.fake.writes.map((w) => w.value),
      [],
    );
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
    assert.ok(h.err.join("\n").includes("AWS_SESSION_TOKEN is set"));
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
    assert.equal(
      await run(["secrets", "import", "--host", HOST, "--from-env"], io),
      0,
    );
    assert.equal(h.store["cloudflareApiKey"], CF);
    assert.equal(h.store["hetznerToken"], HZ);
    const text = h.out.join("\n");
    assert.ok(text.includes("stored hetznerToken (from HCLOUD_TOKEN)"), text);
    // The environment's other variables are not a finding.
    assert.ok(!text.includes("not used by this host"), text);
    for (const line of [...h.out, ...h.err, ...h.logs]) {
      assert.ok(!line.includes(CF), line);
      assert.ok(!line.includes(HZ), line);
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
    assert.equal(
      await run(
        ["secrets", "import", "--host", HOST, "--env-file", f, "--from-env"],
        io,
      ),
      2,
    );
    assert.equal(await run(["secrets", "import", "--host", HOST], io), 2);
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
    assert.equal(await run(args, io), 0);
    const minted = h.store["gatewayBridgeSecret"];
    assert.match(minted!, /^[0-9a-f]{64}$/);
    assert.ok(h.out.join("\n").includes("minted gatewayBridgeSecret"));
    assert.ok(!h.out.join("\n").includes(minted!));
    // A second run keeps it.
    assert.equal(await run(args, io), 0);
    assert.equal(h.store["gatewayBridgeSecret"], minted);
  });
});
