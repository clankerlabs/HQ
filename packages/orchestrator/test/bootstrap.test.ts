import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BootstrapError,
  readRecord,
  recordPath,
  runBootstrap,
  type BootstrapDeps,
} from "../src/setup/bootstrap.js";
import type { SetupPlanReport } from "../src/setup/plan.js";
import { run, type Io } from "../src/cli.js";

const HOST = "acme-host";

function home(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-"));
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
    expect([r.state, r.ok, r.problems]).toEqual([
      "planned",
      false,
      [`hosts/${HOST}.yml is missing`, "factory.yml is missing"],
    ]);
    expect(readRecord(recordPath(root, HOST), HOST)?.state).toBe("planned");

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
    expect(wrote).toEqual(["host", "fleet"]);
    expect(r.written).toEqual([`hosts/${HOST}.yml`, "factory.yml"]);
    // Files good, credentials missing: stopped at the grants, names and who acts, no value.
    expect([r.previous, r.state]).toEqual(["planned", "awaiting_grants"]);
    expect(r.grants.map((g) => [g.name, g.method])).toEqual([
      ["cloudToken", "console"],
      ["dnsToken", "console"],
    ]);

    // 3. Grants given: the run goes on to the preview in the same breath, and stops at its digest.
    w.held.add("cloudToken").add("dnsToken");
    r = await runBootstrap(deps());
    expect([r.previous, r.state]).toEqual(["awaiting_grants", "previewed"]);
    const digest = r.digest!;
    expect(digest).toMatch(/^[0-9a-f]{16}$/);
    expect(r.ok).toBe(false);

    // 4. An approval of anything else is refused, and changes nothing.
    r = await runBootstrap(deps({ approve: "0000000000000000" }));
    expect(r.state).toBe("previewed");
    expect(r.effects).toContain("refuse-approval");

    // 5. The right digest approves; the host is the owner's to create.
    r = await runBootstrap(deps({ approve: digest }));
    expect(r.state).toBe("approved");
    expect(r.effects).toContain("print-dispatch");
    expect(r.next.join("\n")).toMatch(/host up --host acme-host/);

    // 6. Waiting changes nothing: the record is not even rewritten.
    const file = recordPath(root, HOST);
    const before = fs.statSync(file).mtimeMs;
    await new Promise((res) => setTimeout(res, 15));
    r = await runBootstrap(deps());
    expect(r.state).toBe("approved");
    expect(fs.statSync(file).mtimeMs).toBe(before);

    // 7. A plan that changed since is not what was approved.
    w.plan = "a different plan";
    r = await runBootstrap(deps());
    expect(r.state).toBe("previewed");
    expect(r.effects).toContain("withdraw-approval");
    expect(r.digest).not.toBe(digest);
    r = await runBootstrap(deps({ approve: r.digest }));
    expect(r.state).toBe("approved");

    // 8. The owner's run made the host: this one sees it, and the end stays the end.
    w.up = true;
    r = await runBootstrap(deps());
    expect([r.state, r.ok]).toEqual(["up", true]);
    const mtime = fs.statSync(file).mtimeMs;
    r = await runBootstrap(deps({ approve: "ignored" }));
    expect([r.state, r.ok]).toEqual(["up", true]);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });

  it("takes a credential back: a held approval is withdrawn when the store no longer holds one", async () => {
    const root = home();
    writeFiles(root);
    const { w, deps } = world(root);
    w.held.add("cloudToken").add("dnsToken");
    let r = await runBootstrap(deps());
    r = await runBootstrap(deps({ approve: r.digest }));
    expect(r.state).toBe("approved");
    w.held.delete("dnsToken");
    r = await runBootstrap(deps());
    expect(r.state).toBe("awaiting_grants");
    expect(r.digest).toBeUndefined();
    expect(readRecord(recordPath(root, HOST), HOST)).toEqual({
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
    expect(r.state).toBe("planned");
    expect(r.problems).toEqual(w.problems);
    expect(r.grants).toEqual([]);
  });

  it("holds nothing but a state and a digest, in a folder that ignores itself, and no value reaches its output", async () => {
    const root = home();
    writeFiles(root);
    const { w, deps } = world(root);
    w.held.add("cloudToken").add("dnsToken");
    const r = await runBootstrap(deps());
    const file = recordPath(root, HOST);
    expect(
      Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).sort(),
    ).toEqual(["digest", "host", "state", "version"]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(
      fs.readFileSync(path.join(root, ".orchestrator", ".gitignore"), "utf8"),
    ).toBe("*\n");
    expect(JSON.stringify(r)).not.toMatch(/token\s*[:=]\s*\S{12,}/i);
  });

  it("refuses a record another run moved, a record it cannot read, and a host that is a path", async () => {
    const root = home();
    writeFiles(root);
    const { w, deps } = world(root);
    w.held.add("cloudToken");
    const file = recordPath(root, HOST);
    // The first run's own write.
    await runBootstrap(deps());
    expect(readRecord(file, HOST)?.state).toBe("awaiting_grants");
    // Another run moves the record while this one works.
    w.held.add("dnsToken");
    await expect(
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
    ).rejects.toThrow(/changed while this run was working/);
    fs.writeFileSync(file, "not json");
    await expect(runBootstrap(deps())).rejects.toThrow(BootstrapError);
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, host: "someone-else", state: "ready" }),
    );
    await expect(runBootstrap(deps())).rejects.toThrow(
      /not this host's record/,
    );
    await expect(runBootstrap(deps({ host: "../escape" }))).rejects.toThrow(
      /not `\.\.\/escape`|takes a host id/,
    );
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
    expect(await run(["bootstrap"], a)).toBe(2);
    expect(a.lines.join("\n")).toMatch(
      /say what kind of server: --profile <name>/,
    );
    const b = io();
    await run(["help"], b);
    expect(b.lines.join("\n")).toMatch(/^ {2}bootstrap --host <id>/m);
  });
});
