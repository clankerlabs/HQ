import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { engineRoot, factoryRoot } from "../src/host/files.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * An HQ is the `.hq/` folder of a repository, and it is where `hosts/<id>.yml` is read and where `init`
 * writes; the engine checkout is only where the converge's host files are. And a state the person
 * fixes (a key not stored yet) is an error line, never a stack.
 */
const tmp = () => tempDir("hq-root-");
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
    assert.equal(
      factoryRoot({ FACTORY_ROOT: "/somewhere" }, "/elsewhere"),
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
    assert.equal(factoryRoot({}, withFleet), path.join(withFleet, ".hq"));
    // Found from inside the `.hq/` folder too.
    assert.equal(
      factoryRoot({}, path.join(withFleet, ".hq")),
      path.join(withFleet, ".hq"),
    );
  });

  it("a sub-folder of a repository finds the `.hq/` at the top of its work tree", () => {
    const top = tmp();
    fs.mkdirSync(path.join(top, ".git"));
    fs.mkdirSync(path.join(top, ".hq"));
    fs.writeFileSync(path.join(top, ".hq", "factory.yml"), "version: 2\n");
    fs.mkdirSync(path.join(top, "src", "deep"), { recursive: true });
    assert.equal(
      factoryRoot({}, path.join(top, "src", "deep")),
      path.join(top, ".hq"),
    );
  });

  it("a root-level `hosts/` or `factory.yml` is not an HQ: the HQ a new one will become is the `.hq/` of the folder", () => {
    const withHosts = tmp();
    fs.mkdirSync(path.join(withHosts, "hosts"));
    fs.writeFileSync(path.join(withHosts, "factory.yml"), "version: 2\n");
    assert.equal(factoryRoot({}, withHosts), path.join(withHosts, ".hq"));
  });

  it("a new folder outside any repository is where its `.hq/` will be", () => {
    const fresh = tmp();
    assert.equal(factoryRoot({}, fresh), path.join(fresh, ".hq"));
  });

  it("a new sub-folder of a repository without an HQ puts it at the top of the work tree", () => {
    const top = tmp();
    fs.mkdirSync(path.join(top, ".git"));
    fs.mkdirSync(path.join(top, "src"));
    assert.equal(factoryRoot({}, path.join(top, "src")), path.join(top, ".hq"));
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
    assert.equal(
      factoryRoot({}, path.join(checkout, "packages", "orchestrator")),
      path.join(checkout, ".hq"),
    );
  });

  it("the converge's host files stay with the engine, whichever folder is the HQ", () => {
    const hq = tmp();
    fs.mkdirSync(path.join(hq, ".hq", "hosts"), { recursive: true });
    assert.equal(engineRoot({ FACTORY_ROOT: hq }), engineRoot({}));
    assert.equal(
      fs.existsSync(
        path.join(engineRoot({}), "packages", "orchestrator", "host"),
      ),
      true,
    );
  });

  it("FACTORY_ROOT naming the engine checkout is still where the converge's host files are", () => {
    assert.equal(engineRoot({ FACTORY_ROOT: REPO_ROOT }), REPO_ROOT);
    assert.equal(
      factoryRoot({ FACTORY_ROOT: REPO_ROOT }, "/elsewhere"),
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

  it("a host spec that is not there is an error line naming the file", () => {
    const hq = tmp();
    fs.mkdirSync(path.join(hq, ".hq", "hosts"), { recursive: true });
    const r = orchestrator(hq, ["plan", "host", "absent"], tmp());
    assert.equal(r.status, 1);
    assert.match(r.stderr, /error: host spec .*absent\.yml not found/);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  });

  it("a host spec in a root-level hosts/ folder is not read", () => {
    const hq = tmp();
    fs.mkdirSync(path.join(hq, "hosts"));
    fs.copyFileSync(EXAMPLE, path.join(hq, "hosts", "mine.yml"));
    const r = orchestrator(hq, ["plan", "host", "mine"], tmp());
    assert.equal(r.status, 1);
    assert.match(r.stderr, /error: host spec .*\.hq.*mine\.yml not found/);
  });
});
