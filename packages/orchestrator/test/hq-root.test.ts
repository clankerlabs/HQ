import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { engineRoot, factoryRoot } from "../src/host/files.js";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * An HQ is the `.hq/` folder of a repository, and it is where `hosts/<id>.yml` is read and where `init`
 * writes; the engine checkout is only where the converge's host files are. And a state the person
 * fixes (a key not stored yet) is an error line, never a stack.
 */
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hq-root-"));
const BIN = path.join(
  REPO_ROOT,
  "packages",
  "orchestrator",
  "bin",
  "orchestrator.js",
);
const EXAMPLE = path.join(
  REPO_ROOT,
  "examples",
  ".hq",
  "hosts",
  "vendor-free.yml",
);

describe("the HQ folder and the engine checkout", () => {
  it("FACTORY_ROOT names a repository: the HQ folder is its `.hq/`", () => {
    expect(factoryRoot({ FACTORY_ROOT: "/somewhere" }, "/elsewhere")).toBe(
      path.join("/somewhere", ".hq"),
    );
  });

  it("the `.hq/` folder holding a fleet file is the HQ when nothing names one", () => {
    const withFleet = tmp();
    fs.mkdirSync(path.join(withFleet, ".hq"));
    fs.writeFileSync(
      path.join(withFleet, ".hq", "factory.yml"),
      "version: 2\n",
    );
    expect(factoryRoot({}, withFleet)).toBe(path.join(withFleet, ".hq"));
    // Found from inside the `.hq/` folder too.
    expect(factoryRoot({}, path.join(withFleet, ".hq"))).toBe(
      path.join(withFleet, ".hq"),
    );
  });

  it("a sub-folder of a repository finds the `.hq/` at the top of its work tree", () => {
    const top = tmp();
    fs.mkdirSync(path.join(top, ".git"));
    fs.mkdirSync(path.join(top, ".hq"));
    fs.writeFileSync(path.join(top, ".hq", "factory.yml"), "version: 2\n");
    fs.mkdirSync(path.join(top, "src", "deep"), { recursive: true });
    expect(factoryRoot({}, path.join(top, "src", "deep"))).toBe(
      path.join(top, ".hq"),
    );
  });

  it("a root-level `hosts/` or `factory.yml` is not an HQ: the HQ a new one will become is the `.hq/` of the folder", () => {
    const withHosts = tmp();
    fs.mkdirSync(path.join(withHosts, "hosts"));
    fs.writeFileSync(path.join(withHosts, "factory.yml"), "version: 2\n");
    expect(factoryRoot({}, withHosts)).toBe(path.join(withHosts, ".hq"));
  });

  it("a new folder outside any repository is where its `.hq/` will be", () => {
    const fresh = tmp();
    expect(factoryRoot({}, fresh)).toBe(path.join(fresh, ".hq"));
  });

  it("a new sub-folder of a repository without an HQ puts it at the top of the work tree", () => {
    const top = tmp();
    fs.mkdirSync(path.join(top, ".git"));
    fs.mkdirSync(path.join(top, "src"));
    expect(factoryRoot({}, path.join(top, "src"))).toBe(path.join(top, ".hq"));
  });

  it("the engine checkout is a repository like any other: its own `.hq/` is its HQ", () => {
    // A checkout of the engine laid out like this one (a work tree with `packages/` and its own `.hq/`);
    // built here so the test holds in a copy that ships no `.hq/` of its own.
    const checkout = tmp();
    fs.mkdirSync(path.join(checkout, ".git"));
    fs.mkdirSync(path.join(checkout, ".hq"));
    fs.writeFileSync(path.join(checkout, ".hq", "factory.yml"), "version: 2\n");
    fs.mkdirSync(path.join(checkout, "packages", "orchestrator"), {
      recursive: true,
    });
    expect(
      factoryRoot({}, path.join(checkout, "packages", "orchestrator")),
    ).toBe(path.join(checkout, ".hq"));
  });

  it("the converge's host files stay with the engine, whichever folder is the HQ", () => {
    const hq = tmp();
    fs.mkdirSync(path.join(hq, ".hq", "hosts"), { recursive: true });
    expect(engineRoot({ FACTORY_ROOT: hq })).toBe(engineRoot({}));
    expect(
      fs.existsSync(
        path.join(engineRoot({}), "packages", "orchestrator", "host"),
      ),
    ).toBe(true);
  });

  it("FACTORY_ROOT naming the engine checkout is still where the converge's host files are", () => {
    expect(engineRoot({ FACTORY_ROOT: REPO_ROOT })).toBe(REPO_ROOT);
    expect(factoryRoot({ FACTORY_ROOT: REPO_ROOT }, "/elsewhere")).toBe(
      path.join(REPO_ROOT, ".hq"),
    );
  });
});

describe("orchestrator in the `.hq/` folder of a repository", () => {
  const orchestrator = (
    cwd: string,
    args: string[],
    config: string,
    input?: string,
  ) => {
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: config };
    delete env.FACTORY_ROOT;
    return spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      env,
      input,
      encoding: "utf8",
    });
  };

  it("plan host reads .hq/hosts/<id>.yml from the repository it runs in, and names the keys to store first", () => {
    const hq = tmp();
    const config = tmp();
    fs.mkdirSync(path.join(hq, ".hq", "hosts"), { recursive: true });
    fs.copyFileSync(EXAMPLE, path.join(hq, ".hq", "hosts", "mine.yml"));

    const early = orchestrator(hq, ["plan", "host", "mine"], config);
    expect(early.status).toBe(1);
    expect(early.stderr).not.toMatch(/not found/);
    expect(early.stderr).toMatch(/existing-host, so the root key/);
    expect(early.stderr).toMatch(/orchestrator secrets set hostSshPrivateKey/);
    // The state a person fixes is an error line, not a stack.
    expect(early.stderr).not.toMatch(/\n\s+at /);

    for (const name of ["hostSshPrivateKey", "hostSshPublicKey"]) {
      const set = orchestrator(
        hq,
        ["secrets", "set", name, "--host", "mine"],
        config,
        `${name}-value\n`,
      );
      expect(set.status).toBe(0);
    }
    const plan = orchestrator(hq, ["plan", "host", "mine"], config);
    expect(plan.stderr).toBe("");
    expect(plan.stdout).toMatch(/planned step/);
    expect(plan.status).toBe(0);
  }, 240000);

  it("a host spec that is not there is an error line naming the file", () => {
    const hq = tmp();
    fs.mkdirSync(path.join(hq, ".hq", "hosts"), { recursive: true });
    const r = orchestrator(hq, ["plan", "host", "absent"], tmp());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/error: host spec .*absent\.yml not found/);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 60000);

  it("a host spec in a root-level hosts/ folder is not read", () => {
    const hq = tmp();
    fs.mkdirSync(path.join(hq, "hosts"));
    fs.copyFileSync(EXAMPLE, path.join(hq, "hosts", "mine.yml"));
    const r = orchestrator(hq, ["plan", "host", "mine"], tmp());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/error: host spec .*\.hq.*mine\.yml not found/);
  }, 60000);
});
