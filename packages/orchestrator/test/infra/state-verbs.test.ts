import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run } from "../../src/cli.ts";
import type { HostEngineDeps } from "../../src/host/deps.ts";
import { REPO_ROOT } from "../helpers/specs.ts";

/**
 * The `state` verbs from the command line: a key made here, the state exported to it at one place
 * and imported at another with the key handed over as a variable by name, names and counts
 * printed, never a value or the identity.
 */

function place(extra: NodeJS.ProcessEnv = {}) {
  const base = tempDir("state-verbs-");
  const root = path.join(base, "hq");
  fs.mkdirSync(path.join(root, "hosts"), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "examples", ".hq", "hosts", "docker.yml"),
    path.join(root, "hosts", "local.yml"),
  );
  fs.mkdirSync(path.join(base, "work"), { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    ORCHESTRATOR_WORKDIR: path.join(base, "work"),
    ...extra,
  };
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
    env,
    engineDeps: {
      env,
      root,
      fetch: async () => {
        throw new Error("no network");
      },
      now: () => new Date("2026-12-17T12:00:00Z"),
      log: () => {},
    } as unknown as HostEngineDeps,
  };
  return { base, out, err, io };
}

describe("hq state", () => {
  it("key, export, import: the key by file or by variable name; nothing secret printed", async () => {
    const a = place();
    const keyFile = path.join(a.base, "to.key");
    assert.equal(await run(["state", "key", "--out", keyFile], a.io), 0);
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    const identity = fs
      .readFileSync(keyFile, "utf8")
      .split("\n")
      .find((l) => l.startsWith("AGE-SECRET-KEY-1"))!;
    const recipient = a.out.join("\n").match(/recipient: (age1[0-9a-z]+)/)![1]!;
    assert.ok(!a.out.join("\n").includes(identity));
    // A second key over the first is refused.
    assert.equal(await run(["state", "key", "--out", keyFile], a.io), 2);

    assert.equal(
      await run(["secrets", "set", "gatewayBrokerSecret", "--host", "local"], {
        ...a.io,
        readStdin: async () => "VALUE-CANARY",
      }),
      0,
    );
    const file = path.join(a.base, "here.state.age");
    a.out.length = 0;
    assert.equal(
      await run(
        [
          "state",
          "export",
          "--host",
          "local",
          "--recipient",
          recipient,
          "--out",
          file,
        ],
        a.io,
      ),
      0,
    );
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const said = a.out.join("\n");
    assert.ok(said.includes("2 objects, 1 secret (gatewayBrokerSecret)"), said);
    assert.ok(!said.includes("VALUE-CANARY"), said);

    const b = place({ HQ_STATE_IDENTITY: identity });
    assert.equal(
      await run(
        [
          "state",
          "import",
          "--host",
          "local",
          "--in",
          file,
          "--identity-env",
          "HQ_STATE_IDENTITY",
        ],
        b.io,
      ),
      0,
    );
    const imported = b.out.join("\n");
    assert.ok(imported.includes("2 objects written"), imported);
    assert.ok(
      imported.includes("1 secret read back (gatewayBrokerSecret)"),
      imported,
    );
    assert.ok(!imported.includes(identity), imported);
    assert.ok(!imported.includes("VALUE-CANARY"), imported);
  });

  it("usage: a recipient that is not one, an output that exists, a missing identity, a move with no target", async () => {
    const a = place();
    const usage = async (argv: string[]) => {
      a.err.length = 0;
      const code = await run(argv, a.io);
      return { code, err: a.err.join("\n") };
    };
    let r = await usage([
      "state",
      "export",
      "--host",
      "local",
      "--recipient",
      "ssh-ed25519 AAAA",
      "--out",
      path.join(a.base, "x.age"),
    ]);
    assert.equal(r.code, 2);
    assert.ok(r.err.includes("is not an age recipient"), r.err);
    fs.writeFileSync(path.join(a.base, "exists.age"), "");
    r = await usage([
      "state",
      "export",
      "--host",
      "local",
      "--recipient",
      "age1kydx0epgn8mwxze9vads3c5ez8y74ewxfm33r9k3n9z6zssptehqjjrx8w",
      "--out",
      path.join(a.base, "exists.age"),
    ]);
    assert.ok(r.err.includes("already exists: nothing was written"), r.err);
    r = await usage([
      "state",
      "import",
      "--host",
      "local",
      "--in",
      path.join(a.base, "exists.age"),
    ]);
    assert.ok(
      r.err.includes("--identity <file> or --identity-env <NAME>"),
      r.err,
    );
    r = await usage(["state", "move", "--host", "local", "--to", "s3"]);
    assert.ok(
      r.err.includes("needs --region <region> and --state-bucket"),
      r.err,
    );
    r = await usage(["state", "move", "--host", "local", "--to", "r2"]);
    assert.ok(r.err.includes("needs --account <id>"), r.err);
    r = await usage(["state"]);
    assert.ok(r.err.includes("state takes one of"), r.err);
  });
});
