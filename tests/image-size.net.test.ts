import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { ROOT } from "./helpers/repository.ts";
import { localRunner } from "../packages/orchestrator/src/transport/local.ts";
import { renderMachineImageBuild } from "../packages/orchestrator/src/host/images.ts";
import {
  buildEgress,
  machineEgress,
} from "../packages/orchestrator/src/pod/egress.ts";

/**
 * The slim base image (the `slim` stage of images/base/Dockerfile: the distro, Node and pnpm, git, sshd,
 * tmux, the developer user and the engine's scripts, and no tool a developer chooses) is built the way
 * `hq host images` builds an image on this machine, and its COMPRESSED size (the layers as a registry
 * serves them: `docker save` through gzip) is held under 300 MB. A tool added to the slim stage that a
 * Feature should carry fails here. The unpacked size (`docker image ls` SIZE) is not the limit: Node
 * itself is 330 MB unpacked.
 *
 * Network lane (`*.net.test.ts`, `pnpm run test:net`): it needs Docker and reaches Debian's and npm's
 * registries (through the machine's proxy where it has one); it says so and checks nothing without Docker.
 * `BASE_REGISTRY` names a mirror of the pinned Node image when Docker Hub's pull limit is in the way.
 */
const LIMIT_BYTES = 300 * 1000 * 1000;
const REF = `localhost/hq-size-test-${process.pid}/factory-base-slim:1`;

const docker = (args: string[], input?: string) =>
  spawnSync("docker", args, {
    encoding: "buffer",
    maxBuffer: 4 * 1024 ** 3,
    ...(input ? { input } : {}),
  });
const haveDocker =
  docker(["version", "--format", "{{.Server.Version}}"]).status === 0;
const sizeIt = haveDocker ? it : it.skip;
if (!haveDocker)
  console.warn("image-size: no Docker, the slim image was not built");

describe("the slim base image", () => {
  after(() => {
    if (haveDocker) docker(["image", "rm", "-f", REF]);
  });

  sizeIt(
    "is under 300 MB compressed, with Node, pnpm and the engine's scripts and none of the Features",
    async () => {
      const script = renderMachineImageBuild(
        [{ ref: REF, dockerfile: "images/base/Dockerfile", target: "slim" }],
        ROOT,
        buildEgress(
          machineEgress(
            { id: "local", transport: { provider: "local" } },
            process.env,
          ),
        ),
        process.env.BASE_REGISTRY
          ? { BASE_REGISTRY: process.env.BASE_REGISTRY }
          : {},
      );
      await localRunner.run(
        {
          host: "localhost",
          user: "root",
          privateKey: "",
          hostKey: { alias: "local" },
          transport: "local",
        },
        script,
        { log: () => {} },
      );
      const save = spawnSync(
        "bash",
        ["-c", `docker save ${REF} | gzip -1 | wc -c`],
        { encoding: "utf8", maxBuffer: 1024 * 1024 },
      );
      const bytes = Number(save.stdout.trim());
      console.log(
        `the slim base image: ${(bytes / 1e6).toFixed(0)} MB compressed`,
      );
      assert.ok(bytes > 50 * 1000 * 1000);
      assert.ok(bytes < LIMIT_BYTES);
      // It runs, and what a Feature installs is not in it.
      const probe = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "--entrypoint",
          "bash",
          REF,
          "-c",
          "node --version && pnpm --version && command -v hq coordinator && ! command -v claude codex agy tailscale docker mosh overmind psql chromium",
        ],
        { encoding: "utf8" },
      );
      assert.deepEqual(
        { status: probe.status, err: probe.stderr },
        {
          status: 0,
          err: "",
        },
      );
    },
  );
});
