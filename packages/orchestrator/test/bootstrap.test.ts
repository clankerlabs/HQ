import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  BootstrapError,
  readRecord,
  recordPath,
  runBootstrap,
  type BootstrapDeps,
} from "../src/setup/bootstrap.ts";
import type { SetupPlanReport } from "../src/setup/plan.ts";
import { run, type Io } from "../src/cli.ts";

const HOST = "acme-host";

function home(): string {
  return tempDir("bootstrap-");
}

const row = (name: string, state: "stored" | "missing") => ({
  name,
  required: true,
  state,
  method: "console" as const,
  what: `the ${name} credential`,
  how: "create it in the vendor's console",
});

/** A world the test moves by hand: what the store holds, what the plan is, whether the host exists. */
function world(root: string) {
  const w = {
    held: new Set<string>(),
    plan: "the plan",
    up: false as boolean | undefined,
    problems: [] as string[],
  };
  const grants = async (): Promise<SetupPlanReport> => {
    const rows = ["cloudToken", "dnsToken"].map((n) =>
      row(n, w.held.has(n) ? "stored" : "missing"),
    );
    return {
      host: HOST,
      rows,
      ok: rows.every((r) => r.state === "stored"),
    };
  };
  const deps = (over: Partial<BootstrapDeps> = {}): BootstrapDeps => ({
    root,
    host: HOST,
    validate: async () => w.problems,
    grants,
    preview: async () => w.plan,
    isUp: async () => w.up,
    ...over,
  });
  return { w, deps };
}

function writeFiles(root: string): void {
  fs.mkdirSync(path.join(root, "hosts"), { recursive: true });
  fs.writeFileSync(path.join(root, "hosts", `${HOST}.yml`), "id: x\n");
  fs.writeFileSync(path.join(root, "factory.yml"), "version: 1\n");
}

