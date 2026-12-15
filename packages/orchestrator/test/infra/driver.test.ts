import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  InfraCommandError,
  InfraDriver,
  firstJson,
  parseSecretList,
  presentLine,
  resolveSstBinary,
  type SstRunner,
} from "../../src/infra/driver.js";

interface Call {
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  input?: string | undefined;
}

function fake(
  answers: Record<string, { code?: number; stdout?: string; stderr?: string }>,
) {
  const calls: Call[] = [];
  const run: SstRunner = async (args, opts) => {
    calls.push({ args, env: opts.env, input: opts.input });
    const key = args.slice(0, 2).join(" ");
    const a = answers[key] ?? answers[args[0]!] ?? {};
    return {
      code: a.code ?? 0,
      stdout: a.stdout ?? "",
      stderr: a.stderr ?? "",
    };
  };
  return { run, calls };
}

function driver(run: SstRunner) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "drv-"));
  // pretend the providers are installed so `install` is skipped
  fs.mkdirSync(path.join(cwd, ".sst/platform/node_modules/@pulumi/pulumi"), {
    recursive: true,
  });
  return {
    cwd,
    d: new InfraDriver({
      cwd,
      stage: "dev-host",
      env: { CLOUDFLARE_API_TOKEN: "tok-secret-value" },
      run,
    }),
  };
}

describe("the stage's environment file", () => {
  it("is read once, removed, and refused when the program wrote none", () => {
    const { d, cwd } = driver(fake({}).run);
    expect(() => d.readEnv()).toThrow(/wrote no environment/);
    fs.writeFileSync(d.envFile(), '{"A_B":"x y","C":"z"}\n');
    expect(d.readEnv()).toEqual({ A_B: "x y", C: "z" });
    expect(fs.existsSync(path.join(cwd, "stage-env.json"))).toBe(false);
    fs.writeFileSync(d.envFile(), '{"STALE":"1"}\n');
    d.clearEnv();
    expect(fs.existsSync(d.envFile())).toBe(false);
  });
});

