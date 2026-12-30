import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  provision,
  provisionPod,
  teardown,
  teardownPod,
  traefikJoinScript,
  traefikLeaveScript,
} from "../../src/container/lifecycle.js";
import {
  FRONT_LABEL,
  frontNetwork,
} from "../../src/container/front-network.js";
import { renderConverge } from "../../src/host/converge.js";
import { readHostFiles } from "../../src/host/files.js";
import { freshSpec } from "../helpers/specs.js";
import { containerFake, podInputFor } from "./helpers.js";

/**
 * Every container has its own front network:
 * it is on `<project>-front` and nothing else of the host's, Traefik joins it,
 * and no other container is on it, so one developer's processes cannot open
 * another's ports past the sign-in. There is no fallback: a join that fails
 * fails the run in every mode. These run the join and leave scripts under a
 * `docker` stub that keeps Traefik's networks in a file.
 */

function stubDocker(
  dir: string,
  opts: { traefikNets: string; connectFails?: boolean },
) {
  const state = path.join(dir, "state");
  fs.writeFileSync(state, opts.traefikNets);
  const log = path.join(dir, "log");
  fs.writeFileSync(log, "");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "docker"),
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
case "$1 $2" in
  "network connect")
    ${opts.connectFails ? "exit 1" : `printf '%s ' "$3" >> ${JSON.stringify(state)}; exit 0`} ;;
  "network disconnect") exit 0 ;;
esac
case "$1" in
  inspect) cat ${JSON.stringify(state)}; echo; exit 0 ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  return { bin, log };
}

function run(script: string, bin: string) {
  return spawnSync("bash", ["-c", `set -euo pipefail\n${script}`], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
}

describe("the front network", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "front-net-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is named for the project and labelled so a converge can find every one", () => {
    expect(frontNetwork("dev-alice")).toBe("dev-alice-front");
    expect(FRONT_LABEL).toBe("replicator.front");
  });

  it("joins Traefik once; a second run changes nothing", () => {
    const a = stubDocker(dir, { traefikNets: "traefik-public " });
    const r = run(traefikJoinScript("dev-alice"), a.bin);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("traefik joined dev-alice-front");
    expect(fs.readFileSync(a.log, "utf8")).toContain(
      "network connect --gw-priority -1 dev-alice-front traefik",
    );

    const b = stubDocker(fs.mkdtempSync(path.join(dir, "b-")), {
      traefikNets: "traefik-public dev-alice-front ",
    });
    const again = run(traefikJoinScript("dev-alice"), b.bin);
    expect(again.status).toBe(0);
    expect(fs.readFileSync(b.log, "utf8")).not.toContain("network connect");
  });

  it("a join that fails fails the run, always: no network-missing skip, no warn-only mode", () => {
    const d = stubDocker(dir, {
      traefikNets: "traefik-public ",
      connectFails: true,
    });
    const r = run(traefikJoinScript("dev-alice"), d.bin);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(
      "::error::Traefik could not join dev-alice-front",
    );
    // The script has no branch that skips on a missing network or only warns.
    const s = traefikJoinScript("dev-alice");
    expect(s).not.toContain("network inspect");
    expect(s).not.toContain("::warning::");
  });

  it("leaves only a network Traefik is on, and a failing disconnect fails the teardown", () => {
    const on = stubDocker(dir, {
      traefikNets: "traefik-public dev-alice-front ",
    });
    expect(run(traefikLeaveScript("dev-alice"), on.bin).status).toBe(0);
    expect(fs.readFileSync(on.log, "utf8")).toContain(
      "network disconnect -f dev-alice-front traefik",
    );
    const off = stubDocker(fs.mkdtempSync(path.join(dir, "o-")), {
      traefikNets: "traefik-public ",
    });
    expect(run(traefikLeaveScript("dev-alice"), off.bin).status).toBe(0);
    expect(fs.readFileSync(off.log, "utf8")).not.toContain(
      "network disconnect",
    );
    // The disconnect itself is never tolerated: only an absent Traefik is.
    const disconnect = traefikLeaveScript("dev-alice")
      .split("\n")
      .find((l) => l.includes("network disconnect"))!;
    expect(disconnect).not.toContain("|| true");
  });

  it("a pod provision joins Traefik after compose brings it up and creates no shared network; a teardown lets go before compose removes the network", async () => {
    const f = await containerFake({});
    await provisionPod(podInputFor(f), f.deps);
    const prov = f.sshScripts
      .map((s) => s.script)
      .find((s) => s.includes("traefik joined dev-alice-front"));
    expect(prov).toBeDefined();
    expect(prov!.indexOf(" up -d")).toBeLessThan(
      prov!.indexOf("traefik joined dev-alice-front"),
    );
    expect(prov).not.toContain("traefik-public");

    const t = await containerFake({});
    await teardownPod(podInputFor(t), t.deps);
    const down = t.sshScripts
      .map((s) => s.script)
      .find((s) => s.includes("down --remove-orphans"));
    expect(down).toContain("network disconnect -f 'dev-alice-front' traefik");
    expect(
      down!.indexOf("network disconnect -f 'dev-alice-front'"),
    ).toBeLessThan(down!.indexOf("down --remove-orphans"));
  });

  it("a single container is the same: its own network, Traefik joined after `up`, let go before `down`", async () => {
    const f = await containerFake({});
    await provision(f.input, f.deps);
    const prov = f.sshScripts
      .map((s) => s.script)
      .find((s) => s.includes("traefik joined dev-alice-front"));
    expect(prov).toBeDefined();
    expect(prov!.indexOf(" up -d")).toBeLessThan(
      prov!.indexOf("traefik joined dev-alice-front"),
    );
    expect(prov).not.toContain("traefik-public");

    const t = await containerFake({});
    await teardown(t.input, t.deps);
    const down = t.sshScripts
      .map((s) => s.script)
      .find((s) => s.includes("down --remove-orphans"));
    expect(
      down!.indexOf("network disconnect -f 'dev-alice-front'"),
    ).toBeLessThan(down!.indexOf("down --remove-orphans"));
  });

  it("a host converge joins a recreated Traefik to every project's network and fails when one cannot join", () => {
    const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
    const s = renderConverge({
      spec: freshSpec(),
      ...readHostFiles(REPO_ROOT),
      tunnelToken: "t",
    });
    const loop = s.indexOf("label=replicator.front=1");
    expect(loop).toBeGreaterThan(s.indexOf("docker-compose.traefik.yml up"));
    const body = s.slice(loop - 400, loop + 700);
    expect(body).toContain("docker network connect");
    expect(body).toContain("exit 1");
    expect(body).not.toContain("WARNING");
    expect(body).not.toContain("grep -q");
  });
});
