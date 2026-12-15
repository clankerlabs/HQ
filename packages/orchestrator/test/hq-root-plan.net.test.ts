import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * The one engine run that needs the network: `plan host` installs the infrastructure providers
 * (a download from their release host) before it plans. `pnpm test` runs with no network but loopback
 * (scripts/loopback.sh), so this file is in the network lane (`*.net.test.ts`, `pnpm run test:net`).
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

describe("orchestrator in the `.hq/` folder of a repository (network)", () => {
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
});
