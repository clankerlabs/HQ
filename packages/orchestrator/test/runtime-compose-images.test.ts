import { spawnSync } from "node:child_process";
import { declareMachineImages } from "../src/runtime/compose/images.js";
import { installMocks, runProgram } from "./helpers/host-pulumi-mock.js";

/**
 * THE IMAGES STAGE UNDER PULUMI'S MOCKS: what `host images` declares. An image is a Docker image resource
 * (built from the engine checkout, pushed nowhere, kept on the machine when the stage goes). Behind the
 * machine's proxy the build gets it as the standard build arguments, the address as a secret; behind its
 * CA, the one thing a declared image cannot carry, the build is the script run as a command.
 */
beforeAll(() => installMocks());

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
  { ref: "localhost/hq/factory-base:3", dockerfile: "images/base/Dockerfile" },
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
    const image = run.byName("localhost-hq-factory-base-3");
    expect(image.type).toBe("docker:index/image:Image");
    expect(image.retainOnDelete).toBe(true);
    expect(image.inputs).toMatchObject({
      imageName: "localhost/hq/factory-base:3",
      skipPush: true,
      build: {
        context: "/src/engine",
        dockerfile: "/src/engine/images/base/Dockerfile",
        args: { REVISION: "0123abc" },
      },
    });
    expect(run.resources.map((r) => r.type)).not.toContain(
      "command:local:Command",
    );
  });

  it("passes where the pinned base is pulled from as a build argument", async () => {
    const { run } = await runProgram(async () => ({
      images: declareMachineImages({
        ...input,
        args: { BASE_REGISTRY: "mirror.gcr.io/library" },
      }),
    }));
    expect(
      (
        run.byName("localhost-hq-factory-base-3").inputs as never as {
          build: { args: Record<string, string> };
        }
      ).build.args,
    ).toEqual({ BASE_REGISTRY: "mirror.gcr.io/library", REVISION: "0123abc" });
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
      run.byName("localhost-hq-factory-base-3").inputs,
    ) as { build: { args: Record<string, string>; network?: string } };
    expect(build.network).toBe("host");
    expect(build.args).toMatchObject({
      HTTPS_PROXY: "http://127.0.0.1:3128",
      https_proxy: "http://127.0.0.1:3128",
      NO_PROXY: "localhost",
      no_proxy: "localhost",
    });
  });

  it("refuses a proxy with no address: the engine never builds around it", async () => {
    await expect(
      runProgram(async () => ({
        images: declareMachineImages({
          ...input,
          egress: { proxy: true, machineNetwork: false },
        }),
      })),
    ).rejects.toThrow(/no address for it/);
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
    expect(types).toContain("command:local:Command");
    expect(types).not.toContain("docker:index/image:Image");
    const command = plain(run.byName("images").inputs) as {
      create: string;
      update: string;
      stdin: string;
      triggers: string[];
    };
    expect(command.stdin).toContain("--build-context egress=");
    expect(command.stdin).toContain("/etc/corp/ca.pem");
    expect(command.stdin).toContain(
      "export HTTPS_PROXY='http://proxy.corp:3128'",
    );
    expect(command.triggers).toEqual(["0123abc", "7"]);
    // The provider runs the command with /bin/sh, which is dash on Debian and Ubuntu and has no
    // `pipefail`: the script has to reach a bash, with the proxy's address on no command line.
    expect(command.update).toBe(command.create);
    expect(command.create).not.toContain("proxy.corp");
    const ran = spawnSync("/bin/sh", ["-c", command.create], {
      input: 'set -euo pipefail\n[ -n "$BASH_VERSION" ] && echo in bash\n',
      encoding: "utf8",
    });
    expect({ status: ran.status, out: ran.stdout }).toEqual({
      status: 0,
      out: "in bash\n",
    });
  });
});
