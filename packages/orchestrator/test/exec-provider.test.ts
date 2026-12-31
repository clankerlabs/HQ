import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { resolve, runProgram } from "./helpers/pulumi-monitor.ts";
import { ActionNeededError } from "../src/shared/action-needed.ts";
import { rememberSpecDir } from "../src/providers/custom.ts";
import { hostConverge } from "../src/host/converge-run.ts";
import { hostDown } from "../src/host/down.ts";
import { hostUp } from "../src/host/up.ts";
import { targetFromOutputs } from "../src/host/stack.ts";
import { HOST_KEY_SECRET } from "../src/host/hostkey.ts";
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
} from "../src/providers/machine/exec.ts";
import { machineProvider } from "../src/providers/machine/index.ts";
import { buildHostProgram } from "../src/host/program.ts";
import { assertWithinBudget } from "../src/host/cost.ts";
import { profilesOf } from "../src/host/profiles.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { requiredSecrets } from "../src/schema/preflight.ts";
import { handedOverEngine } from "./helpers/handed-over-engine.ts";
import { installMocks } from "./helpers/host-pulumi-mock.ts";
import { freshSpec, REPO_ROOT, TEST_SECRETS } from "./helpers/specs.ts";

/**
 * `machine.provider: exec`: a machine a program of the owner's hands over, over versioned JSON on stdio. The
 * program here is a real script (`helpers/exec-machine-program.ts`) that keeps its inventory in a file, so the
 * protocol is spoken for real; the engine's other seams (the stack, ssh, the store) are the fakes of
 * `host-engine.test.ts`.
 */
const HELPERS = path.join(import.meta.dirname, "helpers");
const TOKEN = "fake-provider-token-LEAK-CANARY";
const SECRETS: Record<string, string> = { ...TEST_SECRETS, fakeToken: TOKEN };

let tmp: string;
before(() => {
  tmp = tempDir("exec-provider-");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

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
        command: o.command ?? ["node", "exec-machine-program.ts"],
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
    assert.deepEqual(await execDoctor(ctx), { message: "fake provider ready" });
    assert.equal(await execResolve(ctx), undefined);
    assert.deepEqual(await execList(ctx), []);

    const made = await execAcquire(ctx);
    assert.equal(made.created, true);
    assert.equal(made.address, "198.51.100.7");
    assert.deepEqual(made.identity, {
      hostId: w.spec.id,
      name: execMachineName(w.spec),
      cloudId: "fake-1",
    });
    assert.equal(execMachineName(w.spec), w.spec.namePrefix);

    const found = await execResolve(ctx);
    assert.deepEqual(found?.identity, made.identity);
    assert.equal(found?.created, false);
    assert.deepEqual(await execList(ctx), [made.identity]);

    await execRelease(ctx, made.identity);
    assert.deepEqual(w.inventory(), []);
    assert.deepEqual(await execList(ctx), []);

    // Every request carried the version, the operation, the host and its own config.
    const sent = w.requests().map((r) => r.request);
    assert.deepEqual(
      sent.map((r) => r.operation),
      [
        "doctor",
        "resolve",
        "list",
        "acquire",
        "resolve",
        "list",
        "release",
        "list",
      ],
    );
    for (const r of sent) {
      assert.equal(r.protocolVersion, EXEC_PROTOCOL_VERSION);
      assert.deepEqual(r.host, {
        id: w.spec.id,
        namePrefix: w.spec.namePrefix,
      });
      assert.equal(r.config.state, w.state);
    }
    const acquire = sent.find((r) => r.operation === "acquire")!;
    assert.deepEqual(acquire.desired, {
      hostId: w.spec.id,
      name: w.spec.namePrefix,
      ssh: { user: "ubuntu", publicKey: TEST_SECRETS.hostSshPublicKey },
    });
    const release = sent.find((r) => r.operation === "release")!;
    assert.deepEqual(release.identity, made.identity);
  });

  it("acquire is idempotent on the host id: asked twice, one machine and `created` only the first time", async () => {
    const w = world();
    const ctx = ctxOf(w);
    const first = await execAcquire(ctx);
    const second = await execAcquire(ctx);
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.deepEqual(second.identity, first.identity);
    assert.equal(w.inventory().length, 1);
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
    assert.deepEqual(await execList(ctx), []);
    await execAcquire(ctx);
    assert.deepEqual(
      (await execList(ctx)).map((i) => i.hostId),
      [w.spec.id],
    );
    assert.equal(w.inventory().length, 2);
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
    await assert.rejects(
      execRelease(ctx, { ...identity, cloudId: "fake-99" }),
      { message: /refusing: no machine is held under/ },
    );
    assert.equal(w.inventory().length, 1);
    // The right one still goes.
    await execRelease(ctx, identity);
    assert.equal(w.inventory().length, 0);
  });

  it("the engine refuses another host's machine, a wrong name and an incomplete identity before the program runs", async () => {
    const { w, ctx, identity } = await held();
    const before = w.ops().length;
    await assert.rejects(
      execRelease(ctx, { ...identity, hostId: "other-host" }),
      { message: /for host `other-host`, not for `acme-hel1`/ },
    );
    await assert.rejects(
      execRelease(ctx, { ...identity, name: "someone-elses" }),
      { message: /is named `someone-elses`/ },
    );
    await assert.rejects(
      execRelease(ctx, {
        hostId: identity.hostId,
        name: identity.name,
      } as never),
      { message: /full identity/ },
    );
    await assert.rejects(
      execRelease(ctx, { ...identity, extra: "x" } as never),
      { message: /full identity/ },
    );
    assert.equal(w.ops().length, before);
    assert.equal(w.inventory().length, 1);
  });

  it("a program that says it released something else is caught", async () => {
    const w = world({ fault: { release: "echo" } });
    const ctx = ctxOf(w);
    const made = await execAcquire(ctx);
    await assert.rejects(execRelease(ctx, made.identity), {
      message: /does not say `released: true` for exactly `fake-1`/,
    });
  });
});

