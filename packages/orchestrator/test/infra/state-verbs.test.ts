import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../../src/cli.js";
import type { HostEngineDeps } from "../../src/host/engine.js";
import type { SstRunner } from "../../src/infra/driver.js";
import { REPO_ROOT } from "../helpers/specs.js";

/**
 * The `state` verbs from the command line: a key made here, the state exported to it at one place
 * and imported at another with the key handed over as a variable by name, names and counts
 * printed, never a value or the identity.
 */

const APP = "local-host";

function binary(): SstRunner {
  return async (args, o) => {
    const stage = args[args.indexOf("--stage") + 1]!;
    const dir = path.join(o.env.XDG_CONFIG_HOME!, "sst", "state");
    const file = path.join(dir, "secret", APP, `${stage}.json`);
    const read = (): Record<string, string> =>
      fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    if (args[0] === "secret" && args[1] === "set") {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({ ...read(), [args[2]!]: o.input ?? "" }),
      );
      fs.mkdirSync(path.join(dir, "passphrase", APP), { recursive: true });
      fs.writeFileSync(path.join(dir, "passphrase", APP, `${stage}.json`), "p");
    }
    if (args[0] === "secret" && args[1] === "list")
      return {
        code: 0,
        stderr: "",
        stdout: [
          `# ${APP}/${stage}`,
          ...Object.entries(read()).map(([k, v]) => `${k}=${v}`),
        ].join("\n"),
      };
    return { code: 0, stdout: "", stderr: "" };
  };
}

function place(extra: NodeJS.ProcessEnv = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "state-verbs-"));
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
      infraRun: binary(),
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
    expect(await run(["state", "key", "--out", keyFile], a.io)).toBe(0);
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    const identity = fs
      .readFileSync(keyFile, "utf8")
      .split("\n")
      .find((l) => l.startsWith("AGE-SECRET-KEY-1"))!;
    const recipient = a.out.join("\n").match(/recipient: (age1[0-9a-z]+)/)![1]!;
    expect(a.out.join("\n")).not.toContain(identity);
    // A second key over the first is refused.
    expect(await run(["state", "key", "--out", keyFile], a.io)).toBe(2);

    expect(
      await run(["secrets", "set", "gatewayBrokerSecret", "--host", "local"], {
        ...a.io,
        readStdin: async () => "VALUE-CANARY",
      }),
    ).toBe(0);
    const file = path.join(a.base, "here.state.age");
    a.out.length = 0;
    expect(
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
    ).toBe(0);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const said = a.out.join("\n");
    expect(said).toContain("2 objects, 1 secret (gatewayBrokerSecret)");
    expect(said).not.toContain("VALUE-CANARY");

    const b = place({ HQ_STATE_IDENTITY: identity });
    expect(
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
    ).toBe(0);
    const imported = b.out.join("\n");
    expect(imported).toContain("2 objects written");
    expect(imported).toContain("1 secret read back (gatewayBrokerSecret)");
    expect(imported).not.toContain(identity);
    expect(imported).not.toContain("VALUE-CANARY");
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
    expect(r.code).toBe(2);
    expect(r.err).toContain("is not an age recipient");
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
    expect(r.err).toContain("already exists: nothing was written");
    r = await usage([
      "state",
      "import",
      "--host",
      "local",
      "--in",
      path.join(a.base, "exists.age"),
    ]);
    expect(r.err).toContain("--identity <file> or --identity-env <NAME>");
    r = await usage(["state", "move", "--host", "local", "--to", "s3"]);
    expect(r.err).toContain("an AWS state is not moved yet");
    r = await usage(["state", "move", "--host", "local", "--to", "r2"]);
    expect(r.err).toContain("needs --account <id>");
    r = await usage(["state"]);
    expect(r.err).toContain("state takes one of");
  });
});
