import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { shellArgv } from "../src/container/shell.ts";
import { chooseRuntime } from "../src/container/runtime-probe.ts";
import { frontEndpointsLine } from "../src/container/front-network-probe.ts";
import { machineEgressScript } from "../src/container/machine-egress.ts";
import { machineEgressPaths } from "../src/container/layout.ts";
import { diskFreeProbe, diskScript } from "../src/container/disk.ts";
import { experimentalHostNotes } from "../src/validate/experimental.ts";
import { renderMachineDown } from "../src/host/machine-down.ts";
import { localRunner } from "../src/transport/local.ts";
import type { SshTarget } from "../src/transport/ssh.ts";
import { localHostCheck } from "../src/providers/machine/this-machine.ts";
import { machineProvider } from "../src/providers/machine/index.ts";
import {
  assertEngineFits,
  containerEngineOf,
  defaultGatewayProbe,
  engineArgv,
  engineProbe,
  engineProblems,
  JOIN_NETWORK,
  parseEngineFacts,
  publishedPorts,
  sysboxRefusal,
  usernsProbe,
  withEngine,
} from "../src/runtime/compose/engine.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * The container engine of the compose runtime: Docker or Podman through one adapter
 * (`runtime/compose/engine.ts`). The scripts the engine writes speak the Docker CLI once, and
 * `withEngine` binds that word to the host's engine, so the proof is a golden of the scripts for
 * each engine (the Docker one is the scripts byte for byte), the named differences each with its
 * test, and a real shell running a script against a stub `podman`. UPDATE_GOLDEN=1 rewrites the
 * goldens.
 */
const GOLDEN_DIR = path.join(import.meta.dirname, "fixtures", "golden");

function thisMachine(containerEngine?: "docker" | "podman"): HostSpec {
  const raw = yaml.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "examples", ".hq", "hosts", "docker.yml"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  delete raw.gateway;
  return HostSpecSchema.parse({
    ...raw,
    ...(containerEngine ? { containerEngine } : {}),
  });
}

const me = os.userInfo().username;
const target = (containerEngine?: "docker" | "podman"): SshTarget => ({
  host: "localhost",
  user: me,
  privateKey: "",
  hostKey: { alias: "local" },
  transport: "local",
  ...(containerEngine ? { containerEngine } : {}),
});

/** Every script a verb hands the machine that this seam changes, in one document per engine. */
function scripts(engine: "docker" | "podman"): string {
  const spec = thisMachine(engine);
  const e = containerEngineOf(spec).id;
  const parts: [string, string][] = [
    ["the check ahead of the converge", localHostCheck(e)],
    ["the probe", engineProbe(e)],
    ["the free disk", diskFreeProbe(e)],
    ["the volumes' usage", diskScript(e)],
    ["host down", renderMachineDown(spec)],
    ["a project's front network members", frontEndpointsLine("front")],
    ["the default network's gateway", defaultGatewayProbe(e)],
    ["the user-id remapping", usernsProbe(e)],
    [
      "the machine's proxy on its loopback",
      machineEgressScript({
        model: {},
        paths: machineEgressPaths(spec),
        loopbackProxyPort: 3128,
        engine: e,
      }),
    ],
  ];
  // The host's folder is under the data folder of whoever runs the test.
  return parts
    .map(([name, text]) => `### ${name}\n${withEngine(text, e)}`)
    .join("\n")
    .replace(/^DIR='[^']*'$/m, "DIR='<the host's folder>'")
    .split(path.join(os.homedir(), ".local", "share"))
    .join("<data>")
    .split(os.homedir())
    .join("<home>");
}

