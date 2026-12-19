import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { ActionNeededError } from "../src/action-needed.js";
import { rememberSpecDir } from "../src/providers/custom.js";
import {
  hostConverge,
  hostDown,
  hostUp,
  targetFromOutputs,
  type Automation,
  type HostEngineDeps,
  type OpenStackArgs,
  type StackHandle,
} from "../src/host/engine.js";
import type { SshRunner, SshTarget } from "../src/transport/ssh.js";
import { HOST_KEY_SECRET } from "../src/host/hostkey.js";
import {
  EXEC_MAX_OUTPUT_BYTES,
  EXEC_PROTOCOL_VERSION,
  ExecProviderError,
  NO_MACHINE_ADDRESS,
  execAcquire,
  execCommandLine,
  execDoctor,
  execList,
  execMachineName,
  execRelease,
  execResolve,
  spawnProgram,
  type ExecContext,
  type ExecIdentity,
  type ExecProcessResult,
} from "../src/providers/machine/exec.js";
import { machineProvider } from "../src/providers/machine/index.js";
import { buildHostProgram } from "../src/program.js";
import { assertWithinBudget } from "../src/host/cost.js";
import { profilesOf } from "../src/profiles.js";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
import { requiredSecrets } from "../src/schema/preflight.js";
import { fakeFetch } from "./helpers/fake-fetch.js";
import { fakeSecretStore } from "./helpers/fake-store.js";
import {
  installMocks,
  resolve,
  runProgram,
} from "./helpers/host-pulumi-mock.js";
import { freshSpec, REPO_ROOT, TEST_SECRETS } from "./helpers/specs.js";

/**
 * `machine.provider: exec`: a machine a program of the owner's hands over, over versioned JSON on stdio. The
 * program here is a real script (`helpers/exec-machine-program.mjs`) that keeps its inventory in a file, so the
 * protocol is spoken for real; the engine's other seams (the stack, ssh, the store) are the fakes of
 * `host-engine.test.ts`.
 */
const HELPERS = path.join(__dirname, "helpers");
const TOKEN = "fake-provider-token-LEAK-CANARY";
const SECRETS: Record<string, string> = { ...TEST_SECRETS, fakeToken: TOKEN };

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exec-provider-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface World {
  spec: HostSpec;
  state: string;
  log: string;
  inventory: () => { identity: ExecIdentity; address: string }[];
  requests: () => {
    request: {
      operation: string;
      identity?: unknown;
      desired?: unknown;
      host: unknown;
      config: Record<string, unknown>;
      protocolVersion: number;
    };
    env: Record<string, string>;
    cwd: string;
  }[];
  ops: () => string[];
}

let counter = 0;
/** A host whose machine is the fake program's, with its own inventory and request log. */
function world(
  o: {
    settings?: Record<string, unknown>;
    fault?: Record<string, string>;
    command?: string[];
    timeoutSeconds?: number;
    id?: string;
  } = {},
): World {
  const dir = path.join(tmp, `w${++counter}`);
  fs.mkdirSync(dir);
  const state = path.join(dir, "inventory.json");
  const log = path.join(dir, "requests.jsonl");
  const spec = freshSpec({
    ...(o.id ? { id: o.id, namePrefix: o.id } : {}),
    machine: {
      provider: "exec",
      exec: {
        command: o.command ?? ["node", "exec-machine-program.mjs"],
        env: { FAKE_TOKEN: "secret:fakeToken" },
        settings: {
          state,
          log,
          address: "198.51.100.7",
          fault: o.fault ?? {},
          ...(o.settings ?? {}),
        },
        timeoutSeconds: o.timeoutSeconds ?? 20,
      },
      firewall: { ssh: true },
    },
    runtime: "compose",
    transport: { provider: "ssh", ssh: { user: "ubuntu" } },
    ingress: { provider: "none" },
    access: { provider: "none" },
  } as never);
  rememberSpecDir(spec, HELPERS);
  const requests = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  return {
    spec,
    state,
    log,
    inventory: () =>
      fs.existsSync(state)
        ? JSON.parse(fs.readFileSync(state, "utf8")).machines
        : [],
    requests,
    ops: () => requests().map((r) => r.request.operation),
  };
}

