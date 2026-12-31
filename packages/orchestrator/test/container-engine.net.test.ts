import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { renderMachineDown } from "../src/host/machine-down.ts";
import { frontEndpointsLine } from "../src/container/front-network-probe.ts";
import { localRunner } from "../src/transport/local.ts";
import type { SshTarget } from "../src/transport/ssh.ts";
import type { PodModel } from "../src/pod/model.ts";
import {
  defaultGatewayProbe,
  engineProbe,
  engineProblems,
  infoFormat,
  parseEngineFacts,
  usernsProbe,
} from "../src/runtime/compose/engine.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { renderCompose } from "../src/runtime/compose/render.ts";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";

/**
 * The compose runtime on a real Podman: the engine's own probe, a pod the real renderer wrote
 * (`runtime/compose/render.ts`) brought up, looked into and taken down through the local transport
 * with the scripts speaking the Docker CLI and `withEngine` binding it to `podman`, and the
 * templates the scripts use that Podman answers differently (the guard of `host down`, a network's
 * members, the default network's gateway, the user-id remapping), each run against the real engine.
 *
 * Network lane (`*.net.test.ts`, `pnpm run test:net`). It runs only where Podman can start a
 * container: `info` and `compose version` answer AND `podman run <image> true` succeeds (a sandbox
 * whose cgroups the default OCI runtime refuses skips it, and says so). HQ_TEST_IMAGE names another
 * image (default: a mirror of Alpine). Run where it was last run: rootful Podman 4.9.3 with
 * `docker-compose` 5.7.1 as the provider (docs/known-limits.md). Whether the CI runner executes it
 * or skips it is NOT proved by this file: rootless Podman has not been run.
 */
const IMAGE = process.env.HQ_TEST_IMAGE ?? "mirror.gcr.io/library/alpine:3.20";

const podman = (args: string[]) =>
  spawnSync("podman", args, { encoding: "utf8", timeout: 180_000 });
const answers =
  podman(["info", "--format", infoFormat("podman")]).status === 0 &&
  podman(["compose", "version"]).status === 0 &&
  podman(["run", "--rm", IMAGE, "true"]).status === 0;
/** `podman compose` runs `docker-compose` when it is on the PATH; the engine supports no other provider. */
const hasDockerCompose =
  spawnSync("sh", ["-c", "command -v docker-compose"]).status === 0;
if (!answers)
  process.stderr.write(
    "container-engine.net: skipped: this machine's Podman cannot answer `info`, `compose version` and `run` (a container does not start here)\n",
  );

const target: SshTarget = {
  host: "localhost",
  user: os.userInfo().username,
  privateKey: "",
  hostKey: { alias: "local" },
  transport: "local",
  containerEngine: "podman",
};

const project = `hqpodman${process.pid}`;

/** The host spec of this machine on Podman; its folder is under a data folder of the test's own. */
const data = tempDir("hq-podman-data-");
function thisMachine(): HostSpec {
  const raw = yaml.parse(
    fs.readFileSync(
      path.join(
        import.meta.dirname,
        "..",
        "..",
        "..",
        "examples",
        ".hq",
        "hosts",
        "docker.yml",
      ),
      "utf8",
    ),
  ) as Record<string, unknown>;
  delete raw.gateway;
  return HostSpecSchema.parse({ ...raw, containerEngine: "podman" });
}

/**
 * A namespace owner with a capability and the machine's name, one container that joins its namespace,
 * on a network with a fixed range, a volume and limits. Both are sidecar roles, the only ones the
 * renderer gives a command, so each stays up by itself.
 */
