import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import { renderGatewaySection } from "../src/host/converge.js";
import {
  gatewayEnv,
  gatewaySecretFiles,
  renderGatewayCompose,
  renderGatewayEnvFile,
  renderGatewayRoute,
} from "../src/host/gateway.js";
import { readHostFiles } from "../src/host/files.js";
import {
  hostImages,
  machineImages,
  renderMachineImageBuild,
} from "../src/host/images.js";
import type { SshRunner, SshTarget } from "../src/host/ssh.js";
import { hostGatewayImage, REPLICA } from "../src/replica.js";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../src/schema/host.js";
import { isMachineImage, registryHost } from "../src/schema/safe.js";
import { freshSpec, REPO_ROOT } from "./helpers/specs.js";

/**
 * Images built on the machine (`hq host images`): a host that names its images under `localhost/`
 * runs what was built there, and nothing is pulled for them. The acceptance: the build script, the
 * refusals around it, the pull policy of every compose file that names such an image, and the
 * gateway's rollout checking the image is there instead of pulling it.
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

const issues = (input: Record<string, unknown>) =>
  (HostSpecSchema.safeParse(input).error?.issues ?? []).map(
    (i) => `${i.path.join(".")}: ${i.message}`,
  );

function recordingRunner(): SshRunner & {
  calls: { target: SshTarget; script: string }[];
} {
  const calls: { target: SshTarget; script: string }[] = [];
  return {
    calls,
    async run(target, script) {
      calls.push({ target, script });
      return "";
    },
    async waitReady() {},
  };
}

describe("an image under localhost/", () => {
  it("is a registry of its own to Docker, and a port makes it an ordinary registry", () => {
    expect(registryHost("localhost/hq/factory-base:1")).toBe("localhost");
    expect(isMachineImage("localhost/hq/factory-base:1")).toBe(true);
    expect(isMachineImage("localhost:5000/hq/factory-base:1")).toBe(false);
    expect(isMachineImage("ghcr.io/acme/factory-base:1")).toBe(false);
    expect(registryHost("library/node:22")).toBe("docker.io");
  });

  it("belongs to a host that is the machine, with no pull token", () => {
    const server = {
      id: "s",
      namePrefix: "s",
      compute: {
        provider: "existing-host",
        existingHost: { address: "203.0.113.7" },
        firewall: { ssh: true },
      },
      ingress: { provider: "none" },
      access: { provider: "ssh-direct" },
      secrets: { provider: "orchestrator" },
      state: { provider: "orchestrator", orchestrator: { backend: "local" } },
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
        compute: { provider: "local" },
        access: { provider: "local" },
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
    expect(machineImages(here())).toEqual([
      { ref: base, dockerfile: "images/base/Dockerfile" },
    ]);
    const withGateway = {
      ...here(),
      gateway: { host: "gw.here.example", imageTag: "v1.2.3" },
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

  it("is one script that builds from the engine checkout and pushes nothing", () => {
    const script = renderMachineImageBuild(
      [
        {
          ref: "localhost/hq/factory-base:1",
          dockerfile: "images/base/Dockerfile",
        },
        {
          ref: "localhost/hq/factory-gateway:v1.2.3",
          dockerfile: "apps/gateway/Dockerfile",
        },
      ],
      "/src/engine",
    );
    expect(script).toMatch(/^cd '\/src\/engine'$/m);
    expect(script).toContain(
      "docker build --file 'images/base/Dockerfile' --tag 'localhost/hq/factory-base:1'",
    );
    expect(script).toContain(
      "docker build --file 'apps/gateway/Dockerfile' --tag 'localhost/hq/factory-gateway:v1.2.3'",
    );
    expect(script).not.toMatch(/docker (push|pull|login)/);
    const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect(r.status).toBe(0);
  });

  it("names a Dockerfile that exists in the engine for every image", () => {
    for (const i of machineImages(here()))
      expect(fs.existsSync(path.join(REPO_ROOT, i.dockerfile))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/gateway/Dockerfile"))).toBe(
      true,
    );
  });

  it("runs on this machine, with no ssh", async () => {
    const ssh = recordingRunner();
    const built = await hostImages(here(), {
      ssh,
      log: () => {},
      engineRoot: "/src/engine",
    });
    expect(built).toEqual([machineImages(here())[0]!.ref]);
    expect(ssh.calls).toHaveLength(1);
    expect(ssh.calls[0]!.target).toMatchObject({
      host: "localhost",
      transport: "local",
      privateKey: "",
    });
  });

  it("refuses a host whose images come from a registry", async () => {
    const ssh = recordingRunner();
    await expect(
      hostImages(here({ image: { namespace: "ghcr.io/acme" } }), {
        ssh,
        log: () => {},
      }),
    ).rejects.toThrow(/come from ghcr\.io, so your image pipeline builds them/);
    expect(ssh.calls).toHaveLength(0);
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
