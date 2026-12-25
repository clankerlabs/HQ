import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  machineDown,
  machineDownSteps,
  renderMachineDown,
} from "../src/host/machine-down.js";
import type { SshRunner, SshTarget } from "../src/transport/ssh.js";
import { machineProvider } from "../src/providers/machine/index.js";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../src/schema/host.js";

/**
 * `host down` of a host that is this machine: nothing in its stack is a server, so the removal is
 * the services `host up` started (the gateway, Traefik, their network), and it refuses while a
 * container is still provisioned. Found by the live run: the stack removal planned 0 steps and
 * printed "host local is down" with Traefik still running.
 */
const thisMachine = (over: Record<string, unknown> = {}): HostSpec =>
  HostSpecSchema.parse({
    id: "local",
    namePrefix: "local",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local" },
    ingress: { provider: "none" },
    access: { provider: "none" },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    image: { namespace: "localhost/hq" },
    ...over,
  } as HostSpecInput);

/**
 * Run the rendered script with a `docker` on PATH that logs its argv. `psOut` is the containers it
 * lists, one `<working dir label>\t<name>` per line: `ps` prints the names and `inspect <name>`
 * prints that container's label, the two questions that hold on Docker and on Podman alike.
 */
function runWithFakeDocker(script: string, psOut: string) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "machine-down-"));
  const log = path.join(bin, "calls");
  const ps = path.join(bin, "ps");
  fs.writeFileSync(ps, psOut);
  fs.writeFileSync(
    path.join(bin, "docker"),
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
case "$1" in
  ps) cut -f2 ${JSON.stringify(ps)} ;;
  inspect)
    for last; do :; done
    awk -F '\\t' -v n="$last" '$2 == n { print $1; found = 1 } END { exit !found }' ${JSON.stringify(ps)} || echo local ;;
esac
`,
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
    expect(machineDownSteps(thisMachine()).map((s) => s[2])).toEqual([
      "traefik",
      "traefik-public",
    ]);
  });

  it("removes the gateway's tailnet device before the network, and keeps its state", () => {
    const spec = thisMachine({
      ingress: {
        provider: "tailnet",
        tailnet: { domain: "tail1234.ts.net", tag: "tag:dev-env" },
      },
      dns: { provider: "manual", zones: ["localhost"] },
      gateway: {
        host: "local-gateway.tail1234.ts.net",
        imageTag: "v1.0.0",
        app: { serve: "host" },
      },
    });
    expect(machineDownSteps(spec).map((s) => s[2])).toEqual([
      "gateway",
      "tailnet-gateway",
      "traefik",
      "traefik-public",
    ]);
    const script = renderMachineDown(spec);
    expect(script).toContain("tailnet-gateway-state");
    expect(script).not.toContain("volume rm");
    const r = runWithFakeDocker(script, "");
    expect(r.status).toBe(0);
    const calls = r.calls.split("\n");
    expect(calls).toContain("rm -f tailnet-gateway");
    expect(calls.indexOf("rm -f tailnet-gateway")).toBeLessThan(
      calls.indexOf("network rm traefik-public"),
    );
  });

  it("does not touch a device on a host that declares none", () => {
    expect(
      runWithFakeDocker(renderMachineDown(thisMachine()), "").calls,
    ).not.toContain("tailnet-gateway");
  });

  it("fails when the network cannot be removed, naming who holds it, and says nothing of success", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "machine-down-net-"));
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/sh\ncase "$1 $2" in\n  "network rm") exit 1 ;;\n  "network inspect") echo some-container ;;\n  ps) ;;\n  inspect) echo local ;;\nesac\n`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", ["-s"], {
      input: renderMachineDown(thisMachine()),
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    fs.rmSync(bin, { recursive: true, force: true });
    expect(r.status).toBe(4);
    expect(r.stderr).toMatch(/still in use by/);
    expect(r.stderr).toContain("some-container");
    expect(r.stdout).not.toMatch(/are stopped/);
  });

  it("stops Traefik by its compose project and removes the network", () => {
    const r = runWithFakeDocker(renderMachineDown(thisMachine()), "");
    expect(r.status).toBe(0);
    expect(r.calls).toMatch(/^compose -p local down --remove-orphans$/m);
    expect(r.calls).toMatch(/^network rm traefik-public$/m);
  });

  it("refuses while a container is still provisioned, naming it, and stops nothing", () => {
    const dir = machineProvider(thisMachine()).hostDir(thisMachine());
    const r = runWithFakeDocker(
      renderMachineDown(thisMachine()),
      `${dir}/containers/alice-hello\talice-hello-app-1\n/elsewhere\tother-1\n`,
    );
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/container teardown/);
    expect(r.stderr).toMatch(/alice-hello-app-1/);
    expect(r.stderr).not.toMatch(/other-1/);
    expect(r.calls).not.toMatch(/down|network rm/);
  });

  it("reads each container's label with inspect, a question both Docker and Podman answer (ps --format has no .Label on Podman)", () => {
    const dir = machineProvider(thisMachine()).hostDir(thisMachine());
    const r = runWithFakeDocker(
      renderMachineDown(thisMachine()),
      `${dir}/containers/a\ta-app-1\n`,
    );
    expect(r.calls).toMatch(
      /^ps -a --filter label=com\.docker\.compose\.project\.working_dir --format \{\{\.Names\}\}$/m,
    );
    expect(r.calls).toMatch(/^inspect --format .* a-app-1$/m);
    expect(renderMachineDown(thisMachine())).not.toContain(".Label ");
  });

  it("runs on this machine with no key, and a dry run runs nothing", async () => {
    const calls: SshTarget[] = [];
    const ssh: SshRunner = {
      run: async (t) => (calls.push(t), ""),
      waitReady: async () => {},
    };
    await machineDown(thisMachine(), { ssh, log: () => {} }, { dryRun: true });
    expect(calls).toHaveLength(0);
    await machineDown(thisMachine(), { ssh, log: () => {} });
    expect(calls).toEqual([
      expect.objectContaining({ transport: "local", privateKey: "" }),
    ]);
  });
});

