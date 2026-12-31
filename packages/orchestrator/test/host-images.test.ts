import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import { tempDir } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import { loadHostSpec } from "../src/host/spec-file.ts";
import { renderGatewaySection } from "../src/host/converge.ts";
import {
  gatewayEnv,
  gatewaySecretFiles,
  renderGatewayCompose,
  renderGatewayEnvFile,
  renderGatewayRoute,
} from "../src/host/gateway.ts";
import { readHostFiles } from "../src/host/files.ts";
import type { OpenStackArgs, StackHandle } from "../src/host/deps.ts";
import {
  engineRevision,
  hostImages,
  machineImages,
} from "../src/host/images.ts";
import { hostGatewayImage, REPLICA } from "../src/replica/replica.ts";
import { type HostSpec } from "../src/schema/host.ts";
import type { SshTarget } from "../src/transport/ssh.ts";
import { isMachineImage, registryHost } from "../src/schema/safe.ts";
import {
  freshSpec,
  REPO_ROOT,
  localHost,
  hostIssues,
} from "./helpers/specs.ts";
import { hermeticStateEnv } from "./helpers/state-env.ts";

/** The folders every stage of this file keeps its state in: its own, gone when the file ends. */
const STATE_ENV = hermeticStateEnv();

/**
 * An automation that records each stage it opens and what it does there. With `held`, the stage holds
 * that image already: its preview is empty until a refresh finds the machine lost it (`lost`).
 */
function recordingAutomation(opts: { held?: string; lost?: boolean } = {}) {
  const opened: OpenStackArgs[] = [];
  const ups: string[] = [];
  const ops: string[] = [];
  const handle = (name: string): StackHandle => {
    let readBack = false;
    return {
      preview: async () => {
        ops.push("preview");
        const missing = !opts.held || (readBack && opts.lost === true);
        return {
          steps: missing
            ? [["create", "docker:index/image:Image", `urn:x::${name}`]]
            : [],
          summary: {},
        };
      },
      up: async () => {
        ops.push("up");
        ups.push(name);
        return {};
      },
      refresh: async () => {
        ops.push("refresh");
        readBack = true;
      },
      destroy: async () => ({ steps: [] }),
      outputs: async () => ({}),
      export: async () => {
        ops.push("export");
        return {
          resources: opts.held
            ? [
                {
                  type: "docker:index/image:Image",
                  urn: `urn:x::${opts.held}`,
                },
              ]
            : [],
        };
      },
    };
  };
  return {
    opened,
    ups,
    ops,
    deps: {
      // A build with no proxy and no CA is the stage: no script runs on the machine.
      ssh: {
        run: async () => {
          throw new Error("a stage build runs no script");
        },
        waitReady: async () => {},
      },
      automation: {
        open: async (args: OpenStackArgs) => {
          opened.push(args);
          return handle(`${args.entry.app}/${args.entry.stage}`);
        },
      },
      env: { ...STATE_ENV },
      fetch: async () => {
        throw new Error("no network in this test");
      },
      log: () => {},
    },
  };
}

describe("an image under localhost/", () => {
  it("is a registry of its own to Docker, and a port makes it an ordinary registry", () => {
    assert.equal(registryHost("localhost/hq/factory-base:5"), "localhost");
    assert.equal(isMachineImage("localhost/hq/factory-base:5"), true);
    assert.equal(isMachineImage("localhost:5000/hq/factory-base:5"), false);
    assert.equal(isMachineImage("ghcr.io/acme/factory-base:5"), false);
    assert.equal(registryHost("library/node:22"), "docker.io");
  });

  it("belongs to a host that is the machine, with no pull token", () => {
    const server = {
      id: "s",
      namePrefix: "s",
      machine: { provider: "existing", firewall: { ssh: true } },
      runtime: "compose",
      transport: { provider: "ssh", ssh: { address: "203.0.113.7" } },
      ingress: { provider: "none" },
      access: { provider: "none" },
      secrets: { provider: "orchestrator" },
      state: { backend: "file" },
      image: { namespace: "localhost/hq" },
    };
    assert.ok(
      hostIssues(server).some((x) =>
        /^image\.namespace: .*only a host that is that machine can run it/.test(
          x,
        ),
      ),
    );
    assert.ok(
      hostIssues({
        ...server,
        machine: { provider: "existing" },
        runtime: "compose",
        transport: { provider: "local" },
        access: { provider: "none" },
        image: {
          namespace: "localhost/hq",
          pull: { tokenFrom: "secret:REGISTRY_TOKEN" },
        },
      }).some((x) => /^image\.pull: .*never pulled/.test(x)),
    );
  });
});

