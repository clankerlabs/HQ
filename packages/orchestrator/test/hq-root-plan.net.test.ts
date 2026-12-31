import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * The one engine run that needs the network: `plan host` installs the infrastructure providers
 * (a download from their release host) before it plans. `pnpm test` runs with no network but loopback
 * (scripts/loopback.sh), so this file is in the network lane (`*.net.test.ts`, `pnpm run test:net`).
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

describe("orchestrator in the `.hq/` folder of a repository (network)", () => {
  const data = tmp();
  const orchestrator = (
    cwd: string,
    args: string[],
    config: string,
    input?: string,
  ) => {
    // The engine keeps a host's state and secrets under the data folder: a folder of this test's own, so
    // a run starts with none and a second run on one machine finds nothing the first stored.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
    };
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
    assert.equal(early.status, 1);
    assert.doesNotMatch(early.stderr, /not found/);
    assert.match(
      early.stderr,
      /machine\.provider is existing, so the root key/,
    );
    assert.match(early.stderr, /hq secrets set hostSshPrivateKey/);
    // The state a person fixes is an error line, not a stack.
    assert.doesNotMatch(early.stderr, /\n\s+at /);

    for (const name of ["hostSshPrivateKey", "hostSshPublicKey"]) {
      const set = orchestrator(
        hq,
        ["secrets", "set", name, "--host", "mine"],
        config,
        `${name}-value\n`,
      );
      assert.equal(set.status, 0);
    }
    const plan = orchestrator(hq, ["plan", "host", "mine"], config);
    assert.equal(plan.stderr, "");
    assert.match(plan.stdout, /planned step/);
    assert.equal(plan.status, 0);
  });
});
