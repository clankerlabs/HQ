import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import YAML from "yaml";
import { run, type Io } from "../src/cli.js";
import { loadHostSpec } from "../src/host/engine.js";
import { renderGatewaySection } from "../src/host/converge.js";
import {
  gatewayEnv,
  gatewaySecretFiles,
  renderGatewayCompose,
  renderGatewayEnvFile,
  renderGatewayRoute,
} from "../src/host/gateway.js";
import { readHostFiles } from "../src/host/files.js";
import type { OpenStackArgs, StackHandle } from "../src/host/engine.js";
import {
  engineRevision,
  hostImages,
  machineImages,
} from "../src/host/images.js";
import { hostGatewayImage, REPLICA } from "../src/replica.js";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../src/schema/host.js";
import type { SshTarget } from "../src/transport/ssh.js";
import { isMachineImage, registryHost } from "../src/schema/safe.js";
import { freshSpec, REPO_ROOT } from "./helpers/specs.js";
import { hermeticStateEnv } from "./helpers/state-env.js";

/** The folders every stage of this file keeps its state in: its own, gone when the file ends. */
const STATE_ENV = hermeticStateEnv();

/**
 * Images built on the machine (`hq host images`): a host that names its images under `localhost/`
 * runs what was built there, and nothing is pulled for them. The acceptance: the build script, the
 * refusals around it, the pull policy of every compose file that names such an image, and the
 * gateway's rollout checking the image is there instead of pulling it.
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

const issues = (input: Record<string, unknown>) =>
  (HostSpecSchema.safeParse(input).error?.issues ?? []).map(
    (i) => `${i.path.join(".")}: ${i.message}`,
  );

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
      hostConfig: async () => undefined,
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
          return handle(args.stackName);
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
    expect(registryHost("localhost/hq/factory-base:3")).toBe("localhost");
    expect(isMachineImage("localhost/hq/factory-base:3")).toBe(true);
    expect(isMachineImage("localhost:5000/hq/factory-base:3")).toBe(false);
    expect(isMachineImage("ghcr.io/acme/factory-base:3")).toBe(false);
    expect(registryHost("library/node:22")).toBe("docker.io");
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
      state: { provider: "orchestrator", orchestrator: { backend: "file" } },
      image: { namespace: "localhost/hq" },
    };
    expect(issues(server)).toContainEqual(
      expect.stringMatching(
        /^image\.namespace: .*only a host that is that machine can run it/,
      ),
    );
    expect(
      issues({
        ...server,
        machine: { provider: "existing" },
        runtime: "compose",
        transport: { provider: "local" },
        access: { provider: "none" },
        image: {
          namespace: "localhost/hq",
          pull: { tokenFrom: "secret:REGISTRY_TOKEN" },
        },
      }),
    ).toContainEqual(expect.stringMatching(/^image\.pull: .*never pulled/));
  });
});

describe("hq host images", () => {
  it("builds the base image, and the gateway's when the host runs one", () => {
    const base = `localhost/hq/factory-base:${REPLICA.baseImageFloat}`;
    expect(machineImages(thisMachine())).toEqual([
      { ref: base, dockerfile: "images/base/Dockerfile" },
    ]);
    const withGateway = {
      ...thisMachine(),
      gateway: { host: "gw.local.example", imageTag: "v1.2.3" },
    } as HostSpec;
    expect(machineImages(withGateway)).toEqual([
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
    expect(machineImages(remote)).toHaveLength(1);
  });

  it("names a Dockerfile that exists in the engine for every image", () => {
    for (const i of machineImages(thisMachine()))
      expect(fs.existsSync(path.join(REPO_ROOT, i.dockerfile))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/gateway/Dockerfile"))).toBe(
      true,
    );
  });

  it("the landing's docker tab says as many images as its own first command makes `host images` build", async () => {
    // The tab of apps/hqrepo, its note and its comments: what a visitor reads before running the commands.
    const page = fs.readFileSync(
      path.join(REPO_ROOT, "apps/hqrepo/src/HqRepo.tsx"),
      "utf8",
    );
    const tab = page.match(
      /id: "docker",\s*label: "[^"]+",\s*note: "([^"]+)",\s*steps: \[([\s\S]*?)\n {4}\],/,
    );
    expect(tab).not.toBeNull();
    const [, note, steps] = tab!;
    const commands = [...steps!.matchAll(/command: "([^"]+)"/g)].map(
      (m) => m[1]!,
    );
    const init = commands[0]!;
    expect(init).toMatch(/^pnpm hq init host /);
    // Run that command as written, then ask the engine what `host images` builds for the spec it wrote.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "hqrepo-tab-"));
    const io: Io = {
      out: () => {},
      err: () => {},
      env: { FACTORY_ROOT: repo } as NodeJS.ProcessEnv,
    };
    expect(await run(init.replace(/^pnpm hq /, "").split(" "), io)).toBe(0);
    // `--profile docker` without `--id` writes the host `local`.
    const id = init.match(/--id (\S+)/)?.[1] ?? "local";
    const n = machineImages(loadHostSpec(id, path.join(repo, ".hq"))).length;
    expect(commands).toContain(`pnpm hq host images --host ${id}`);
    const words = [
      note!,
      ...[...steps!.matchAll(/comment: "([^"]+)"/g)].map((m) => m[1]!),
    ].join("\n");
    const counts = ["", "one", "two", "three"];
    if (n === 1) expect(words).not.toMatch(/\bimages\b/);
    else {
      expect(words).toContain(`${counts[n]} images`);
      for (const [, said] of words.matchAll(/\b(one|two|three) images\b/g))
        expect(said).toBe(counts[n]);
    }
  });

  it("is the host's images stage, built from the engine checkout and pushed nowhere", async () => {
    const rec = recordingAutomation();
    const built = await hostImages(thisMachine(), {
      ...rec.deps,
      engineRoot: "/src/engine",
      revision: () => "0123abc",
    });
    expect(built).toEqual([machineImages(thisMachine())[0]!.ref]);
    expect(rec.opened).toHaveLength(1);
    const { entry, stackName } = rec.opened[0]!;
    expect(stackName).toMatch(/\/local-images$/);
    expect(entry.stage).toBe("local-images");
    expect(entry.exportName).toBe("orchestratorImages");
    expect(entry.providerKeys).toEqual(["docker", "command"]);
    expect(entry.input).toEqual({
      context: "/src/engine",
      revision: "0123abc",
      images: machineImages(thisMachine()),
      args: {},
      egress: { proxy: false, machineNetwork: false },
    });
    // A new stage has nothing to read back.
    expect(rec.ops).toEqual(["export", "preview", "up"]);
  });

  it("reads the machine back first: an image the converge pruned is built again, one still there is not", async () => {
    const ref = machineImages(thisMachine())[0]!.ref;
    const lost = recordingAutomation({ held: ref, lost: true });
    await hostImages(thisMachine(), { ...lost.deps, revision: () => "r" });
    expect(lost.ops).toEqual(["export", "refresh", "preview", "up"]);
    const kept = recordingAutomation({ held: ref });
    await hostImages(thisMachine(), { ...kept.deps, revision: () => "r" });
    expect(kept.ops).toEqual(["export", "refresh", "preview"]);
  });

  it("builds on a Podman machine with the script, bound to podman, and opens no stage", async () => {
    const rec = recordingAutomation();
    const ran: { target: SshTarget; script: string }[] = [];
    const refs = await hostImages(thisMachine({ containerEngine: "podman" }), {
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
    expect(refs).toEqual(machineImages(thisMachine()).map((i) => i.ref));
    expect(rec.opened).toHaveLength(0);
    expect(ran).toHaveLength(1);
    expect(ran[0]!.target.containerEngine).toBe("podman");
    expect(ran[0]!.script).toContain("docker build");
  });

  it("labels each image with the engine's commit, as the release does", () => {
    for (const f of ["images/base/Dockerfile", "apps/gateway/Dockerfile"]) {
      const text = fs.readFileSync(path.join(REPO_ROOT, f), "utf8");
      expect(text).toMatch(
        /^ARG REVISION\nLABEL org\.opencontainers\.image\.revision=\$REVISION\n$/m,
      );
    }
    // The revision is read from a checkout this test makes, so it holds wherever the engine is unpacked
    // (the public copy is not a git checkout).
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "hq-revision-"));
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
      expect(engineRevision(checkout)).toMatch(/^[0-9a-f]{40}$/);
      expect(engineRevision(checkout)).toBe(git("rev-parse", "HEAD"));
      expect(engineRevision(path.join(checkout, "nothing-here"))).toBe(
        "unknown",
      );
    } finally {
      fs.rmSync(checkout, { recursive: true, force: true });
    }
    expect(engineRevision("/nonexistent-hq-test")).toBe("unknown");
  });

  it("carries the revision it is given into the images' build input, whatever the checkout", async () => {
    const rec = recordingAutomation();
    await hostImages(thisMachine(), {
      ...rec.deps,
      engineRoot: "/not/a/git/checkout",
      revision: (root) => `rev-of:${root}`,
    });
    expect((rec.opened[0]!.entry.input as { revision: string }).revision).toBe(
      "rev-of:/not/a/git/checkout",
    );
  });

  it("refuses a host whose images come from a registry", async () => {
    const rec = recordingAutomation();
    await expect(
      hostImages(
        thisMachine({
          image: { namespace: "ghcr.io/acme", signedBy: "acme/hq@main" },
        }),
        rec.deps,
      ),
    ).rejects.toThrow(/come from ghcr\.io, so your image pipeline builds them/);
    expect(rec.opened).toHaveLength(0);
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
    expect(YAML.parse(machine).services.gateway.pull_policy).toBe("never");
    expect(YAML.parse(registry).services.gateway.pull_policy).toBeUndefined();
    expect(machine).toContain(`image: ${image}:`);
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
    expect(s).not.toMatch(/compose .* pull/);
    expect(s).toContain("docker image inspect");
    expect(s).toContain(
      "the image is not on this machine (build it with hq host images --host",
    );
  });
});
