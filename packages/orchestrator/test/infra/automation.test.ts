import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  claimSharedWorkdir,
  orchestratorAutomation,
  SHARED_WORKDIR,
  stepsFromDiff,
} from "../../src/infra/automation.js";
import {
  INSTALL_CONFIG,
  prepareWorkdir,
  providerPins,
  renderEntry,
  renderInstallEntry,
} from "../../src/infra/workdir.js";
import type { SstRunner } from "../../src/infra/driver.js";

describe("orchestratorAutomation", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "auto-"));
  const calls: {
    args: readonly string[];
    env: NodeJS.ProcessEnv;
    cwd: string;
  }[] = [];
  const run: SstRunner = async (args, opts) => {
    calls.push({ args, env: opts.env, cwd: opts.cwd });
    if (args[0] === "diff")
      return {
        code: 0,
        stdout: JSON.stringify([
          { op: "create", urn: "u::a", type: "hcloud:index/server:Server" },
        ]),
        stderr: "",
      };
    if (args[0] === "state")
      return {
        code: 0,
        stdout: JSON.stringify({
          latest: {
            resources: [
              { urn: "u::s", type: "pulumi:pulumi:Stack" },
              { urn: "u::a", type: "hcloud:index/server:Server" },
            ],
          },
        }),
        stderr: "",
      };
    if (args[0] === "deploy") {
      fs.mkdirSync(path.join(opts.cwd, ".sst"), { recursive: true });
      fs.writeFileSync(
        path.join(opts.cwd, ".sst", "outputs.json"),
        JSON.stringify({ serverIp: "9.9.9.9", _protect: [] }),
      );
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  const open = async () =>
    orchestratorAutomation({ run, providers: { cloudflare: "6.19.0" } }).open({
      stackName: "example-host/dev-host",
      envVars: { ORCHESTRATOR_WORKDIR: tmp, CLOUDFLARE_API_TOKEN: "t" },
      entry: {
        app: "example-host",
        stage: "dev-host",
        home: "cloudflare",
        module: "/m.ts",
        exportName: "x",
        input: { a: 1 },
        secrets: { k: "v" },
      },
    });

  it("writes the entry and a secret-free input, and hands secrets over in the environment only", async () => {
    const stack = await open();
    const dir = path.join(tmp, "orchestrator", "example-host", "dev-host");
    const input = fs.readFileSync(path.join(dir, "clanker-input.json"), "utf8");
    expect(JSON.parse(input)).toEqual({ a: 1 });
    expect(fs.readFileSync(path.join(dir, "sst.config.ts"), "utf8")).toContain(
      'home: "cloudflare"',
    );
    expect((await stack.preview()).steps).toEqual([
      ["create", "hcloud:index/server:Server", "u::a"],
    ]);
    expect(calls.at(-1)!.env.ORCHESTRATOR_PROGRAM_SECRETS).toBe('{"k":"v"}');
    expect(
      fs.readFileSync(path.join(dir, "sst.config.ts"), "utf8"),
    ).not.toContain('v"');
  });

  it("a by-token provider is initialised only for a spec that uses it, in every home", async () => {
    const providersOf = (dir: string) =>
      /providers: (\{[^\n]*\})/.exec(
        fs.readFileSync(path.join(dir, "sst.config.ts"), "utf8"),
      )![1];
    const openWith = async (
      stage: string,
      home: "cloudflare" | "local",
      keys: Record<string, string[]>,
    ) => {
      await orchestratorAutomation({
        run,
        providers: { cloudflare: "6.19.0", hcloud: "1.32.1" },
      }).open({
        stackName: `example-host/${stage}`,
        envVars: { ORCHESTRATOR_WORKDIR: tmp },
        entry: {
          app: "example-host",
          stage,
          home,
          module: "/m.ts",
          exportName: "x",
          input: {},
          secrets: {},
          ...keys,
        },
      });
      return providersOf(path.join(tmp, "orchestrator", "example-host", stage));
    };
    // The bucket home keeps every pinned provider and adds AWS only when asked.
    expect(await openWith("a", "cloudflare", {})).toBe(
      '{"cloudflare":"6.19.0","hcloud":"1.32.1"}',
    );
    expect(
      await openWith("b", "cloudflare", { optionalProviderKeys: ["aws"] }),
    ).toBe('{"cloudflare":"6.19.0","hcloud":"1.32.1","aws":"7.20.0"}');
    // Another home initialises exactly the spec's own.
    expect(await openWith("c", "local", { providerKeys: ["aws"] })).toBe(
      '{"aws":"7.20.0"}',
    );
    expect(await openWith("d", "local", { providerKeys: ["hcloud"] })).toBe(
      '{"hcloud":"1.32.1"}',
    );
  });

  it("up returns the program outputs, export drops nothing, the host config is the stage", async () => {
    const stack = await open();
    expect(await stack.up()).toEqual({ serverIp: "9.9.9.9" });
    expect((await stack.export()).resources).toHaveLength(2);
    expect(await stack.hostConfig()).toBe("dev-host");
  });

  it("destroy previews every non-infrastructure resource and only removes when asked", async () => {
    const stack = await open();
    const before = calls.length;
    expect((await stack.destroy({ previewOnly: true })).steps).toEqual([
      ["delete", "hcloud:index/server:Server", "u::a"],
    ]);
    expect(calls.slice(before).some((c) => c.args[0] === "remove")).toBe(false);
    await stack.destroy();
    expect(calls.some((c) => c.args[0] === "remove")).toBe(true);
  });

  it("a diff that was read and changes nothing is `unchanged`, not an empty preview", async () => {
    const quiet: SstRunner = async (args, opts) =>
      args[0] === "diff"
        ? {
            code: 0,
            stdout: JSON.stringify([{ op: "same", urn: "u::a", type: "t" }]),
            stderr: "",
          }
        : run(args, opts);
    const stack = await orchestratorAutomation({
      run: quiet,
      providers: { cloudflare: "6.19.0" },
    }).open({
      stackName: "example-host/quiet",
      envVars: { ORCHESTRATOR_WORKDIR: tmp },
      entry: {
        app: "example-host",
        stage: "quiet",
        home: "cloudflare",
        module: "/m.ts",
        exportName: "x",
        input: {},
        secrets: {},
      },
    });
    expect(await stack.preview()).toEqual({
      steps: [],
      summary: {},
      unchanged: true,
    });
    expect((await (await open()).preview()).unchanged).toBeUndefined();
  });

  it("installs the packages the programs import even when the spec uses none, and initialises only what it asks for", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imported-"));
    await orchestratorAutomation({
      run,
      providers: { cloudflare: "6.19.0" },
    }).open({
      stackName: "example-host/vendor-free",
      envVars: { ORCHESTRATOR_WORKDIR: dir },
      entry: {
        app: "example-host",
        stage: "vendor-free",
        home: "local",
        module: "/m.ts",
        exportName: "x",
        input: {},
        providerKeys: [],
      },
    });
    const folder = path.join(
      dir,
      "orchestrator",
      "example-host",
      "vendor-free",
    );
    const install = fs.readFileSync(path.join(folder, INSTALL_CONFIG), "utf8");
    for (const name of ["docker", "command", "kubernetes"])
      expect(install).toContain(`"${name}"`);
    const entry = fs.readFileSync(path.join(folder, "sst.config.ts"), "utf8");
    expect(entry).toContain("providers: {}");
  });

  describe("a shared work folder (an app with a stage per developer)", () => {
    const openPod = (stage: string, dir: string) =>
      orchestratorAutomation({ run, providers: { cloudflare: "6.19.0" } }).open(
        {
          stackName: `acme-host-pods/${stage}`,
          envVars: { ORCHESTRATOR_WORKDIR: dir },
          entry: {
            app: "acme-host-pods",
            stage,
            home: "local",
            module: "/engine/src/infra/pod-dns-entry.ts",
            exportName: "orchestratorPodDns",
            input: { names: [`${stage}.example.test`] },
            sharedWorkdir: true,
          },
        },
      );

    it("every stage runs in ONE folder (providers install once) with its own stage and input", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-"));
      calls.length = 0;
      const a = await openPod("dev-alice", dir);
      await a.preview();
      const b = await openPod("dev-bob", dir);
      await b.preview();
      const shared = path.join(
        dir,
        "orchestrator",
        "acme-host-pods",
        SHARED_WORKDIR,
      );
      expect(
        fs.readdirSync(path.join(dir, "orchestrator", "acme-host-pods")),
      ).toEqual([SHARED_WORKDIR]);
      expect(new Set(calls.map((c) => c.cwd))).toEqual(new Set([shared]));
      expect(
        JSON.parse(
          fs.readFileSync(path.join(shared, "clanker-input.json"), "utf8"),
        ),
      ).toEqual({ names: ["dev-bob.example.test"] });
      const stages = calls
        .filter((c) => c.args[0] === "diff")
        .map((c) => c.args[c.args.indexOf("--stage") + 1]);
      expect(stages).toEqual(["dev-alice", "dev-bob"]);
    });

    it("a handle used after another stage opened the folder is refused, never run with the other stage's input", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-"));
      const a = await openPod("dev-alice", dir);
      await openPod("dev-bob", dir);
      await expect(a.up()).rejects.toThrow(
        /reopened for stage dev-bob — finish one stage before opening the next/,
      );
      await expect(a.preview()).rejects.toThrow(/reopened/);
    });

    it("outputs never come from the folder's local file, which is the last stage deployed there", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-"));
      const a = await openPod("dev-alice", dir);
      await a.up(); // the fake binary writes serverIp into the folder
      const b = await openPod("dev-bob", dir);
      expect(await b.outputs()).toEqual({});
    });

    it("a folder another live process holds is left alone: the stage gets its own", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-"));
      const shared = path.join(
        dir,
        "orchestrator",
        "acme-host-pods",
        SHARED_WORKDIR,
      );
      fs.mkdirSync(shared, { recursive: true });
      // pid 1 is alive and is not this process.
      fs.writeFileSync(path.join(shared, ".in-use"), "1");
      expect(claimSharedWorkdir(shared)).toBe(false);
      await openPod("dev-alice", dir);
      expect(
        fs.existsSync(
          path.join(
            dir,
            "orchestrator",
            "acme-host-pods",
            "dev-alice",
            "clanker-input.json",
          ),
        ),
      ).toBe(true);
      expect(fs.existsSync(path.join(shared, "clanker-input.json"))).toBe(
        false,
      );
      // A holder that is gone is replaced.
      fs.writeFileSync(path.join(shared, ".in-use"), "2147483646");
      expect(claimSharedWorkdir(shared)).toBe(true);
      expect(fs.readFileSync(path.join(shared, ".in-use"), "utf8")).toBe(
        String(process.pid),
      );
    });
  });

  it("stepsFromDiff drops same steps", () => {
    expect(
      stepsFromDiff([
        { op: "same", urn: "a", type: "t" },
        { op: "update", urn: "b", type: "t" },
      ]),
    ).toEqual([["update", "t", "b"]]);
  });
});

