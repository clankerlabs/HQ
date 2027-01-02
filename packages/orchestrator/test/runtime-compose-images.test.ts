import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { assertParts } from "@clankerlabs/common/testing";
import { runProgram } from "./helpers/pulumi-monitor.ts";
import { declareMachineImages } from "../src/runtime/compose/images.ts";
import { installMocks } from "./helpers/host-pulumi-mock.ts";

/**
 * THE IMAGES STAGE UNDER PULUMI'S MOCKS: what `host images` declares. An image is a Docker image resource
 * (built from the engine checkout, pushed nowhere, kept on the machine when the stage goes). Behind the
 * machine's proxy the build gets it as the standard build arguments, the address as a secret; behind its
 * CA, the one thing a declared image cannot carry, the build is the script run as a command.
 */
before(() => installMocks());

/** The value of a mocked input, secrets unwrapped (Pulumi's marker is a key beside `value`). */
const plain = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(plain)
    : v && typeof v === "object"
      ? "value" in v
        ? plain((v as { value: unknown }).value)
        : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
      : v;

const IMAGES = [
  { ref: "localhost/hq/factory-base:6", dockerfile: "images/base/Dockerfile" },
];
const input = {
  context: "/src/engine",
  revision: "0123abc",
  images: IMAGES,
};

describe("the images stage", () => {
  it("declares one image resource per image, kept on the machine and pushed nowhere", async () => {
    const { run } = await runProgram(async () => ({
      images: declareMachineImages(input),
    }));
    const image = run.byName("localhost-hq-factory-base-6");
    assert.equal(image.type, "docker:index/image:Image");
    assert.equal(image.retainOnDelete, true);
    assertParts(image.inputs, {
      imageName: "localhost/hq/factory-base:6",
      skipPush: true,
      build: {
        context: "/src/engine",
        dockerfile: "/src/engine/images/base/Dockerfile",
        args: { REVISION: "0123abc" },
      },
    });
    assert.ok(
      !run.resources.map((r) => r.type).includes("command:local:Command"),
    );
  });

  it("passes where the pinned base is pulled from as a build argument", async () => {
    const { run } = await runProgram(async () => ({
      images: declareMachineImages({
        ...input,
        args: { BASE_REGISTRY: "mirror.gcr.io/library" },
      }),
    }));
    assert.deepEqual(
      (
        run.byName("localhost-hq-factory-base-6").inputs as never as {
          build: { args: Record<string, string> };
        }
      ).build.args,
      { BASE_REGISTRY: "mirror.gcr.io/library", REVISION: "0123abc" },
    );
  });

  it("gives the build the machine's proxy as build arguments, over the machine's network when it is on loopback", async () => {
    const { run } = await runProgram(async () => ({
      images: declareMachineImages(
        {
          ...input,
          egress: { proxy: true, noProxy: "localhost", machineNetwork: true },
        },
        { HTTPS_PROXY: "http://127.0.0.1:3128" },
      ),
    }));
    const { build } = plain(
      run.byName("localhost-hq-factory-base-6").inputs,
    ) as { build: { args: Record<string, string>; network?: string } };
    assert.equal(build.network, "host");
    assertParts(build.args, {
      HTTPS_PROXY: "http://127.0.0.1:3128",
      https_proxy: "http://127.0.0.1:3128",
      NO_PROXY: "localhost",
      no_proxy: "localhost",
    });
  });

  it("refuses a proxy with no address: the engine never builds around it", async () => {
    await assert.rejects(
      runProgram(async () => ({
        images: declareMachineImages({
          ...input,
          egress: { proxy: true, machineNetwork: false },
        }),
      })),
      { message: /no address for it/ },
    );
  });

  it("builds behind the machine's CA with the script, as a command that runs on every apply", async () => {
    const { run } = await runProgram(async () => ({
      images: declareMachineImages(
        {
          ...input,
          runId: "7",
          egress: {
            proxy: true,
            caFile: "/etc/corp/ca.pem",
            machineNetwork: false,
          },
        },
        { HTTPS_PROXY: "http://proxy.corp:3128" },
      ),
    }));
    const types = run.resources.map((r) => r.type);
    assert.ok(types.includes("command:local:Command"));
    assert.ok(!types.includes("docker:index/image:Image"));
    const command = plain(run.byName("images").inputs) as {
      create: string;
      update: string;
      stdin: string;
      triggers: string[];
    };
    assert.ok(command.stdin.includes("--build-context egress="), command.stdin);
    assert.ok(command.stdin.includes("/etc/corp/ca.pem"), command.stdin);
    assert.ok(
      command.stdin.includes("export HTTPS_PROXY='http://proxy.corp:3128'"),
      command.stdin,
    );
    assert.deepEqual(command.triggers, ["0123abc", "7"]);
    // The provider runs the command with /bin/sh, which is dash on Debian and Ubuntu and has no
    // `pipefail`: the script has to reach a bash, with the proxy's address on no command line.
    assert.equal(command.update, command.create);
    assert.ok(!command.create.includes("proxy.corp"), command.create);
    const ran = spawnSync("/bin/sh", ["-c", command.create], {
      input: 'set -euo pipefail\n[ -n "$BASH_VERSION" ] && echo in bash\n',
      encoding: "utf8",
    });
    assert.deepEqual(
      { status: ran.status, out: ran.stdout },
      {
        status: 0,
        out: "in bash\n",
      },
    );
  });
});