describe("the container engine of the compose runtime", () => {
  for (const engine of ["docker", "podman"] as const)
    it(`the scripts for ${engine} are byte for byte their golden`, () => {
      const file = path.join(GOLDEN_DIR, `container-engine.${engine}.sh`);
      const text = scripts(engine);
      if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
      assert.equal(text, fs.readFileSync(file, "utf8"));
    });

  it("Docker adds nothing: a script is what it was written as, and a spec that names no engine is Docker", () => {
    const script = "docker ps\ndocker compose -p a up -d\n";
    assert.equal(withEngine(script, "docker"), script);
    assert.equal(withEngine(script, undefined), script);
    assert.equal(containerEngineOf(thisMachine()).id, "docker");
    assert.doesNotMatch(scripts("docker"), /command podman|PODMAN_COMPOSE/);
  });

  it("Podman binds the word `docker` to `podman` for every command a script runs, children included", () => {
    assert.equal(
      withEngine("docker ps\n", "podman"),
      `# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "\${1:-} \${2:-} \${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
docker ps
`,
    );
  });

  describe("a script run by a real shell", () => {
    /** A `podman` that only says how it was called, first on the PATH of the script. */
    function withStubPodman<T>(fn: (bin: string) => Promise<T>): Promise<T> {
      const bin = tempDir("stub-podman-");
      fs.writeFileSync(
        path.join(bin, "podman"),
        '#!/bin/sh\necho "podman-called: $*"\n',
        { mode: 0o755 },
      );
      const was = process.env.PATH;
      process.env.PATH = `${bin}:${was}`;
      return fn(bin).finally(() => {
        process.env.PATH = was;
        fs.rmSync(bin, { recursive: true, force: true });
      });
    }

    it("a network is joined on Podman without the gateway priority only Docker has", async () => {
      const out = await withStubPodman(() =>
        localRunner.run(target("podman"), `${JOIN_NETWORK} "a b" traefik\n`),
      );
      assert.ok(
        out.includes("podman-called: network connect a b traefik"),
        out,
      );
    });

    it("a Docker target runs the script as written: no stub is asked", async () => {
      const out = await withStubPodman(() =>
        localRunner.run(
          target("docker"),
          "type docker >/dev/null 2>&1 || echo no-docker-here\ntype podman >/dev/null && echo podman-exists\n",
        ),
      );
      assert.ok(!out.includes("podman-called"), out);
      assert.ok(out.includes("podman-exists"), out);
    });

    it("a Podman target's `docker` calls reach `podman` with the same arguments: plain, in $(...), in a pipe, in a child shell, and as `docker compose`", async () => {
      const out = await withStubPodman(() =>
        localRunner.run(
          target("podman"),
          [
            "docker info --format x",
            'echo "sub: $(docker inspect a)"',
            "docker ps | sed 's/^/piped /'",
            "bash -c 'docker network ls'",
            "docker compose -p demo up -d",
            "",
          ].join("\n"),
        ),
      );
      assert.deepEqual(out.split("\n").filter(Boolean), [
        "podman-called: info --format x",
        "sub: podman-called: inspect a",
        "piped podman-called: ps",
        "podman-called: network ls",
        "podman-called: compose -p demo up -d",
      ]);
    });
  });

  it("a process the engine spawns itself names the engine's own program", () => {
    assert.deepEqual(engineArgv(thisMachine("podman"), ["exec", "-i", "c"]), [
      "podman",
      "exec",
      "-i",
      "c",
    ]);
    assert.deepEqual(engineArgv(thisMachine(), ["exec", "-i", "c"]), [
      "docker",
      "exec",
      "-i",
      "c",
    ]);
    const shell = (spec: HostSpec) =>
      shellArgv(
        spec,
        { container: "c", user: "dev", dir: "/w", label: "r" },
        { tty: false, uid: 1000 },
      );
    assert.deepEqual(shell(thisMachine("podman")).slice(0, 3), [
      "podman",
      "exec",
      "-i",
    ]);
    assert.deepEqual(shell(thisMachine()).slice(0, 3), [
      "docker",
      "exec",
      "-i",
    ]);
  });

  describe("the host spec", () => {
    it("takes `containerEngine: podman` on a host that is this machine, and a spec that does not say it is Docker's", () => {
      assert.equal(thisMachine("podman").containerEngine, "podman");
      assert.equal(thisMachine().containerEngine, undefined);
      assert.equal(machineProvider(thisMachine("podman")).id, "existing");
    });

    it("refuses an engine it does not know, an engine on a server, and an engine on a runtime that has none", () => {
      const raw = (extra: Record<string, unknown>) => {
        const spec = thisMachine() as unknown as Record<string, unknown>;
        return { ...spec, ...extra };
      };
      const refusal = (extra: Record<string, unknown>) => {
        const r = HostSpecSchema.safeParse(raw(extra));
        assert.equal(r.success, false);
        return r.error!.issues.map((i) => i.message).join("\n");
      };
      assert.match(
        refusal({ containerEngine: "rkt" }),
        /one of docker, podman/,
      );
      assert.match(
        refusal({
          containerEngine: "podman",
          machine: { provider: "existing" },
          transport: {
            provider: "ssh",
            ssh: { address: "203.0.113.7", user: "root" },
          },
        }),
        /`containerEngine: podman` is for a host that is this machine \(`transport.provider: local`\): a server reached over `ssh` gets Docker/,
      );
      assert.match(
        refusal({
          containerEngine: "docker",
          runtime: "in-place",
          transport: { provider: "local" },
        }),
        /`containerEngine` is the engine of `runtime: compose`/,
      );
    });

    it("`validate` notes that Podman has not run on real infrastructure here, and says nothing of Docker", () => {
      assert.ok(
        experimentalHostNotes(thisMachine("podman")).includes(
          "`containerEngine: podman` is experimental: built and tested under mocks only, not yet run on real infrastructure (docs/known-limits.md)",
        ),
      );
      assert.doesNotMatch(
        experimentalHostNotes(thisMachine("docker")).join("\n"),
        /containerEngine/,
      );
    });
  });

  describe("what differs, each named", () => {
    const probe = (lines: string[]) => parseEngineFacts(lines.join("\n"));
    const podmanUp = [
      "engine=podman",
      "present=podman",
      "answers=yes",
      "version=4.9.3",
      "rootless=no",
      "compose=yes",
      "provider=docker-compose",
      "port-start=1024",
    ];

    it("reads the facts of a machine, and a fact the probe lacks stays unknown", () => {
      assert.deepEqual(probe(podmanUp), {
        engine: "podman",
        present: ["podman"],
        answers: true,
        version: "4.9.3",
        rootless: false,
        compose: true,
        provider: "docker-compose",
        portStart: 1024,
      });
      assert.deepEqual(probe(["engine=docker", "answers=no"]), {
        engine: "docker",
        present: [],
        answers: false,
      });
      assert.equal(probe(["port-start=unknown"]).portStart, undefined);
    });

    it("the probe script asks the engine the host names, and changes nothing", () => {
      const text = engineProbe("podman");
      assert.ok(
        text.includes("podman info --format '{{.Version.Version}}'"),
        text,
      );
      assert.ok(text.includes("{{.Host.Security.Rootless}}"), text);
      assert.ok(text.includes("podman compose version"), text);
      assert.ok(
        engineProbe("docker").includes(
          "docker info --format '{{.ServerVersion}}'",
        ),
      );
      assert.doesNotMatch(text, /\b(rm|install|apt|systemctl|sysctl -w)\b/);
    });

    it("a machine with the other engine is told to name it, not switched to it", () => {
      assert.deepEqual(
        engineProblems(probe(["engine=podman", "present=docker"]), {
          ports: [],
        }),
        [
          "this machine has `docker` and no `podman`: set `containerEngine: docker` in the host spec, or install Podman",
        ],
      );
      assert.match(
        engineProblems(probe(["engine=docker"]), { ports: [] })[0]!,
        /^no `docker` command on this machine: install Docker/,
      );
    });

    it("no answer, an old release and a missing compose provider are each refused with their reason", () => {
      assert.match(
        engineProblems(
          probe(["engine=podman", "present=podman", "answers=no"]),
          {
            ports: [],
          },
        )[0]!,
        /`podman info` fails.*\/etc\/subuid/,
      );
      assert.deepEqual(
        engineProblems(
          probe(podmanUp.map((l) => l.replace("4.9.3", "4.3.1"))),
          { ports: [] },
        ),
        [
          "Podman 4.3.1 is older than 4.9, the oldest this release was run with: update it",
        ],
      );
      assert.match(
        engineProblems(
          probe(podmanUp.map((l) => l.replace("compose=yes", "compose=no"))),
          { ports: [] },
        )[0]!,
        /`podman compose` runs no `docker-compose`/,
      );
      assert.deepEqual(engineProblems(probe(podmanUp), { ports: [80] }), []);
    });

    it("a rootless engine cannot publish a port below 1024 unless the kernel allows it", () => {
      const rootless = podmanUp.map((l) =>
        l.replace("rootless=no", "rootless=yes"),
      );
      const [problem] = engineProblems(probe(rootless), { ports: [80] });
      assert.ok(
        problem?.includes(
          "a rootless Podman publishes port 80 only when the kernel allows it",
        ),
        problem,
      );
      assert.ok(
        problem?.includes("net.ipv4.ip_unprivileged_port_start` is 1024"),
        problem,
      );
      assert.ok(
        problem?.includes("sysctl net.ipv4.ip_unprivileged_port_start=80"),
        problem,
      );
      assert.ok(problem?.includes("`transport.local.port`"), problem);
      assert.deepEqual(engineProblems(probe(rootless), { ports: [8080] }), []);
      assert.deepEqual(
        engineProblems(
          probe(
            rootless.map((l) => l.replace("port-start=1024", "port-start=0")),
          ),
          { ports: [80, 443] },
        ),
        [],
      );
      // Rootful has no such limit.
      assert.deepEqual(engineProblems(probe(podmanUp), { ports: [80] }), []);
    });

    it("`podman compose` with docker-compose needs Podman's API socket, and the probe says whether it listens", () => {
      const facts = probe([
        ...podmanUp,
        "socket=no",
        "provider=docker-compose",
      ]);
      assertParts(facts, {
        socket: false,
        provider: "docker-compose",
      });
      const got = engineProblems(facts, { ports: [] });
      assert.equal(got.length, 1);
      assert.ok(
        got[0]!.includes("`systemctl --user enable --now podman.socket`"),
        got[0]!,
      );
      // A listening socket needs nothing.
      assert.deepEqual(
        engineProblems({ ...facts, socket: true }, { ports: [] }),
        [],
      );
      assert.ok(
        engineProbe("podman").includes("{{.Host.RemoteSocket.Exists}}"),
      );
      assert.ok(!engineProbe("docker").includes("RemoteSocket"));
    });

    it("the templates Podman answers differently: a label by inspect, a network's members by ps, the gateway of the `podman` network, no daemon that remaps ids", () => {
      assert.ok(
        defaultGatewayProbe("docker").includes(
          "docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'",
        ),
      );
      assert.ok(
        defaultGatewayProbe("podman").includes(
          "docker network inspect podman --format '{{range .Subnets}}{{.Gateway}}{{end}}'",
        ),
      );
      assert.ok(usernsProbe("docker").includes("{{.SecurityOptions}}"));
      assert.equal(usernsProbe("podman"), "echo off");
      // None of the three that Podman has no field for is in a script Podman runs.
      const text = scripts("podman");
      assert.ok(!text.includes("{{.Label "), text);
      assert.ok(!text.includes("{{.Containers}}"), text);
      assert.ok(!text.includes(".SecurityOptions"), text);
      assert.ok(!text.includes("network inspect bridge"), text);
    });

    it("`podman-compose` is refused, not run on a guess: it names containers `<project>_<service>_1`, and the engine looks up `<project>-<service>-1`", () => {
      const withProvider = (provider: string) =>
        probe(podmanUp.map((l) => l.replace("docker-compose", provider)));
      const [problem, ...rest] = engineProblems(
        withProvider("podman-compose"),
        {
          ports: [],
        },
      );
      assert.deepEqual(rest, []);
      assert.ok(problem?.includes("runs `podman-compose`"), problem);
      assert.ok(problem?.includes("`<project>_<service>_1`"), problem);
      assert.ok(problem?.includes("install `docker-compose`"), problem);
      // Compose with no provider on the path at all is the same refusal, said without a name.
      assert.ok(
        engineProblems(
          probe(podmanUp.filter((l) => !l.startsWith("provider="))),
          { ports: [] },
        )[0]?.includes("runs no `docker-compose`"),
      );
      // Docker's own plugin names its containers the way the engine looks them up.
      assert.deepEqual(
        engineProblems(
          probe([
            "engine=docker",
            "present=docker",
            "answers=yes",
            "compose=yes",
          ]),
          {
            ports: [],
          },
        ),
        [],
      );
    });

    it("host up and host converge read the facts through the converge's own transport and refuse with every reason before creating anything", async () => {
      const fits = (
        out: string[],
        engine: "docker" | "podman" = "podman",
        port?: number,
      ) => {
        const ran: string[] = [];
        const spec = {
          id: "local",
          containerEngine: engine,
          transport: {
            provider: "local",
            ...(port ? { local: { port } } : {}),
          },
        };
        return {
          ran,
          result: assertEngineFits(spec, async (script) => {
            ran.push(script);
            return out.join("\n");
          }),
        };
      };
      const ok = fits(podmanUp);
      assert.equal(await ok.result, undefined);
      assert.deepEqual(ok.ran, [engineProbe("podman")]);
      // Rootless on a kernel that keeps port 80 for root, and podman-compose: both reasons, nothing created.
      const bad = fits(
        podmanUp
          .map((l) => l.replace("rootless=no", "rootless=yes"))
          .map((l) => l.replace("docker-compose", "podman-compose")),
      );
      await assert.rejects(bad.result, {
        message:
          /host local: this machine's Podman cannot run the host: .*podman-compose.*; a rootless Podman publishes port 80/,
      });
      // A moved port is not stopped by the sysctl.
      assert.equal(
        await fits(
          podmanUp.map((l) => l.replace("rootless=no", "rootless=yes")),
          "podman",
          8080,
        ).result,
        undefined,
      );
      // No answer at all is the first reason, as for Docker.
      await assert.rejects(fits(["engine=docker"], "docker").result, {
        message: /no `docker` command on this machine/,
      });
    });

    it("the host publishes the web port of a machine it runs on, 80 unless moved", () => {
      assert.deepEqual(publishedPorts(thisMachine()), [80]);
      assert.deepEqual(
        publishedPorts({
          transport: { provider: "local", local: { port: 8080 } },
        }),
        [8080],
      );
      assert.deepEqual(publishedPorts({ transport: { provider: "ssh" } }), []);
    });

    it("sysbox is Docker's: a pod that asks for inner Docker runs without it under Podman, with the reason", () => {
      assert.equal(sysboxRefusal("docker"), undefined);
      assert.equal(
        sysboxRefusal("podman"),
        "sysbox is not available under Podman: a repository's inner Docker needs a host whose containerEngine is docker",
      );
      const manifest = {
        features: { innerDocker: true },
        repo: { name: "acme/app" },
      } as Parameters<typeof chooseRuntime>[0];
      const log: string[] = [];
      assert.equal(
        chooseRuntime(manifest, '{"sysbox-runc":{}}', (l) => log.push(l), {
          engine: "podman",
        }),
        undefined,
      );
      assert.deepEqual(log, [
        "::warning::features.innerDocker is on in acme/app but sysbox is not available under Podman: a repository's inner Docker needs a host whose containerEngine is docker; running under the engine's own runtime, the inner Docker daemon will not start",
      ]);
      assert.equal(
        chooseRuntime(manifest, '{"sysbox-runc":{}}', () => {}, {
          engine: "docker",
        }),
        "sysbox-runc",
      );
    });

    it("the free-disk probe asks each engine for its own storage root", () => {
      assert.ok(diskFreeProbe("docker").includes("{{.DockerRootDir}}"));
      assert.ok(diskFreeProbe("docker").includes("/var/lib/docker"));
      assert.ok(diskFreeProbe("podman").includes("{{.Store.GraphRoot}}"));
      assert.ok(
        diskFreeProbe("podman").includes("/var/lib/containers/storage"),
      );
      assert.equal(diskFreeProbe(), diskFreeProbe("docker"));
    });
  });
});