describe("renderEntry", () => {
  it("is deterministic and names no secret", () => {
    const o = {
      app: "example-host",
      home: "cloudflare" as const,
      module: "/m.ts",
      exportName: "orchestratorHost",
      inputFile: "/i.json",
      removal: "remove" as const,
      providers: providerPins(),
    };
    expect(renderEntry(o)).toBe(renderEntry(o));
    expect(renderEntry(o)).toMatchSnapshot();
  });
});

describe("the install twin", () => {
  const base = {
    app: "example-host",
    home: "cloudflare" as const,
    removal: "remove" as const,
    providers: { cloudflare: "6.19.0" },
  };

  it("declares the same app and providers but imports nothing", () => {
    const twin = renderInstallEntry(base);
    expect(twin).toContain('name: "example-host"');
    expect(twin).toContain('"cloudflare":"6.19.0"');
    expect(twin).not.toMatch(/import\(/);
    expect(twin).toMatch(/async run\(\) \{\s+return \{\};/);
  });

  it("prepareWorkdir writes both files, and the real one carries no secret", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twin-"));
    prepareWorkdir(
      dir,
      { ...base, module: "/m.ts", exportName: "x" },
      { a: 1 },
    );
    expect(fs.existsSync(path.join(dir, "sst.config.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(dir, INSTALL_CONFIG), "utf8")).toContain(
      "installs the pinned providers only",
    );
  });
});