function ctxOf(
  w: World,
  extra: Partial<ExecContext> & { lines?: string[] } = {},
): ExecContext {
  const { lines, ...rest } = extra;
  return {
    spec: w.spec,
    secrets: SECRETS,
    cwd: HELPERS,
    log: (l) => lines?.push(l),
    ...rest,
  };
}

describe("the protocol, against a real program", () => {
  it("doctor, acquire, resolve, list and release speak version 1 and name the host", async () => {
    const w = world();
    const ctx = ctxOf(w);
    expect(await execDoctor(ctx)).toEqual({ message: "fake provider ready" });
    expect(await execResolve(ctx)).toBeUndefined();
    expect(await execList(ctx)).toEqual([]);

    const made = await execAcquire(ctx);
    expect(made.created).toBe(true);
    expect(made.address).toBe("198.51.100.7");
    expect(made.identity).toEqual({
      hostId: w.spec.id,
      name: execMachineName(w.spec),
      cloudId: "fake-1",
    });
    expect(execMachineName(w.spec)).toBe(w.spec.namePrefix);

    const found = await execResolve(ctx);
    expect(found?.identity).toEqual(made.identity);
    expect(found?.created).toBe(false);
    expect(await execList(ctx)).toEqual([made.identity]);

    await execRelease(ctx, made.identity);
    expect(w.inventory()).toEqual([]);
    expect(await execList(ctx)).toEqual([]);

    // Every request carried the version, the operation, the host and its own config.
    const sent = w.requests().map((r) => r.request);
    expect(sent.map((r) => r.operation)).toEqual([
      "doctor",
      "resolve",
      "list",
      "acquire",
      "resolve",
      "list",
      "release",
      "list",
    ]);
    for (const r of sent) {
      expect(r.protocolVersion).toBe(EXEC_PROTOCOL_VERSION);
      expect(r.host).toEqual({ id: w.spec.id, namePrefix: w.spec.namePrefix });
      expect(r.config.state).toBe(w.state);
    }
    const acquire = sent.find((r) => r.operation === "acquire")!;
    expect(acquire.desired).toEqual({
      hostId: w.spec.id,
      name: w.spec.namePrefix,
      ssh: { user: "ubuntu", publicKey: TEST_SECRETS.hostSshPublicKey },
    });
    const release = sent.find((r) => r.operation === "release")!;
    expect(release.identity).toEqual(made.identity);
  });

  it("acquire is idempotent on the host id: asked twice, one machine and `created` only the first time", async () => {
    const w = world();
    const ctx = ctxOf(w);
    const first = await execAcquire(ctx);
    const second = await execAcquire(ctx);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.identity).toEqual(first.identity);
    expect(w.inventory()).toHaveLength(1);
  });

  it("a program's machines of OTHER hosts are never this host's: list leaves them out", async () => {
    const w = world();
    const other = world({ id: "other-host" });
    fs.writeFileSync(
      other.state,
      JSON.stringify({
        machines: [
          {
            identity: {
              hostId: "other-host",
              name: "other-host",
              cloudId: "o-1",
            },
            address: "203.0.113.9",
          },
        ],
      }),
    );
    // One inventory shared by two hosts, as a real account is.
    fs.copyFileSync(other.state, w.state);
    const ctx = ctxOf(w);
    expect(await execList(ctx)).toEqual([]);
    await execAcquire(ctx);
    expect((await execList(ctx)).map((i) => i.hostId)).toEqual([w.spec.id]);
    expect(w.inventory()).toHaveLength(2);
  });
});