describe("orchestrator bootstrap", () => {
  it("walks from nothing to a host, stopping wherever a person must act", async () => {
    const root = home();
    const { w, deps } = world(root);

    // 1. Nothing is there: the first run says what, and remembers it.
    let r = await runBootstrap(deps());
    assert.deepEqual(
      [r.state, r.ok, r.problems],
      [
        "planned",
        false,
        [`hosts/${HOST}.yml is missing`, "factory.yml is missing"],
      ],
    );
    assert.equal(readRecord(recordPath(root, HOST), HOST)?.state, "planned");

    // 2. The flags that write them: `init` runs for each missing file, never over a present one.
    const wrote: string[] = [];
    r = await runBootstrap(
      deps({
        initHost: () => {
          wrote.push("host");
          fs.mkdirSync(path.join(root, "hosts"), { recursive: true });
          fs.writeFileSync(path.join(root, "hosts", `${HOST}.yml`), "id: x\n");
          return { ok: true, written: [`hosts/${HOST}.yml`], errors: [] };
        },
        initFleet: () => {
          wrote.push("fleet");
          fs.writeFileSync(path.join(root, "factory.yml"), "version: 1\n");
          return { ok: true, written: ["factory.yml"], errors: [] };
        },
      }),
    );
    assert.deepEqual(wrote, ["host", "fleet"]);
    assert.deepEqual(r.written, [`hosts/${HOST}.yml`, "factory.yml"]);
    // Files good, credentials missing: stopped at the grants, names and who acts, no value.
    assert.deepEqual([r.previous, r.state], ["planned", "awaiting_grants"]);
    assert.deepEqual(
      r.grants.map((g) => [g.name, g.method]),
      [
        ["cloudToken", "console"],
        ["dnsToken", "console"],
      ],
    );

    // 3. Grants given: the run goes on to the preview in the same breath, and stops at its digest.
    w.held.add("cloudToken").add("dnsToken");
    r = await runBootstrap(deps());
    assert.deepEqual([r.previous, r.state], ["awaiting_grants", "previewed"]);
    const digest = r.digest!;
    assert.match(digest, /^[0-9a-f]{16}$/);
    assert.equal(r.ok, false);

    // 4. An approval of anything else is refused, and changes nothing.
    r = await runBootstrap(deps({ approve: "0000000000000000" }));
    assert.equal(r.state, "previewed");
    assert.ok(r.effects.includes("refuse-approval"));

    // 5. The right digest approves; the host is the owner's to create.
    r = await runBootstrap(deps({ approve: digest }));
    assert.equal(r.state, "approved");
    assert.ok(r.effects.includes("print-dispatch"));
    assert.match(r.next.join("\n"), /host up --host acme-host/);

    // 6. Waiting changes nothing: the record is not even rewritten.
    const file = recordPath(root, HOST);
    const before = fs.statSync(file).mtimeMs;
    await new Promise((res) => setTimeout(res, 15));
    r = await runBootstrap(deps());
    assert.equal(r.state, "approved");
    assert.equal(fs.statSync(file).mtimeMs, before);

    // 7. A plan that changed since is not what was approved.
    w.plan = "a different plan";
    r = await runBootstrap(deps());
    assert.equal(r.state, "previewed");
    assert.ok(r.effects.includes("withdraw-approval"));
    assert.notEqual(r.digest, digest);
    r = await runBootstrap(deps({ approve: r.digest }));
    assert.equal(r.state, "approved");

    // 8. The owner's run made the host: this one sees it, and the end stays the end.
    w.up = true;
    r = await runBootstrap(deps());
    assert.deepEqual([r.state, r.ok], ["up", true]);
    const mtime = fs.statSync(file).mtimeMs;
    r = await runBootstrap(deps({ approve: "ignored" }));
    assert.deepEqual([r.state, r.ok], ["up", true]);
    assert.equal(fs.statSync(file).mtimeMs, mtime);
  });

  it("takes a credential back: a held approval is withdrawn when the store no longer holds one", async () => {
    const root = home();
    writeFiles(root);
    const { w, deps } = world(root);
    w.held.add("cloudToken").add("dnsToken");
    let r = await runBootstrap(deps());
    r = await runBootstrap(deps({ approve: r.digest }));
    assert.equal(r.state, "approved");
    w.held.delete("dnsToken");
    r = await runBootstrap(deps());
    assert.equal(r.state, "awaiting_grants");
    assert.equal(r.digest, undefined);
    assert.deepEqual(readRecord(recordPath(root, HOST), HOST), {
      version: 1,
      host: HOST,
      state: "awaiting_grants",
    });
  });

  it("a host file that does not parse stops it at planned with the problem", async () => {
    const root = home();
    writeFiles(root);
    const { w, deps } = world(root);
    w.problems = ["host spec hosts/acme-host.yml is invalid: zone is required"];
    const r = await runBootstrap(deps());
    assert.equal(r.state, "planned");
    assert.deepEqual(r.problems, w.problems);
    assert.deepEqual(r.grants, []);
  });

  it("holds nothing but a state and a digest, in a folder that ignores itself, and no value reaches its output", async () => {
    const root = home();
    writeFiles(root);
    const { w, deps } = world(root);
    w.held.add("cloudToken").add("dnsToken");
    const r = await runBootstrap(deps());
    const file = recordPath(root, HOST);
    assert.deepEqual(
      Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).sort(),
      ["digest", "host", "state", "version"],
    );
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(
      fs.readFileSync(path.join(root, ".orchestrator", ".gitignore"), "utf8"),
      "*\n",
    );
    assert.doesNotMatch(JSON.stringify(r), /token\s*[:=]\s*\S{12,}/i);
  });

  it("refuses a record another run moved, a record it cannot read, and a host that is a path", async () => {
    const root = home();
    writeFiles(root);
    const { w, deps } = world(root);
    w.held.add("cloudToken");
    const file = recordPath(root, HOST);
    // The first run's own write.
    await runBootstrap(deps());
    assert.equal(readRecord(file, HOST)?.state, "awaiting_grants");
    // Another run moves the record while this one works.
    w.held.add("dnsToken");
    await assert.rejects(
      runBootstrap(
        deps({
          validate: async () => {
            fs.writeFileSync(
              file,
              JSON.stringify({ version: 1, host: HOST, state: "ready" }),
            );
            return [];
          },
        }),
      ),
      { message: /changed while this run was working/ },
    );
    fs.writeFileSync(file, "not json");
    await assert.rejects(runBootstrap(deps()), BootstrapError);
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, host: "someone-else", state: "ready" }),
    );
    await assert.rejects(runBootstrap(deps()), {
      message: /not this host's record/,
    });
    await assert.rejects(runBootstrap(deps({ host: "../escape" })), {
      message: /not `\.\.\/escape`|takes a host id/,
    });
  });
});

describe("the bootstrap verb", () => {
  const io = (): Io & { lines: string[] } => {
    const lines: string[] = [];
    return {
      lines,
      out: (s) => lines.push(s),
      err: (s) => lines.push(s),
      env: {} as NodeJS.ProcessEnv,
    };
  };

  it("needs a host, and the usage text names it", async () => {
    // An HQ of its own with nothing in it: this repository's fleet names a host.
    const a = { ...io(), env: { FACTORY_ROOT: home() } as NodeJS.ProcessEnv };
    assert.equal(await run(["bootstrap"], a), 2);
    assert.match(
      a.lines.join("\n"),
      /say what kind of server: --profile <name>/,
    );
    const b = io();
    await run(["help"], b);
    assert.match(b.lines.join("\n"), /^ {2}bootstrap --host <id>/m);
  });
});