describe("what a program may get wrong, named", () => {
  const ask = (
    fault: Record<string, string>,
    f: (c: ExecContext) => Promise<unknown>,
  ) => f(ctxOf(world({ fault })));

  it("an answer that is not JSON; a wrong version; an exit code; a machine of another host", async () => {
    await assert.rejects(ask({ resolve: "badjson" }, execResolve), {
      message: /did not answer with one JSON object/,
    });
    await assert.rejects(ask({ doctor: "version" }, execDoctor), {
      message: /protocol version 2, and this engine speaks 1/,
    });
    await assert.rejects(ask({ doctor: "exit" }, execDoctor), {
      message: /machine\.exec doctor: .* exited 3/,
    });
    await assert.rejects(ask({ acquire: "otherhost" }, execAcquire), {
      message: /for host `someone-else`, not for `acme-hel1`/,
    });
  });

  it("`list` must be an array: a missing or null one proves nothing", async () => {
    await assert.rejects(ask({ list: "nonarray" }, execList), {
      message: /`machines` must be an array/,
    });
    await assert.rejects(ask({ list: "missing" }, execList), {
      message: /`machines` must be an array/,
    });
  });

  it("a program that hangs is stopped at its deadline; one that floods; one that is not there", async () => {
    const hang = world({ fault: { doctor: "hang" }, timeoutSeconds: 1 });
    await assert.rejects(execDoctor(ctxOf(hang)), {
      message: /did not answer in 1 s \(`machine\.exec\.timeoutSeconds`\)/,
    });
    await assert.rejects(ask({ doctor: "flood" }, execDoctor), {
      message: new RegExp(`more than ${EXEC_MAX_OUTPUT_BYTES} bytes`),
    });
    const gone = world({ command: ["no-such-program-clanker"] });
    await assert.rejects(execDoctor(ctxOf(gone)), {
      message: /no-such-program-clanker could not be started/,
    });
    assertParts(
      await spawnProgram({
        command: "node",
        args: ["-e", "process.exit(0)"],
        cwd: HELPERS,
        env: { PATH: process.env.PATH! },
        stdin: "",
        timeoutMs: 5000,
      }),
      { end: "exited", code: 0, stdout: "" },
    );
    assert.equal(ExecProviderError.name, "ExecProviderError");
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
    assert.equal(hung.end, "timed-out");
    // A program that exits while a descendant still holds the pipe is stopped at the deadline as well.
    const orphan = await spawnProgram({
      command: "sh",
      args: ["-c", "sleep 30 & echo started"],
      cwd: HELPERS,
      env: { PATH: process.env.PATH! },
      stdin: "",
      timeoutMs: 700,
    });
    assert.equal(orphan.end, "timed-out");
    assert.ok(Date.now() - started < 10_000);
  });

  it("an error answer is the program's own words, with the secret values starred out", async () => {
    const lines: string[] = [];
    const w = world({ fault: { doctor: "exit" } });
    await assert.rejects(execDoctor(ctxOf(w, { lines })), {
      message: /exited 3/,
    });
    const said = lines.join("\n");
    assert.ok(said.includes("cannot reach the account"), said);
    assert.ok(!said.includes(TOKEN), said);
  });

  it('a program that answers {"error"} is a failure with that message', async () => {
    const run = async (): Promise<ExecProcessResult> => ({
      end: "exited",
      code: 0,
      stdout: JSON.stringify({ error: `no quota for ${TOKEN}` }),
      stderr: "",
    });
    await assert.rejects(execDoctor(ctxOf(world(), { run })), {
      message: /machine\.exec doctor: no quota for \*+/,
    });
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
    assert.equal(env.FAKE_TOKEN, TOKEN);
    assert.equal(env.HOME, "/home/x");
    assert.equal(env.HTTPS_PROXY, "http://proxy.invalid:3128");
    assert.ok(!JSON.stringify(env).includes("must-not-leak"));
    assert.ok(!Object.keys(env).includes("AWS_SECRET_ACCESS_KEY"));
    assert.equal(fs.realpathSync(cwd), fs.realpathSync(HELPERS));
  });

  it("an argument list: a path with a slash is the spec's folder's, a bare name is looked up", () => {
    const rel = world({ command: ["./bin/hand-over", "--json"] });
    assert.deepEqual(execCommandLine(rel.spec, "/repo/hosts"), {
      command: "/repo/hosts/bin/hand-over",
      args: ["--json"],
    });
    const abs = world({ command: ["/opt/hand-over"] });
    assert.equal(
      execCommandLine(abs.spec, "/repo/hosts").command,
      "/opt/hand-over",
    );
    const bare = world({ command: ["hand-over", "x y"] });
    assert.deepEqual(execCommandLine(bare.spec, "/repo/hosts"), {
      command: "hand-over",
      args: ["x y"],
    });
  });
});