describe("a release names the full identity, and a wrong one is refused", () => {
  async function held() {
    const w = world();
    const ctx = ctxOf(w);
    const made = await execAcquire(ctx);
    return { w, ctx, identity: made.identity };
  }

  it("the program refuses a cloudId it does not hold, and nothing is removed", async () => {
    const { w, ctx, identity } = await held();
    await expect(
      execRelease(ctx, { ...identity, cloudId: "fake-99" }),
    ).rejects.toThrow(/refusing: no machine is held under/);
    expect(w.inventory()).toHaveLength(1);
    // The right one still goes.
    await execRelease(ctx, identity);
    expect(w.inventory()).toHaveLength(0);
  });

  it("the engine refuses another host's machine, a wrong name and an incomplete identity before the program runs", async () => {
    const { w, ctx, identity } = await held();
    const before = w.ops().length;
    await expect(
      execRelease(ctx, { ...identity, hostId: "other-host" }),
    ).rejects.toThrow(/for host `other-host`, not for `acme-hel1`/);
    await expect(
      execRelease(ctx, { ...identity, name: "someone-elses" }),
    ).rejects.toThrow(/is named `someone-elses`/);
    await expect(
      execRelease(ctx, {
        hostId: identity.hostId,
        name: identity.name,
      } as never),
    ).rejects.toThrow(/full identity/);
    await expect(
      execRelease(ctx, { ...identity, extra: "x" } as never),
    ).rejects.toThrow(/full identity/);
    expect(w.ops()).toHaveLength(before);
    expect(w.inventory()).toHaveLength(1);
  });

  it("a program that says it released something else is caught", async () => {
    const w = world({ fault: { release: "echo" } });
    const ctx = ctxOf(w);
    const made = await execAcquire(ctx);
    await expect(execRelease(ctx, made.identity)).rejects.toThrow(
      /does not say `released: true` for exactly `fake-1`/,
    );
  });
});

