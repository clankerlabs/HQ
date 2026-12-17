import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  machineDown,
  machineDownSteps,
  renderMachineDown,
} from "../src/host/machine-down.js";
import type { SshRunner, SshTarget } from "../src/host/ssh.js";
import { computeProvider } from "../src/providers/compute/index.js";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../src/schema/host.js";

/**
 * `host down` of a host that is this machine: nothing in its stack is a server, so the removal is
 * the services `host up` started (the gateway, Traefik, their network), and it refuses while a
 * container is still provisioned. Found by the live run: the stack removal planned 0 steps and
 * printed "host here is down" with Traefik still running.
 */
const here = (over: Record<string, unknown> = {}): HostSpec =>
  HostSpecSchema.parse({
    id: "here",
    namePrefix: "here",
    compute: { provider: "local" },
    ingress: { provider: "none" },
    access: { provider: "local" },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "local" } },
    image: { namespace: "localhost/hq" },
    ...over,
  } as HostSpecInput);

/** Run the rendered script with a `docker` on PATH that logs its argv and lists `psOut`. */
function runWithFakeDocker(script: string, psOut: string) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "machine-down-"));
  const log = path.join(bin, "calls");
  const ps = path.join(bin, "ps");
  fs.writeFileSync(ps, psOut);
  fs.writeFileSync(
    path.join(bin, "docker"),
    `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\ncase "$1" in\n  ps) cat ${JSON.stringify(ps)} ;;\n  inspect) echo here ;;\nesac\n`,
    { mode: 0o755 },
  );
  const r = spawnSync("bash", ["-s"], {
    input: script,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  fs.rmSync(bin, { recursive: true, force: true });
  return { status: r.status, stderr: r.stderr, calls };
}

describe("host down on this machine", () => {
  it("lists the services host up started, the gateway first when there is one", () => {
    expect(machineDownSteps(here()).map((s) => s[2])).toEqual([
      "traefik",
      "traefik-public",
    ]);
  });

  it("stops Traefik by its compose project and removes the network", () => {
    const r = runWithFakeDocker(renderMachineDown(here()), "");
    expect(r.status).toBe(0);
    expect(r.calls).toMatch(/^compose -p here down --remove-orphans$/m);
    expect(r.calls).toMatch(/^network rm traefik-public$/m);
  });

  it("refuses while a container is still provisioned, naming it, and stops nothing", () => {
    const dir = computeProvider(here()).hostDir(here());
    const r = runWithFakeDocker(
      renderMachineDown(here()),
      `${dir}/containers/alice-hello\talice-hello-app-1\n/elsewhere\tother-1\n`,
    );
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/container teardown/);
    expect(r.stderr).toMatch(/alice-hello-app-1/);
    expect(r.stderr).not.toMatch(/other-1/);
    expect(r.calls).not.toMatch(/down|network rm/);
  });

  it("runs on this machine with no key, and a dry run runs nothing", async () => {
    const calls: SshTarget[] = [];
    const ssh: SshRunner = {
      run: async (t) => (calls.push(t), ""),
      waitReady: async () => {},
    };
    await machineDown(here(), { ssh, log: () => {} }, { dryRun: true });
    expect(calls).toHaveLength(0);
    await machineDown(here(), { ssh, log: () => {} });
    expect(calls).toEqual([
      expect.objectContaining({ transport: "local", privateKey: "" }),
    ]);
  });
});