const engine = (w: World, o: { previewFails?: boolean } = {}) =>
  handedOverEngine(
    { machines: () => w.inventory().length, secrets: SECRETS },
    o,
  );

describe("`host up` and `host down` with a program behind the machine", () => {
  it("up: doctor, then acquire, then the converge to the address the program gave; down: the stack, then every release by full identity, then the inventory is empty", async () => {
    const w = world();
    const e = engine(w);
    const out = await hostUp(w.spec, e.deps);
    assert.equal(out.serverIp, "198.51.100.7");
    assert.deepEqual(w.ops().slice(0, 2), ["doctor", "acquire"]);
    assert.equal(w.inventory().length, 1);

    // The program's address is the host program's input, and the converge's target; a stale address in the state is not used.
    assertParts(e.opened[0]!.entry.input, {
      machine: { address: "198.51.100.7" },
    });
    const converge = e.sshScripts.find((s) => s.script.length > 0)!;
    assert.equal(converge.target.host, "198.51.100.7");
    assert.equal(converge.target.user, "ubuntu");
    assert.ok(
      converge.script.includes("existing server bootstrap"),
      converge.script,
    );
    // The program's token is the program's: never in the stack's input, env or the converge's script.
    assert.ok(!JSON.stringify(e.opened.map((o) => o.envVars)).includes(TOKEN));
    assert.ok(
      !JSON.stringify(e.opened.map((o) => o.entry.input)).includes(TOKEN),
    );
    assert.ok(
      !JSON.stringify(e.opened.map((o) => o.entry.secrets)).includes(TOKEN),
    );
    assert.ok(
      !e.sshScripts
        .map((s) => s.script)
        .join("\n")
        .includes(TOKEN),
    );
    // A machine the program made in this call has a host key the engine has never seen.
    assert.ok(e.logs.join("\n").includes("this machine was made in this call"));

    // Up again: acquire answers the same machine, nothing new is made, no new key is recorded.
    const again = engine(w);
    await hostUp(w.spec, again.deps);
    assert.equal(w.inventory().length, 1);
    assert.ok(
      !again.logs.join("\n").includes("this machine was made in this call"),
    );
    assert.equal(w.ops().filter((o) => o === "acquire").length, 2);

    // Down: the host's stack goes first, the machine after, each by the identity the program listed.
    const before = w.ops().length;
    const down = engine(w);
    const steps = await hostDown(w.spec, down.deps);
    assert.ok(down.ops.includes("destroy"));
    const sent = w.requests().slice(before);
    const releases = sent.filter((r) => r.request.operation === "release");
    assert.equal(releases.length, 1);
    assert.deepEqual(releases[0]!.request.identity, {
      hostId: w.spec.id,
      name: w.spec.namePrefix,
      cloudId: "fake-1",
    });
    // Asked for the inventory again afterwards: the last word is `list`.
    assert.equal(sent.at(-1)!.request.operation, "list");
    assert.deepEqual(w.inventory(), []);
    assert.ok(steps.map((s) => s[2]).includes(`exec:${w.spec.id}::fake-1`));

    // A second down finds nothing to release.
    const after = w.ops().length;
    await hostDown(w.spec, engine(w).deps);
    assert.ok(!w.ops().slice(after).includes("release"));
  });

  it("a run that dies after `acquire` made the machine has already recorded the rekey intent", async () => {
    const w = world();
    const id = w.spec.id;
    const blob = (n: number) => Buffer.alloc(32, n).toString("base64");
    const KEY_A = `${id} ssh-ed25519 ${blob(1)}`;
    const failing = engine(w, { previewFails: true });
    failing.esc[HOST_KEY_SECRET] = KEY_A;
    await assert.rejects(hostUp(w.spec, failing.deps), {
      message: /the preview was refused/,
    });
    // The machine exists now; the intent is stored although nothing was applied.
    assert.equal(w.inventory().length, 1);
    assert.equal(failing.esc[HOST_KEY_SECRET], `${KEY_A} rekey-pending`);
    // The next run's `acquire` says `created: false`: the stored intent is what lets the new key in, and the
    // run goes through (the host-key states themselves are held by host-engine.test.ts).
    const next = engine(w);
    next.esc[HOST_KEY_SECRET] = failing.esc[HOST_KEY_SECRET]!;
    assert.notEqual(await hostUp(w.spec, next.deps), undefined);
    assert.equal(w.inventory().length, 1);
  });

  it("`host down --dry-run` lists the machine that would go, and releases nothing", async () => {
    const w = world();
    await hostUp(w.spec, engine(w).deps);
    const steps = await hostDown(w.spec, engine(w).deps, { dryRun: true });
    assert.ok(
      steps
        .map((s) => s[0] + " " + s[2])
        .includes(`delete exec:${w.spec.id}::fake-1`),
    );
    assert.ok(!w.ops().includes("release"));
    assert.equal(w.inventory().length, 1);
  });

  it("down does not report a host gone while the program still lists its machine", async () => {
    const w = world({ fault: { release: "noop" } });
    await hostUp(w.spec, engine(w).deps);
    await assert.rejects(hostDown(w.spec, engine(w).deps), ActionNeededError);
    await assert.rejects(hostDown(w.spec, engine(w).deps), {
      message:
        /still lists 1 machine\(s\) of this host after the release: fake-1/,
    });
  });

  it("a program that cannot say it is ready stops `host up` before anything is made", async () => {
    const w = world({ fault: { doctor: "exit" } });
    const e = engine(w);
    await assert.rejects(hostUp(w.spec, e.deps), { message: /doctor/ });
    assert.deepEqual(w.ops(), ["doctor"]);
    assert.deepEqual(e.opened, []);
    assert.deepEqual(w.inventory(), []);
  });

  it("with no machine held, a verb that is not `host up` gets no address and makes none", async () => {
    const w = world();
    const e = engine(w);
    // `host converge` reads: `resolve` says there is none, and the converge has nothing to reach.
    await assert.rejects(hostConverge(w.spec, e.deps));
    assert.deepEqual(w.ops(), ["resolve"]);
    assert.deepEqual(w.inventory(), []);
    assert.ok(e.logs.join("\n").includes("holds no machine for this host"));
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
    assert.equal(converge.target.host, "198.51.100.99");
    assert.equal(
      targetFromOutputs(w.spec, { serverIp: "198.51.100.99" }).serverIp,
      "198.51.100.99",
    );
  });
});