describe("hq host images", () => {
  it("builds the base image, and the gateway's when the host runs one", () => {
    const base = `localhost/hq/factory-base:${REPLICA.baseImageFloat}`;
    assert.deepEqual(machineImages(localHost()), [
      { ref: base, dockerfile: "images/base/Dockerfile" },
    ]);
    const withGateway = {
      ...localHost(),
      gateway: { host: "gw.local.example", imageTag: "v1.2.3" },
    } as HostSpec;
    assert.deepEqual(machineImages(withGateway), [
      { ref: base, dockerfile: "images/base/Dockerfile" },
      {
        ref: "localhost/hq/factory-gateway:v1.2.3",
        dockerfile: "apps/gateway/Dockerfile",
      },
    ]);
    const remote = {
      ...withGateway,
      gateway: { ...withGateway.gateway!, remote: true },
    } as HostSpec;
    assert.equal(machineImages(remote).length, 1);
  });

  it("names a Dockerfile that exists in the engine for every image", () => {
    for (const i of machineImages(localHost()))
      assert.equal(fs.existsSync(path.join(REPO_ROOT, i.dockerfile)), true);
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, "apps/gateway/Dockerfile")),
      true,
    );
  });

  it("the landing's docker tab says as many images as its own first command makes `host images` build", async () => {
    // The tab of apps/hqrepo, its note and its comments: what a visitor reads before running the commands.
    const page = fs.readFileSync(
      path.join(REPO_ROOT, "apps/hqrepo/src/page/hq-repo.tsx"),
      "utf8",
    );
    const tab = page.match(
      /id: "docker",\s*label: "[^"]+",\s*note: "([^"]+)",\s*steps: \[([\s\S]*?)\n {4}\],/,
    );
    assert.notEqual(tab, null);
    const [, note, steps] = tab!;
    const commands = [...steps!.matchAll(/command: "([^"]+)"/g)].map(
      (m) => m[1]!,
    );
    const init = commands[0]!;
    assert.match(init, /^hq init host /);
    // Run that command as written, then ask the engine what `host images` builds for the spec it wrote.
    const repo = tempDir("hqrepo-tab-");
    const io: Io = {
      out: () => {},
      err: () => {},
      env: { FACTORY_ROOT: repo } as NodeJS.ProcessEnv,
    };
    assert.equal(await run(init.replace(/^hq /, "").split(" "), io), 0);
    // `--profile docker` without `--id` writes the host `local`.
    const id = init.match(/--id (\S+)/)?.[1] ?? "local";
    const n = machineImages(loadHostSpec(id, path.join(repo, ".hq"))).length;
    assert.ok(commands.includes(`hq host images --host ${id}`));
    const words = [
      note!,
      ...[...steps!.matchAll(/comment: "([^"]+)"/g)].map((m) => m[1]!),
    ].join("\n");
    const counts = ["", "one", "two", "three"];
    if (n === 1) assert.doesNotMatch(words, /\bimages\b/);
    else {
      assert.ok(words.includes(`${counts[n]} images`), words);
      for (const [, said] of words.matchAll(/\b(one|two|three) images\b/g))
        assert.equal(said, counts[n]);
    }
  });

  it("is the host's images stage, built from the engine checkout and pushed nowhere", async () => {
    const rec = recordingAutomation();
    const built = await hostImages(localHost(), {
      ...rec.deps,
      engineRoot: "/src/engine",
      revision: () => "0123abc",
    });
    assert.deepEqual(built, [machineImages(localHost())[0]!.ref]);
    assert.equal(rec.opened.length, 1);
    const { entry } = rec.opened[0]!;
    assert.equal(entry.stage, "local-images");
    assert.equal(entry.exportName, "orchestratorImages");
    assert.deepEqual(entry.input, {
      context: "/src/engine",
      revision: "0123abc",
      images: machineImages(localHost()),
      args: {},
      egress: { proxy: false, machineNetwork: false },
    });
    // A new stage has nothing to read back.
    assert.deepEqual(rec.ops, ["export", "preview", "up"]);
  });

  it("reads the machine back first: an image the converge pruned is built again, one still there is not", async () => {
    const ref = machineImages(localHost())[0]!.ref;
    const lost = recordingAutomation({ held: ref, lost: true });
    await hostImages(localHost(), { ...lost.deps, revision: () => "r" });
    assert.deepEqual(lost.ops, ["export", "refresh", "preview", "up"]);
    const kept = recordingAutomation({ held: ref });
    await hostImages(localHost(), { ...kept.deps, revision: () => "r" });
    assert.deepEqual(kept.ops, ["export", "refresh", "preview"]);
  });

  it("builds on a Podman machine with the script, bound to podman, and opens no stage", async () => {
    const rec = recordingAutomation();
    const ran: { target: SshTarget; script: string }[] = [];
    const refs = await hostImages(localHost({ containerEngine: "podman" }), {
      ...rec.deps,
      ssh: {
        run: async (target, script) => {
          ran.push({ target, script });
          return "";
        },
        waitReady: async () => {},
      },
      engineRoot: "/src/engine",
    });
    assert.deepEqual(
      refs,
      machineImages(localHost()).map((i) => i.ref),
    );
    assert.equal(rec.opened.length, 0);
    assert.equal(ran.length, 1);
    assert.equal(ran[0]!.target.containerEngine, "podman");
    assert.ok(ran[0]!.script.includes("docker build"));
  });

  it("labels each image with the engine's commit, as the release does", () => {
    for (const f of ["images/base/Dockerfile", "apps/gateway/Dockerfile"]) {
      const text = fs.readFileSync(path.join(REPO_ROOT, f), "utf8");
      assert.match(
        text,
        /^ARG REVISION\nLABEL org\.opencontainers\.image\.revision=\$REVISION\n$/m,
      );
    }
    // The revision is read from a checkout this test makes, so it holds wherever the engine is unpacked
    // (the public copy is not a git checkout).
    const checkout = tempDir("hq-revision-");
    try {
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.test",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
            ...args,
          ],
          {
            cwd: checkout,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        ).trim();
      git("init", "--quiet");
      git("commit", "--quiet", "--allow-empty", "--message", "one commit");
      assert.match(engineRevision(checkout), /^[0-9a-f]{40}$/);
      assert.equal(engineRevision(checkout), git("rev-parse", "HEAD"));
      assert.equal(
        engineRevision(path.join(checkout, "nothing-here")),
        "unknown",
      );
    } finally {
      fs.rmSync(checkout, { recursive: true, force: true });
    }
    assert.equal(engineRevision("/nonexistent-hq-test"), "unknown");
  });

  it("carries the revision it is given into the images' build input, whatever the checkout", async () => {
    const rec = recordingAutomation();
    await hostImages(localHost(), {
      ...rec.deps,
      engineRoot: "/not/a/git/checkout",
      revision: (root) => `rev-of:${root}`,
    });
    assert.equal(
      (rec.opened[0]!.entry.input as { revision: string }).revision,
      "rev-of:/not/a/git/checkout",
    );
  });

  it("refuses a host whose images come from a registry", async () => {
    const rec = recordingAutomation();
    await assert.rejects(
      hostImages(
        localHost({
          image: { namespace: "ghcr.io/acme", signedBy: "acme/hq@main" },
        }),
        rec.deps,
      ),
      { message: /come from ghcr\.io, so your image pipeline builds them/ },
    );
    assert.equal(rec.opened.length, 0);
  });
});