describe("what a program may get wrong, named", () => {
  const ask = (
    fault: Record<string, string>,
    f: (c: ExecContext) => Promise<unknown>,
  ) => f(ctxOf(world({ fault })));

  it("an answer that is not JSON; a wrong version; an exit code; a machine of another host", async () => {
    await expect(ask({ resolve: "badjson" }, execResolve)).rejects.toThrow(
      /did not answer with one JSON object/,
    );
    await expect(ask({ doctor: "version" }, execDoctor)).rejects.toThrow(
      /protocol version 2, and this engine speaks 1/,
    );
    await expect(ask({ doctor: "exit" }, execDoctor)).rejects.toThrow(
      /machine\.exec doctor: .* exited 3/,
    );
    await expect(ask({ acquire: "otherhost" }, execAcquire)).rejects.toThrow(
      /for host `someone-else`, not for `acme-hel1`/,
    );
  });

  it("`list` must be an array: a missing or null one proves nothing", async () => {
    await expect(ask({ list: "nonarray" }, execList)).rejects.toThrow(
      /`machines` must be an array/,
    );
    await expect(ask({ list: "missing" }, execList)).rejects.toThrow(
      /`machines` must be an array/,
    );
  });

  it("a program that hangs is stopped at its deadline; one that floods; one that is not there", async () => {
    const hang = world({ fault: { doctor: "hang" }, timeoutSeconds: 1 });
    await expect(execDoctor(ctxOf(hang))).rejects.toThrow(
      /did not answer in 1 s \(`machine\.exec\.timeoutSeconds`\)/,
    );
    await expect(ask({ doctor: "flood" }, execDoctor)).rejects.toThrow(
      new RegExp(`more than ${EXEC_MAX_OUTPUT_BYTES} bytes`),
    );
    const gone = world({ command: ["no-such-program-clanker"] });
    await expect(execDoctor(ctxOf(gone))).rejects.toThrow(
      /no-such-program-clanker could not be started/,
    );
    expect(
      await spawnProgram({
        command: "node",
        args: ["-e", "process.exit(0)"],
        cwd: HELPERS,
        env: { PATH: process.env.PATH! },
        stdin: "",
        timeoutMs: 5000,
      }),
    ).toMatchObject({ end: "exited", code: 0, stdout: "" });
    expect(ExecProviderError.name).toBe("ExecProviderError");
  });

  it("the deadline holds for a program whose child keeps its output open, and the child is stopped too", async () => {
    const started = Date.now();
    const hung = await spawnProgram({
      command: "sh",
      args: ["-c", "sleep 30; echo hi"],
      cwd: HELPERS,
      env: { PATH: process.env.PATH! },
      stdin: "",
      timeoutMs: 700,
    });
    expect(hung.end).toBe("timed-out");
    // A program that exits while a descendant still holds the pipe is stopped at the deadline as well.
    const orphan = await spawnProgram({
      command: "sh",
      args: ["-c", "sleep 30 & echo started"],
      cwd: HELPERS,
      env: { PATH: process.env.PATH! },
      stdin: "",
      timeoutMs: 700,
    });
    expect(orphan.end).toBe("timed-out");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("an error answer is the program's own words, with the secret values starred out", async () => {
    const lines: string[] = [];
    const w = world({ fault: { doctor: "exit" } });
    await expect(execDoctor(ctxOf(w, { lines }))).rejects.toThrow(/exited 3/);
    const said = lines.join("\n");
    expect(said).toContain("cannot reach the account");
    expect(said).not.toContain(TOKEN);
  });

  it('a program that answers {"error"} is a failure with that message', async () => {
    const run = async (): Promise<ExecProcessResult> => ({
      end: "exited",
      code: 0,
      stdout: JSON.stringify({ error: `no quota for ${TOKEN}` }),
      stderr: "",
    });
    await expect(execDoctor(ctxOf(world(), { run }))).rejects.toThrow(
      /machine\.exec doctor: no quota for \*+/,
    );
  });
});

describe("what the program is run with", () => {
  it("only an allowlisted environment plus its own `env` secrets; no shell; the spec's folder; the deadline", async () => {
    const w = world();
    await execDoctor(
      ctxOf(w, {
        env: {
          PATH: process.env.PATH!,
          HOME: "/home/x",
          AWS_SECRET_ACCESS_KEY: "must-not-leak",
          GITHUB_TOKEN: "must-not-leak",
          HTTPS_PROXY: "http://proxy.invalid:3128",
        },
      }),
    );
    const { env, cwd } = w.requests()[0]!;
    expect(env.FAKE_TOKEN).toBe(TOKEN);
    expect(env.HOME).toBe("/home/x");
    expect(env.HTTPS_PROXY).toBe("http://proxy.invalid:3128");
    expect(JSON.stringify(env)).not.toContain("must-not-leak");
    expect(Object.keys(env)).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(fs.realpathSync(cwd)).toBe(fs.realpathSync(HELPERS));
  });

  it("an argument list: a path with a slash is the spec's folder's, a bare name is looked up", () => {
    const rel = world({ command: ["./bin/hand-over", "--json"] });
    expect(execCommandLine(rel.spec, "/repo/hosts")).toEqual({
      command: "/repo/hosts/bin/hand-over",
      args: ["--json"],
    });
    const abs = world({ command: ["/opt/hand-over"] });
    expect(execCommandLine(abs.spec, "/repo/hosts").command).toBe(
      "/opt/hand-over",
    );
    const bare = world({ command: ["hand-over", "x y"] });
    expect(execCommandLine(bare.spec, "/repo/hosts")).toEqual({
      command: "hand-over",
      args: ["x y"],
    });
  });
});

/** The engine's seams, as `host-engine.test.ts` fakes them, with a stack that holds the program's address. */
function engine(w: World, o: { previewFails?: boolean } = {}) {
  const ops: string[] = [];
  const logs: string[] = [];
  const opened: OpenStackArgs[] = [];
  const sshScripts: { target: SshTarget; script: string }[] = [];
  const esc: Record<string, string> = { ...SECRETS };
  const store = fakeSecretStore(esc);
  let held = false;
  const automation: Automation = {
    open: async (args) => {
      opened.push(args);
      ops.push("open");
      const machine = (args.entry.input as { machine?: { address: string } })
        .machine;
      const address = machine?.address ?? NO_MACHINE_ADDRESS;
      const handle: StackHandle = {
        preview: async () => {
          ops.push("preview");
          if (o.previewFails) throw new Error("the preview was refused");
          return {
            steps: [["update", "exec:index/host:Host", "urn:x"]],
            summary: {},
          };
        },
        up: async () => {
          ops.push("up");
          held = true;
          return { serverIp: address };
        },
        destroy: async (o) => {
          ops.push(o?.previewOnly ? "destroy:preview" : "destroy");
          // The machine is still there when the stack goes: the program removes it afterwards.
          expect(w.inventory().length > 0 || !held).toBe(true);
          return { steps: [["delete", "x:index/y:Y", "urn:x"]] };
        },
        outputs: async () => ({ serverIp: "stale-address-from-state" }),
        hostConfig: async () => undefined,
        export: async () => ({ resources: [] }),
      };
      return handle;
    },
  };
  const ssh: SshRunner = {
    run: async (target, script) => {
      sshScripts.push({ target, script });
      ops.push("ssh:run");
      return "";
    },
    waitReady: async () => {
      ops.push("ssh:wait");
    },
  };
  const deps: HostEngineDeps = {
    env: { REPLICATOR_STATE_TOKEN: "state-x" },
    infraRun: store.run,
    fetch: fakeFetch([]).fetch,
    ssh,
    automation,
    keygen: async () => {
      throw new Error("the key is already stored");
    },
    probeTcp: async () => false,
    tailnetWait: { attempts: 1, delayMs: 1 },
    exposureSettle: { attempts: 1, delayMs: 1 },
    destroyRetry: { attempts: 1, delayMs: 1 },
    log: (l) => logs.push(l),
    now: () => new Date("2026-12-18T00:00:00Z"),
    root: REPO_ROOT,
  };
  return { deps, ops, logs, opened, sshScripts, esc };
}

describe("`host up` and `host down` with a program behind the machine", () => {
  it("up: doctor, then acquire, then the converge to the address the program gave; down: the stack, then every release by full identity, then the inventory is empty", async () => {
    const w = world();
    const e = engine(w);
    const out = await hostUp(w.spec, e.deps);
    expect(out.serverIp).toBe("198.51.100.7");
    expect(w.ops().slice(0, 2)).toEqual(["doctor", "acquire"]);
    expect(w.inventory()).toHaveLength(1);

    // The program's address is the host program's input, and the converge's target; a stale address in the state is not used.
    expect(e.opened[0]!.entry.input).toMatchObject({
      machine: { address: "198.51.100.7" },
    });
    const converge = e.sshScripts.find((s) => s.script.length > 0)!;
    expect(converge.target.host).toBe("198.51.100.7");
    expect(converge.target.user).toBe("ubuntu");
    expect(converge.script).toContain("existing server bootstrap");
    // The program's token is the program's: never in the stack's input, env or the converge's script.
    expect(JSON.stringify(e.opened.map((o) => o.envVars))).not.toContain(TOKEN);
    expect(JSON.stringify(e.opened.map((o) => o.entry.input))).not.toContain(
      TOKEN,
    );
    expect(JSON.stringify(e.opened.map((o) => o.entry.secrets))).not.toContain(
      TOKEN,
    );
    expect(e.sshScripts.map((s) => s.script).join("\n")).not.toContain(TOKEN);
    // A machine the program made in this call has a host key the engine has never seen.
    expect(e.logs.join("\n")).toContain(
      "the program made this machine in this call",
    );

    // Up again: acquire answers the same machine, nothing new is made, no new key is recorded.
    const again = engine(w);
    await hostUp(w.spec, again.deps);
    expect(w.inventory()).toHaveLength(1);
    expect(again.logs.join("\n")).not.toContain(
      "the program made this machine in this call",
    );
    expect(w.ops().filter((o) => o === "acquire")).toHaveLength(2);

    // Down: the host's stack goes first, the machine after, each by the identity the program listed.
    const before = w.ops().length;
    const down = engine(w);
    const steps = await hostDown(w.spec, down.deps);
    expect(down.ops).toContain("destroy");
    const sent = w.requests().slice(before);
    const releases = sent.filter((r) => r.request.operation === "release");
    expect(releases).toHaveLength(1);
    expect(releases[0]!.request.identity).toEqual({
      hostId: w.spec.id,
      name: w.spec.namePrefix,
      cloudId: "fake-1",
    });
    // Asked for the inventory again afterwards: the last word is `list`.
    expect(sent.at(-1)!.request.operation).toBe("list");
    expect(w.inventory()).toEqual([]);
    expect(steps.map((s) => s[2])).toContain(`exec:${w.spec.id}::fake-1`);

    // A second down finds nothing to release.
    const after = w.ops().length;
    await hostDown(w.spec, engine(w).deps);
    expect(w.ops().slice(after)).not.toContain("release");
  });

  it("a run that dies after `acquire` made the machine has already recorded the rekey intent", async () => {
    const w = world();
    const id = w.spec.id;
    const blob = (n: number) => Buffer.alloc(32, n).toString("base64");
    const KEY_A = `${id} ssh-ed25519 ${blob(1)}`;
    const failing = engine(w, { previewFails: true });
    failing.esc[HOST_KEY_SECRET] = KEY_A;
    await expect(hostUp(w.spec, failing.deps)).rejects.toThrow(
      "the preview was refused",
    );
    // The machine exists now; the intent is stored although nothing was applied.
    expect(w.inventory()).toHaveLength(1);
    expect(failing.esc[HOST_KEY_SECRET]).toBe(`${KEY_A} rekey-pending`);
    // The next run's `acquire` says `created: false`: the stored intent is what lets the new key in, and the
    // run goes through (the host-key states themselves are held by host-engine.test.ts).
    const next = engine(w);
    next.esc[HOST_KEY_SECRET] = failing.esc[HOST_KEY_SECRET]!;
    await expect(hostUp(w.spec, next.deps)).resolves.toBeDefined();
    expect(w.inventory()).toHaveLength(1);
  });

  it("`host down --dry-run` lists the machine that would go, and releases nothing", async () => {
    const w = world();
    await hostUp(w.spec, engine(w).deps);
    const steps = await hostDown(w.spec, engine(w).deps, { dryRun: true });
    expect(steps.map((s) => s[0] + " " + s[2])).toContain(
      `delete exec:${w.spec.id}::fake-1`,
    );
    expect(w.ops()).not.toContain("release");
    expect(w.inventory()).toHaveLength(1);
  });

  it("down does not report a host gone while the program still lists its machine", async () => {
    const w = world({ fault: { release: "noop" } });
    await hostUp(w.spec, engine(w).deps);
    await expect(hostDown(w.spec, engine(w).deps)).rejects.toThrow(
      ActionNeededError,
    );
    await expect(hostDown(w.spec, engine(w).deps)).rejects.toThrow(
      /still lists 1 machine\(s\) of this host after the release: fake-1/,
    );
  });

  it("a program that cannot say it is ready stops `host up` before anything is made", async () => {
    const w = world({ fault: { doctor: "exit" } });
    const e = engine(w);
    await expect(hostUp(w.spec, e.deps)).rejects.toThrow(/doctor/);
    expect(w.ops()).toEqual(["doctor"]);
    expect(e.opened).toEqual([]);
    expect(w.inventory()).toEqual([]);
  });

  it("with no machine held, a verb that is not `host up` gets no address and makes none", async () => {
    const w = world();
    const e = engine(w);
    // `host converge` reads: `resolve` says there is none, and the converge has nothing to reach.
    await expect(hostConverge(w.spec, e.deps)).rejects.toThrow();
    expect(w.ops()).toEqual(["resolve"]);
    expect(w.inventory()).toEqual([]);
    expect(e.logs.join("\n")).toContain("holds no machine for this host");
  });

  it("the program's own address wins over the state's: a moved machine is reached where it is now", async () => {
    const w = world();
    await hostUp(w.spec, engine(w).deps);
    const state = JSON.parse(fs.readFileSync(w.state, "utf8"));
    state.machines[0].address = "198.51.100.99";
    fs.writeFileSync(w.state, JSON.stringify(state));
    const e = engine(w);
    await hostConverge(w.spec, e.deps);
    const converge = e.sshScripts.find((s) => s.script.length > 0)!;
    expect(converge.target.host).toBe("198.51.100.99");
    expect(
      targetFromOutputs(w.spec, { serverIp: "198.51.100.99" }).serverIp,
    ).toBe("198.51.100.99");
  });
});

describe("the host program of a handed-over machine", () => {
  beforeAll(() => installMocks());

  it("declares no resource for the machine, and its address is the program's", async () => {
    const w = world();
    const held = await runProgram(
      buildHostProgram({
        spec: w.spec,
        secrets: SECRETS,
        machine: { address: "198.51.100.7" },
      }),
    );
    expect(await resolve(held.outputs.serverIp)).toBe("198.51.100.7");
    expect(held.run.resources.map((r) => r.type)).toEqual([]);
    const none = await runProgram(
      buildHostProgram({ spec: w.spec, secrets: SECRETS }),
    );
    expect(await resolve(none.outputs.serverIp)).toBe(NO_MACHINE_ADDRESS);
  });
});

describe("the spec", () => {
  const issues = (over: Record<string, unknown>) =>
    (
      HostSpecSchema.safeParse({
        ...JSON.parse(JSON.stringify(world().spec)),
        ...over,
      }).error?.issues ?? []
    )
      .map((i) => i.message)
      .join("\n");
  const exec = {
    command: ["node", "x.mjs"],
    settings: {},
  };

  it("`exec` needs its block, the block belongs to `exec`, and the transport is ssh", () => {
    expect(
      issues({ machine: { provider: "exec", firewall: { ssh: true } } }),
    ).toContain("needs an `exec` block");
    expect(
      issues({
        machine: { provider: "existing", exec, firewall: { ssh: true } },
      }),
    ).toContain("belongs to `machine.provider: exec`");
    expect(
      issues({
        machine: { provider: "exec", exec },
        transport: { provider: "local" },
      }),
    ).toMatch(/transport/);
  });

  it("the address comes from the program, so `transport.ssh.address` is refused; the login is the spec's", () => {
    expect(
      issues({
        machine: { provider: "exec", exec },
        transport: {
          provider: "ssh",
          ssh: { address: "203.0.113.10", user: "ubuntu" },
        },
      }),
    ).toContain("drop `transport.ssh.address`");
    expect(
      issues({
        machine: { provider: "exec", exec, firewall: { ssh: true } },
        transport: { provider: "ssh", ssh: { user: "ubuntu" } },
        ingress: { provider: "none" },
        access: { provider: "none" },
      }),
    ).toBe("");
  });

  it("`custom` as a machine is gone, and the message says where it went; the command is a list, never a shell line", () => {
    expect(
      issues({ machine: { provider: "custom", firewall: { ssh: true } } }),
    ).toContain("`custom` is now `exec`");
    expect(
      issues({
        machine: { provider: "exec", exec: { command: "node x.mjs" } },
      }),
    ).not.toBe("");
    expect(
      issues({ machine: { provider: "exec", exec: { command: [] } } }),
    ).not.toBe("");
    expect(
      issues({
        machine: {
          provider: "exec",
          exec: { ...exec, timeoutSeconds: 5000 },
        },
      }),
    ).not.toBe("");
  });

  it("is the `ssh` profile; the seam hands the machine over and creates no server of its own", () => {
    const w = world();
    expect(profilesOf(w.spec).map((p) => p.id)).toEqual(["ssh"]);
    const p = machineProvider(w.spec);
    expect(p.id).toBe("exec");
    expect(p.handedOver).toBe(true);
    expect(p.createsServer).toBe(true);
    expect(p.ownsFirewall).toBe(false);
    expect(p.sshUser(w.spec)).toBe("ubuntu");
    for (const other of ["existing", "hetzner", "aws"] as const)
      expect(
        machineProvider({
          ...w.spec,
          machine: { ...w.spec.machine, provider: other },
        } as HostSpec).handedOver,
      ).toBe(false);
  });

  it("its secrets are the block's own: no cloud token is asked for", () => {
    const w = world();
    const names = requiredSecrets(w.spec).map((s) => s.name);
    expect(names).toContain("fakeToken");
    expect(names).not.toContain("hetznerToken");
  });

  it("a budget on it is refused: the program chooses the machine, so its cost cannot be told", () => {
    const w = world();
    const budgeted = HostSpecSchema.parse({
      ...w.spec,
      budget: { monthlyUsd: 10 },
    });
    expect(() => assertWithinBudget(budgeted, "host up")).toThrow(
      /the program behind `machine\.exec` chooses the machine itself/,
    );
  });
});

describe("the shipped example", () => {
  const examples = path.join(REPO_ROOT, "examples");
  const program = path.join(examples, "providers", "machine-program.mjs");
  const spec = () =>
    HostSpecSchema.parse(
      yaml.parse(
        fs.readFileSync(
          path.join(examples, ".hq", "hosts", "exec.yml"),
          "utf8",
        ),
      ),
    );

  it("exec.yml is a spec the engine accepts, on the `ssh` profile", () => {
    const s = spec();
    expect(s.machine.provider).toBe("exec");
    expect(profilesOf(s).map((p) => p.id)).toEqual(["ssh"]);
    expect(s.machine.exec?.command[0]).toBe("node");
  });

  it("machine-program.mjs hands over a pool's server, idempotently, and releases only the full identity", async () => {
    const dir = fs.mkdtempSync(path.join(tmp, "example-"));
    const s = HostSpecSchema.parse({
      ...JSON.parse(JSON.stringify(spec())),
      machine: {
        ...spec().machine,
        exec: {
          ...spec().machine.exec,
          command: ["node", program],
          settings: {
            pool: ["203.0.113.21", "203.0.113.22"],
            lease: path.join(dir, "leases.json"),
          },
        },
      },
    });
    const ctx: ExecContext = {
      spec: s,
      secrets: SECRETS,
      cwd: examples,
      log: () => {},
    };
    const a = await execAcquire(ctx);
    expect(a.created).toBe(true);
    expect(["203.0.113.21", "203.0.113.22"]).toContain(a.address);
    const b = await execAcquire(ctx);
    expect(b.created).toBe(false);
    expect(b.address).toBe(a.address);
    expect((await execResolve(ctx))?.identity).toEqual(a.identity);
    await expect(
      execRelease(ctx, { ...a.identity, cloudId: "not-it" }),
    ).rejects.toThrow(ExecProviderError);
    expect(await execList(ctx)).toEqual([a.identity]);
    await execRelease(ctx, a.identity);
    expect(await execList(ctx)).toEqual([]);
    expect(await execResolve(ctx)).toBeUndefined();
  });
});