const model: PodModel = {
  kind: "pod",
  name: project,
  user: "ci",
  networks: [
    {
      key: "main",
      ingress: false,
      internal: false,
      addressing: {
        subnet: "10.241.7.0/24",
        ipRange: "10.241.7.128/25",
        gateway: "10.241.7.1",
      },
    },
  ],
  volumes: ["data"],
  routes: [],
  containers: [
    {
      name: "net",
      role: "egress",
      image: IMAGE,
      pull: "always",
      command: ["sleep", "120"],
      env: { OWNER: "net" },
      envFiles: [],
      network: { mode: "own", attach: [{ network: "main" }] },
      dependsOn: [],
      capabilities: { drop: ["ALL"], add: ["NET_ADMIN"] },
      noNewPrivileges: true,
      limits: { pids: 64, memoryMib: 64 },
      machineName: "host.docker.internal",
      devices: [],
      sysctls: {},
      mounts: [{ source: { volume: "data" }, target: "/data" }],
    },
    {
      name: "member",
      role: "cache",
      image: IMAGE,
      pull: "always",
      command: ["sleep", "120"],
      env: {},
      envFiles: [],
      network: { mode: "join", owner: "net" },
      dependsOn: [{ name: "net", until: "started" }],
      noNewPrivileges: true,
      limits: { pids: 64, memoryMib: 64 },
      devices: [],
      sysctls: {},
      mounts: [],
    },
  ],
};