describe("the gateway of a host whose images are built on it", () => {
  const FILES = readHostFiles(REPO_ROOT);
  const fresh = freshSpec();
  const parsed = freshSpec({
    gateway: { host: `gw.${fresh.dns.zones[0]}`, imageTag: "v1.0.0" },
  } as never);
  // The schema keeps such an image to a host that is the machine; the section is read on its own.
  const spec = { ...parsed, image: { namespace: "localhost/hq" } } as HostSpec;
  const image = hostGatewayImage(spec);

  it("says never to pull it in the compose file, and nothing else changes", () => {
    const machine = renderGatewayCompose(FILES.gatewayCompose, image);
    const registry = renderGatewayCompose(
      FILES.gatewayCompose,
      "ghcr.io/acme/factory-gateway",
    );
    assert.equal(YAML.parse(machine).services.gateway.pull_policy, "never");
    assert.equal(YAML.parse(registry).services.gateway.pull_policy, undefined);
    assert.ok(machine.includes(`image: ${image}:`), machine);
  });

  it("checks the image is on the machine instead of pulling it", () => {
    const env = gatewayEnv(
      spec,
      {
        gatewayBridgeSecret: "broker-key-0123456789abcdef0123456789",
        gatewayAppId: "1234567",
        gatewayAppPrivateKey:
          "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n",
        gatewayGithubClientId: "Iv1.client-id",
      },
      ["acme/app"],
    );
    const s = renderGatewaySection({
      spec,
      compose: renderGatewayCompose(FILES.gatewayCompose, image),
      secretFiles: gatewaySecretFiles(env),
      route: renderGatewayRoute(spec, FILES.gatewayRoute),
      envFile: renderGatewayEnvFile(env),
    });
    assert.doesNotMatch(s, /compose .* pull/);
    assert.ok(s.includes("docker image inspect"), s);
    assert.ok(
      s.includes(
        "the image is not on this machine (build it with hq host images --host",
      ),
      s,
    );
  });
});
