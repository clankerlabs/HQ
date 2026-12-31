import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { localHost } from "./helpers/specs.ts";
import {
  machineDown,
  machineDownSteps,
  renderMachineDown,
} from "../src/host/machine-down.ts";
import type { SshRunner, SshTarget } from "../src/transport/ssh.ts";
import { machineProvider } from "../src/providers/machine/index.ts";
import { type HostSpec } from "../src/schema/host.ts";

/**
 * `host down` of a host that is this machine: nothing in its stack is a server, so the removal is
 * the services `host up` started (the gateway, Traefik, their network), and it refuses while a
 * container is still provisioned. Found by the live run: the stack removal planned 0 steps and
 * printed "host local is down" with Traefik still running.
 */

/**
 * Run the rendered script with a `docker` on PATH that logs its argv. `psOut` is the containers it
 * lists, one `<working dir label>\t<name>` per line: `ps` prints the names and `inspect <name>`
 * prints that container's label, the two questions that hold on Docker and on Podman alike.
 */
function runWithFakeDocker(script: string, psOut: string) {
  const bin = tempDir("machine-down-");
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
    assert.deepEqual(
      machineDownSteps(localHost()).map((s) => s[2]),
      ["traefik", "traefik-public"],
    );
  });

  it("removes the gateway's tailnet device before the network, and keeps its state", () => {
    const spec = localHost({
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
    assert.deepEqual(
      machineDownSteps(spec).map((s) => s[2]),
      ["gateway", "tailnet-gateway", "traefik", "traefik-public"],
    );
    const script = renderMachineDown(spec);
    assert.ok(script.includes("tailnet-gateway-state"), script);
    assert.ok(!script.includes("volume rm"), script);
    const r = runWithFakeDocker(script, "");
    assert.equal(r.status, 0);
    const calls = r.calls.split("\n");
    assert.ok(calls.includes("rm -f tailnet-gateway"));
    assert.ok(
      calls.indexOf("rm -f tailnet-gateway") <
        calls.indexOf("network rm traefik-public"),
    );
  });

  it("does not touch a device on a host that declares none", () => {
    assert.ok(
      !runWithFakeDocker(renderMachineDown(localHost()), "").calls.includes(
        "tailnet-gateway",
      ),
    );
  });

  it("fails when the network cannot be removed, naming who holds it, and says nothing of success", () => {
    const bin = tempDir("machine-down-net-");
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/sh\ncase "$1 $2" in\n  "network rm") exit 1 ;;\n  "network inspect") echo some-container ;;\n  ps) ;;\n  inspect) echo local ;;\nesac\n`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", ["-s"], {
      input: renderMachineDown(localHost()),
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    fs.rmSync(bin, { recursive: true, force: true });
    assert.equal(r.status, 4);
    assert.match(r.stderr, /still in use by/);
    assert.ok(r.stderr.includes("some-container"), r.stderr);
    assert.doesNotMatch(r.stdout, /are stopped/);
  });

  it("stops Traefik by its compose project and removes the network", () => {
    const r = runWithFakeDocker(renderMachineDown(localHost()), "");
    assert.equal(r.status, 0);
    assert.match(r.calls, /^compose -p local down --remove-orphans$/m);
    assert.match(r.calls, /^network rm traefik-public$/m);
  });

  it("refuses while a container is still provisioned, naming it, and stops nothing", () => {
    const dir = machineProvider(localHost()).hostDir(localHost());
    const r = runWithFakeDocker(
      renderMachineDown(localHost()),
      `${dir}/containers/alice-hello\talice-hello-app-1\n/elsewhere\tother-1\n`,
    );
    assert.equal(r.status, 3);
    assert.match(r.stderr, /container teardown/);
    assert.match(r.stderr, /alice-hello-app-1/);
    assert.doesNotMatch(r.stderr, /other-1/);
    assert.doesNotMatch(r.calls, /down|network rm/);
  });

  it("reads each container's label with inspect, a question both Docker and Podman answer (ps --format has no .Label on Podman)", () => {
    const dir = machineProvider(localHost()).hostDir(localHost());
    const r = runWithFakeDocker(
      renderMachineDown(localHost()),
      `${dir}/containers/a\ta-app-1\n`,
    );
    assert.match(
      r.calls,
      /^ps -a --filter label=com\.docker\.compose\.project\.working_dir --format \{\{\.Names\}\}$/m,
    );
    assert.match(r.calls, /^inspect --format .* a-app-1$/m);
    assert.ok(!renderMachineDown(localHost()).includes(".Label "));
  });

  it("runs on this machine with no key, and a dry run runs nothing", async () => {
    const calls: SshTarget[] = [];
    const ssh: SshRunner = {
      run: async (t) => (calls.push(t), ""),
      waitReady: async () => {},
    };
    await machineDown(localHost(), { ssh, log: () => {} }, { dryRun: true });
    assert.equal(calls.length, 0);
    await machineDown(localHost(), { ssh, log: () => {} });
    assert.equal(calls.length, 1);
    assertParts(calls[0]!, {
      transport: "local",
      privateKey: "",
    });
  });
});

/** A person's own server over ssh: the engine does not delete it, so it must leave nothing serving on it. */
describe("host down on a person's own server", () => {
  const ownServer = (over: Record<string, unknown> = {}): HostSpec =>
    localHost({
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
    assert.equal(r.status, 0);
    assert.match(r.calls, /^compose -p local down --remove-orphans$/m);
    assert.ok(script.includes("DIR='/opt/factory'"), script);
    assert.match(
      script,
      /^rm -rf "\$DIR\/gateway-secrets" "\$DIR\/gateway\.env"/m,
    );
    assert.doesNotMatch(script, /volume rm|--volumes| -v\b/);
  });

  it("stops what faces the internet, by the ingress the spec names, and touches no other container", () => {
    const steps = (spec: HostSpec) => machineDownSteps(spec).map((s) => s[2]);
    assert.deepEqual(steps(ownServer()), ["traefik", "traefik-public"]);
    assert.doesNotMatch(
      renderMachineDown(ownServer()),
      /docker rm -f (caddy|cloudflared)/,
    );
    const caddy = ownServer({
      ingress: { provider: "caddy-direct", tls: { email: "ops@example.com" } },
    });
    assert.equal(steps(caddy)[0], "caddy");
    assert.ok(renderMachineDown(caddy).includes("docker rm -f caddy "));
  });

  it("this machine keeps its folder as it was", () => {
    assert.ok(!renderMachineDown(localHost()).includes("gateway-secrets"));
  });
});