/** A person's own server over ssh: the engine does not delete it, so it must leave nothing serving on it. */
describe("host down on a person's own server", () => {
  const ownServer = (over: Record<string, unknown> = {}): HostSpec =>
    thisMachine({
      id: "srv",
      namePrefix: "srv",
      transport: {
        provider: "ssh",
        ssh: { address: "198.51.100.7", user: "root" },
      },
      ingress: { provider: "direct", tls: { email: "ops@example.com" } },
      dns: { provider: "manual", zones: ["example.com"] },
      machine: { provider: "existing", firewall: { ssh: true } },
      image: {
        namespace: "ghcr.io/example",
        signedBy: "example/hq@main",
      },
      ...over,
    });

  it("stops Traefik and removes the credentials the converge wrote, and keeps the volumes", () => {
    const script = renderMachineDown(ownServer());
    const r = runWithFakeDocker(
      script.replace("DIR='/opt/factory'", "DIR='/nonexistent'"),
      "",
    );
    expect(r.status).toBe(0);
    expect(r.calls).toMatch(/^compose -p local down --remove-orphans$/m);
    expect(script).toContain("DIR='/opt/factory'");
    expect(script).toMatch(
      /^rm -rf "\$DIR\/gateway-secrets" "\$DIR\/gateway\.env"/m,
    );
    expect(script).not.toMatch(/volume rm|--volumes| -v\b/);
  });

  it("stops what faces the internet, by the ingress the spec names, and touches no other container", () => {
    const steps = (spec: HostSpec) => machineDownSteps(spec).map((s) => s[2]);
    expect(steps(ownServer())).toEqual(["traefik", "traefik-public"]);
    expect(renderMachineDown(ownServer())).not.toMatch(
      /docker rm -f (caddy|cloudflared)/,
    );
    const caddy = ownServer({
      ingress: { provider: "caddy-direct", tls: { email: "ops@example.com" } },
    });
    expect(steps(caddy)[0]).toBe("caddy");
    expect(renderMachineDown(caddy)).toContain("docker rm -f caddy ");
  });

  it("this machine keeps its folder as it was", () => {
    expect(renderMachineDown(thisMachine())).not.toContain("gateway-secrets");
  });
});