/** What a user does once with systemd (`podman.socket`): the service `docker-compose` talks to. */
let service: ChildProcess | undefined;
async function startSocket(): Promise<void> {
  const where = podman([
    "info",
    "--format",
    "{{.Host.RemoteSocket.Path}}",
  ]).stdout.trim();
  const socket = where.replace(/^unix:\/\//, "");
  if (fs.existsSync(socket)) return;
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  let said = "";
  let ended: string | undefined;
  service = spawn(
    "podman",
    ["system", "service", "--time=0", `unix://${socket}`],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  service.stderr?.on("data", (d: Buffer) => (said += d.toString()));
  service.on("exit", (code, signal) => (ended = `${code ?? signal}`));
  for (let i = 0; i < 150 && !fs.existsSync(socket); i++)
    await new Promise((r) => setTimeout(r, 200));
  if (!fs.existsSync(socket))
    throw new Error(
      `podman system service did not listen on ${socket} (${ended === undefined ? "still running" : `exited ${ended}`}): ${said.trim() || "no output"}`,
    );
}

// The pod's compose file lives under the host's own folder, where `host down` looks for provisioned pods.
process.env.XDG_DATA_HOME = data;
const spec = thisMachine();
const hostDir = path.join(data, "hq", "hosts", spec.id);
const dir = path.join(hostDir, "containers", project);
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, "docker-compose.yml");
const compose = `docker compose -p ${project} -f ${file}`;

/** Runs a script on this machine through the local transport; its output, and the error with it when it fails. */
async function run(script: string): Promise<string> {
  const log: string[] = [];
  try {
    return await localRunner.run(target, script, {
      log: (l: string) => log.push(l),
    });
  } catch (e) {
    // What the engine holds when a script fails, and the same engine asked the way the scripts ask it.
    const held = podman([
      "ps",
      "-a",
      "--format",
      "{{.Names}} {{.Status}} {{.Command}}",
    ]);
    let seen: string;
    try {
      seen = await localRunner.run(
        target,
        `id -un; echo "HOME=$HOME XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"; type docker | head -n 2; docker ps -a --format '{{.Names}} {{.Status}}' 2>&1; docker inspect ${project}-net-1 --format '{{.Name}} {{.State.Status}}' 2>&1; true\n`,
      );
    } catch (x) {
      seen = (x as Error).message;
    }
    throw new Error(
      `${(e as Error).message}\n${log.join("\n")}\n--- podman ps -a, here\n${held.stdout}${held.stderr}--- as the scripts ask\n${seen}`,
    );
  }
}

after(async () => {
  if (answers)
    await run(`${compose} down --remove-orphans --volumes || true\n`).catch(
      () => undefined,
    );
  service?.kill();
  fs.rmSync(data, { recursive: true, force: true });
});

(answers && !hasDockerCompose ? describe : describe.skip)(
  "on a Podman whose compose provider is not docker-compose",
  () => {
    it("the probe says so and names the one provider this release supports", async () => {
      const facts = parseEngineFacts(await run(engineProbe("podman")));
      const got = engineProblems(facts, { ports: [8080] });
      assert.equal(got.length, 1);
      assert.ok(got[0]!.includes("install `docker-compose`"), got[0]!);
    });
  },
);

(answers && hasDockerCompose ? describe : describe.skip)(
  "on this machine's Podman",
  () => {
    it("the probe reads the engine: its version, whether it is rootless, a compose provider and the port limit", async () => {
      const out = await run(engineProbe("podman"));
      const facts = parseEngineFacts(out);
      assertParts(facts, {
        engine: "podman",
        answers: true,
        compose: true,
      });
      assert.ok(facts.present.includes("podman"));
      assert.match(facts.version!, /^\d+\.\d+/);
      assert.ok(facts.portStart! >= 0);
      // Nothing stops a port above 1023, rootless or not. With `docker-compose` as the provider and
      // Podman's API socket not listening, the one thing that does is that socket, said as such.
      const problems = engineProblems(facts, { ports: [8080] });
      if (facts.socket === false && facts.provider === "docker-compose") {
        assert.equal(problems.length, 1);
        assert.ok(problems[0]!.includes("podman.socket"), problems[0]!);
        await startSocket();
      } else assert.deepEqual(problems, []);
    });

    it("brings up the pod the renderer wrote, with the machine's name in it, and takes it down", async () => {
      // `docker-compose` needs the socket whatever the probe said of it.
      await startSocket();
      fs.writeFileSync(file, renderCompose(model));
      const out = await run(
        [
          "set -e",
          `${compose} up -d`,
          // A rootless engine answers the socket's "started" a moment before its own CLI lists the container.
          `for i in $(seq 1 40); do docker inspect ${project}-net-1 ${project}-member-1 >/dev/null 2>&1 && break; sleep 0.5; done`,
          // The member shares the owner's namespace: the same hosts file, and the machine's name in it.
          `docker exec ${project}-net-1 sh -c 'grep -c host.docker.internal /etc/hosts'`,
          `docker exec ${project}-member-1 sh -c 'grep -c host.docker.internal /etc/hosts'`,
          `docker exec ${project}-net-1 sh -c 'echo owner=$OWNER; grep NoNewPrivs /proc/self/status'`,
          `docker inspect -f '{{.State.Running}} {{.HostConfig.Memory}}' ${project}-member-1`,
          `docker ps --filter label=com.docker.compose.project=${project} --format '{{.Names}}' | sort`,
          "",
        ].join("\n"),
      );
      const lines = out
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      assert.ok(lines.includes("owner=net"));
      assert.equal(
        lines.some((l) => /^NoNewPrivs:\s+1$/.test(l)),
        true,
      );
      assert.ok(lines.includes("true 67108864"));
      assert.ok(lines.includes(`${project}-member-1`));
      assert.ok(lines.includes(`${project}-net-1`));
      // The machine's name resolves in the owner and in the member that shares its namespace.
      assert.ok(lines.filter((l) => l === "1").length >= 2);

      // What the scripts ask that Podman answers by another template, asked of the real engine.
      const net = (
        await run(
          `docker network ls --filter label=com.docker.compose.project=${project} --format '{{.Name}}' | head -n 1\n`,
        )
      ).trim();
      assert.notEqual(net, "");
      // The members of a network (`network inspect` has no `.Containers` here).
      assert.ok(
        (await run(`${frontEndpointsLine(net)}\n`)).includes(
          `endpoints=${project}-net-1`,
        ),
      );
      // The address a container dials this machine at: the default network's gateway (`podman`, not `bridge`).
      assert.match(
        (await run(`${defaultGatewayProbe("podman")}\n`)).trim(),
        /^\d+\.\d+\.\d+\.\d+$/,
      );
      // No daemon that remaps user ids.
      assert.equal((await run(`${usernsProbe("podman")}\n`)).trim(), "off");
      // The guard of `host down`: a pod provisioned under the host's folder stops it, naming the pod's container.
      await assert.rejects(run(renderMachineDown(spec)), {
        message: new RegExp(`script exited 3[\\s\\S]*${project}-net-1`),
      });

      // Nothing of the pod is left once it is down.
      const after = await run(
        [
          `${compose} down --remove-orphans --volumes`,
          `docker ps -a --filter label=com.docker.compose.project=${project} -q | wc -l`,
          "",
        ].join("\n"),
      );
      assert.equal(after.trim().split("\n").pop(), "0");
    });
  },
);