describe("the host program of a handed-over machine", () => {
  before(() => installMocks());

  it("declares no resource for the machine, and its address is the program's", async () => {
    const w = world();
    const held = await runProgram(
      buildHostProgram({
        spec: w.spec,
        secrets: SECRETS,
        machine: { address: "198.51.100.7" },
      }),
    );
    assert.equal(await resolve(held.outputs.serverIp), "198.51.100.7");
    assert.deepEqual(
      held.run.resources.map((r) => r.type),
      [],
    );
    const none = await runProgram(
      buildHostProgram({ spec: w.spec, secrets: SECRETS }),
    );
    assert.equal(await resolve(none.outputs.serverIp), NO_MACHINE_ADDRESS);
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
    assert.ok(
      issues({
        machine: { provider: "exec", firewall: { ssh: true } },
      }).includes("needs an `exec` block"),
    );
    assert.ok(
      issues({
        machine: { provider: "existing", exec, firewall: { ssh: true } },
      }).includes("belongs to `machine.provider: exec`"),
    );
    assert.match(
      issues({
        machine: { provider: "exec", exec },
        transport: { provider: "local" },
      }),
      /transport/,
    );
  });

  it("the address comes from the program, so `transport.ssh.address` is refused; the login is the spec's", () => {
    assert.ok(
      issues({
        machine: { provider: "exec", exec },
        transport: {
          provider: "ssh",
          ssh: { address: "203.0.113.10", user: "ubuntu" },
        },
      }).includes("drop `transport.ssh.address`"),
    );
    assert.equal(
      issues({
        machine: { provider: "exec", exec, firewall: { ssh: true } },
        transport: { provider: "ssh", ssh: { user: "ubuntu" } },
        ingress: { provider: "none" },
        access: { provider: "none" },
      }),
      "",
    );
  });

  it("an unknown machine is refused; the command is a list, never a shell line", () => {
    assert.ok(
      issues({
        machine: { provider: "custom", firewall: { ssh: true } },
      }).includes("Invalid option"),
    );
    assert.notEqual(
      issues({
        machine: { provider: "exec", exec: { command: "node x.mjs" } },
      }),
      "",
    );
    assert.notEqual(
      issues({ machine: { provider: "exec", exec: { command: [] } } }),
      "",
    );
    assert.notEqual(
      issues({
        machine: {
          provider: "exec",
          exec: { ...exec, timeoutSeconds: 5000 },
        },
      }),
      "",
    );
  });

  it("is the `ssh` profile; the seam hands the machine over and creates no server of its own", () => {
    const w = world();
    assert.deepEqual(
      profilesOf(w.spec).map((p) => p.id),
      ["ssh"],
    );
    const p = machineProvider(w.spec);
    assert.equal(p.id, "exec");
    assert.notEqual(p.handOver, undefined);
    assert.equal(p.createsServer, true);
    assert.equal(p.ownsFirewall, false);
    assert.equal(p.sshUser(w.spec), "ubuntu");
    for (const other of ["existing", "hetzner", "aws"] as const)
      assert.equal(
        machineProvider({
          ...w.spec,
          machine: { ...w.spec.machine, provider: other },
        } as HostSpec).handOver,
        undefined,
      );
  });

  it("its secrets are the block's own: no cloud token is asked for", () => {
    const w = world();
    const names = requiredSecrets(w.spec).map((s) => s.name);
    assert.ok(names.includes("fakeToken"));
    assert.ok(!names.includes("hetznerToken"));
  });

  it("a budget on it is refused: the program chooses the machine, so its cost cannot be told", () => {
    const w = world();
    const budgeted = HostSpecSchema.parse({
      ...w.spec,
      budget: { monthlyUsd: 10 },
    });
    assert.throws(() => assertWithinBudget(budgeted, "host up"), {
      message: /the program behind `machine\.exec` chooses the machine itself/,
    });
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
    assert.equal(s.machine.provider, "exec");
    assert.deepEqual(
      profilesOf(s).map((p) => p.id),
      ["ssh"],
    );
    assert.equal(s.machine.exec?.command[0], "node");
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
    assert.equal(a.created, true);
    assert.ok(["203.0.113.21", "203.0.113.22"].includes(a.address));
    const b = await execAcquire(ctx);
    assert.equal(b.created, false);
    assert.equal(b.address, a.address);
    assert.deepEqual((await execResolve(ctx))?.identity, a.identity);
    await assert.rejects(
      execRelease(ctx, { ...a.identity, cloudId: "not-it" }),
      ExecProviderError,
    );
    assert.deepEqual(await execList(ctx), [a.identity]);
    await execRelease(ctx, a.identity);
    assert.deepEqual(await execList(ctx), []);
    assert.equal(await execResolve(ctx), undefined);
  });
});