describe("InfraDriver", () => {
  it("turns telemetry off, pins the stage and never puts a value in argv", async () => {
    const f = fake({ "secret set": {} });
    const { d } = driver(f.run);
    await d.setSecret("ShetznerToken", "hcloud-value-123");
    const c = f.calls[0]!;
    expect(c.args).toEqual([
      "secret",
      "set",
      "ShetznerToken",
      "--stage",
      "dev-host",
    ]);
    expect(c.args.join(" ")).not.toContain("hcloud-value-123");
    expect(c.input).toBe("hcloud-value-123");
    expect(c.env.SST_TELEMETRY_DISABLED).toBe("1");
    expect(c.env.DO_NOT_TRACK).toBe("1");
    expect(c.env.SST_STAGE).toBe("dev-host");
    expect(c.env.CLOUDFLARE_API_TOKEN).toBe("tok-secret-value");
  });

  it("parses a diff after a banner and reads secrets back", async () => {
    const f = fake({
      diff: {
        stdout:
          'banner\n[{"op":"import","urn":"u::x","type":"random:index/randomBytes:RandomBytes"}]',
      },
      "secret list": {
        stdout: "# app/stage\nShetznerToken=abc\nSREDISQ5fURL=https://x=y\n",
      },
    });
    const { d } = driver(f.run);
    expect((await d.diff())[0]).toMatchObject({ op: "import" });
    expect(await d.listSecrets()).toEqual({
      ShetznerToken: "abc",
      SREDISQ5fURL: "https://x=y",
    });
  });

  it("reads an app-wide fallback under the stage's own values: the stage wins, the fallback fills the rest", async () => {
    const out =
      "# fallback\nSsharedKey=from-fallback\nSboth=fallback-value\n\n# app/stage\nSboth=stage-value\nSown=mine\n";
    expect(parseSecretList(out)).toEqual({
      fallback: { SsharedKey: "from-fallback", Sboth: "fallback-value" },
      stage: { Sboth: "stage-value", Sown: "mine" },
    });
    const { d } = driver(fake({ "secret list": { stdout: out } }).run);
    expect(await d.listSecrets()).toEqual({
      SsharedKey: "from-fallback",
      Sboth: "stage-value",
      Sown: "mine",
    });
    expect(await d.listFallbackSecrets()).toEqual({
      SsharedKey: "from-fallback",
      Sboth: "fallback-value",
    });
    // colour codes around a heading do not hide the section
    expect(
      parseSecretList("\u001b[1m# fallback\u001b[0m\nSa=1\n# app/s\nSb=2\n"),
    ).toEqual({ fallback: { Sa: "1" }, stage: { Sb: "2" } });
  });

  it("stores an all-stages value as the fallback, the value on stdin only", async () => {
    const f = fake({});
    const { d } = driver(f.run);
    await d.setSecret("SsharedKey", "shared-value-1", { fallback: true });
    const c = f.calls[0]!;
    expect(c.args).toEqual([
      "secret",
      "set",
      "SsharedKey",
      "--fallback",
      "--stage",
      "dev-host",
    ]);
    expect(c.args.join(" ")).not.toContain("shared-value-1");
    expect(c.input).toBe("shared-value-1");
  });

  it("reads a stage that has stored nothing as an empty list, not a failure", async () => {
    const f = fake({
      "secret list": { code: 1, stdout: "\u2715  No secrets found\n" },
    });
    expect(await driver(f.run).d.listSecrets()).toEqual({});
    const g = fake({ "secret list": { code: 1, stderr: "token rejected" } });
    await expect(driver(g.run).d.listSecrets()).rejects.toThrow(
      /listing the secrets failed/,
    );
  });

  it("exports state (latest or deployment) and treats a missing stage as empty", async () => {
    const f = fake({
      "state export": {
        stdout: JSON.stringify({
          latest: { resources: [{ urn: "a", type: "t", id: "1" }] },
        }),
      },
    });
    expect((await driver(f.run).d.exportState()).resources).toHaveLength(1);
    const g = fake({
      "state export": { code: 1, stderr: "state does not exist" },
    });
    expect((await driver(g.run).d.exportState()).resources).toEqual([]);
  });

  it("pipes y to a state removal and filters the outputs bookkeeping", async () => {
    const f = fake({});
    const { d, cwd } = driver(f.run);
    await d.forgetFromState("tunnel-secret");
    expect(f.calls[0]!.input).toBe("y\n");
    fs.writeFileSync(
      path.join(cwd, ".sst/outputs.json"),
      JSON.stringify({ serverIp: "1.2.3.4", _protect: [] }),
    );
    expect(d.readOutputs()).toEqual({ serverIp: "1.2.3.4" });
  });

  it("fails with a masked, reworded tail", async () => {
    const f = fake({
      deploy: {
        code: 1,
        stderr: "run sst secret set Foo then sst deploy again",
      },
    });
    const { d } = driver(f.run);
    const err = await d.deploy().catch((e) => e);
    expect(err).toBeInstanceOf(InfraCommandError);
    expect(String(err.message)).toContain("orchestrator secrets set Foo");
    expect(String(err.message)).toContain("orchestrator infra deploy");
    expect(String(err.message)).not.toMatch(/\bsst\b/);
  });

  it("presentLine rewords every binary verb", () => {
    expect(
      presentLine("try sst diff, sst remove, sst refresh and sst unlock"),
    ).toBe(
      "try orchestrator infra diff, orchestrator infra remove, orchestrator infra refresh and orchestrator infra unlock",
    );
  });

  it("installs the providers with the twin config, once, before any other command", async () => {
    const f = fake({});
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "drv-fresh-"));
    const d = new InfraDriver({ cwd, stage: "dev-host", env: {}, run: f.run });
    await d.diff().catch(() => {});
    await d.listSecrets();
    expect(f.calls[0]!.args).toEqual([
      "install",
      "--config",
      "sst.install.config.ts",
      "--stage",
      "dev-host",
    ]);
    expect(f.calls.filter((c) => c.args[0] === "install")).toHaveLength(1);
  });

  it("adds the binary's own log tail to a failure", async () => {
    const f = fake({
      deploy: { code: 1, stderr: "Unexpected error occurred" },
    });
    const { d, cwd } = driver(f.run);
    fs.mkdirSync(path.join(cwd, ".sst", "log"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".sst", "log", "sst.log"),
      'info fine\nlevel=ERROR msg="Cannot find package @pulumi/hcloud"\n',
    );
    const err = await d.deploy().catch((e) => e);
    expect(String(err.message)).toContain("Cannot find package @pulumi/hcloud");
  });

  it("a failed diff names each step and the lines that complain, not the JSON tail", async () => {
    const events = JSON.stringify([
      {
        op: "import",
        urn: "urn:pulumi:s::a::t:x:Y::host-tunnel",
        type: "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared",
      },
      {
        op: "replace",
        urn: "urn:pulumi:s::a::t:x:Y::host",
        type: "hcloud:index/server:Server",
        diffs: ["userData"],
      },
    ]);
    const f = fake({
      diff: {
        code: 1,
        stdout: `${events}\n`,
        stderr:
          "error: inputs to import do not match the existing resource\nstack run had errors",
      },
    });
    const { d } = driver(f.run);
    const err = await d.diff().catch((e) => e);
    expect(err).toBeInstanceOf(InfraCommandError);
    const msg = String(err.message);
    expect(msg).toContain(
      "step: import cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared `host-tunnel`",
    );
    expect(msg).toContain(
      "step: replace hcloud:index/server:Server `host` (userData)",
    );
    expect(msg).toContain("inputs to import do not match");
    expect(msg).not.toContain('"urn"');
  });

  it("a failed diff asks the plain form once for the resource errors", async () => {
    const calls: string[][] = [];
    const run: SstRunner = async (args) => {
      calls.push([...args]);
      if (args.includes("--json"))
        return { code: 1, stdout: "[]", stderr: "stack run had errors" };
      return {
        code: 1,
        stderr: "",
        stdout:
          "|  Create      host-ssh-key hcloud:index:SshKey\n|  Error       host hcloud:index:Server\ninputs to import do not match the existing resource:\n  sshKeys: expected [a], got []\n\n|  Create      other\n",
      };
    };
    const { d } = driver(run);
    const err = await d.diff().catch((e) => e);
    expect(String(err.message)).toContain("resource errors:");
    expect(String(err.message)).toContain(
      "Error       host hcloud:index:Server",
    );
    expect(String(err.message)).toContain("inputs to import do not match");
    expect(String(err.message)).not.toContain("host-ssh-key");
    expect(calls.filter((c) => c[0] === "diff")).toHaveLength(2);
  });

  it("a stack-level failure with no resource names the call in the binary's log", async () => {
    const run: SstRunner = async (args) => {
      if (args.includes("--json"))
        return { code: 1, stdout: "[]", stderr: "stack run had errors" };
      expect(args).toContain("--print-logs");
      return {
        code: 1,
        stdout: "|  Error       EOF\n",
        stderr:
          "INFO refreshing cloudflare:index/zone:Zone clanker\nERROR GET https://api.example.test/zones: EOF\nINFO done\n",
      };
    };
    const { d } = driver(run);
    const err = await d.diff().catch((e) => e);
    const msg = String(err.message);
    expect(msg).toContain("the binary's log:");
    expect(msg).toContain("GET https://api.example.test/zones: EOF");
    expect(msg).not.toContain("INFO done");
  });

  it("an empty state object points at the stage's snapshots", async () => {
    const run: SstRunner = async (args) => {
      if (args.includes("--json"))
        return { code: 1, stdout: "[]", stderr: "stack run had errors" };
      return {
        code: 1,
        stdout: "|  Error       EOF\n",
        stderr:
          "ERROR state file might be corrupted service=project.run err=EOF\n",
      };
    };
    const { d } = driver(run);
    const err = await d.diff().catch((e) => e);
    expect(String(err.message)).toContain("newest snapshot/<app>/<stage>/");
  });

  it("firstJson refuses output with no JSON", () => {
    expect(() => firstJson("nothing", "[")).toThrow(/no JSON/);
  });
});

describe("the binary for this machine", () => {
  // The per-platform package belongs to the tool's own package, not to the engine: a
  // layout that does not hoist (pnpm's) keeps it out of the engine's reach, and every
  // real verb died at "Cannot find module" on the runner while the mocked suites passed.
  it("is found where the tool's own package is installed, not by hoisting", () => {
    const bin = resolveSstBinary();
    expect(path.basename(bin)).toBe("sst");
    expect(fs.statSync(bin).isFile()).toBe(true);
    expect(bin).toContain(`sst-${process.platform}-${process.arch}`);
  });
});
