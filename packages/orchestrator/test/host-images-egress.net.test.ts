import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { machineImages, renderMachineImageBuild } from "../src/host/images.ts";
import { machineEgress, buildEgress } from "../src/pod/egress.ts";
import { localRunner } from "../src/transport/local.ts";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";

/**
 * `hq host images` on a machine that reaches the internet only through a proxy of its own (an
 * agent's sandbox, a company network): the engine's own setting, with no wrapper around `docker`.
 * It reads the proxy and the CA from the environment it runs in (`HTTPS_PROXY`, `NO_PROXY`,
 * `SSL_CERT_FILE`), runs the real build script through the local transport, and the build's first
 * layer is the base Dockerfile's own egress prologue, copied from `images/base/Dockerfile` so a
 * change there is what is run here. The step after it fetches Debian's package lists over HTTPS
 * through the proxy with apt's own setting for the CA, installs `ca-certificates` and `curl`, and
 * then asks GitHub's API with the system store alone: `curl` reports the proxy's answer to its
 * CONNECT (`200`, so the request went through the proxy, not around it) and the TLS check passes
 * (so the CA joined the store; a proxy that re-signs TLS, as an agent's sandbox does for GitHub,
 * fails it otherwise).
 *
 * The base image is a small one already on the machine (Debian, a mirror's name first), never
 * the 6 GB developer image, and the image is tagged under a namespace of its own and removed
 * after. Network lane (`*.net.test.ts`, `pnpm run test:net`): it needs Docker and a proxy in the
 * engine's environment, and says so and checks nothing without them.
 */
const docker = (args: string[]) =>
  spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });

const haveDocker =
  docker(["version", "--format", "{{.Server.Version}}"]).status === 0;
const egress = (() => {
  try {
    return machineEgress(
      { id: "local", transport: { provider: "local" } },
      process.env,
    );
  } catch {
    return {};
  }
})();
const BASES = [
  "mirror.gcr.io/library/debian:bookworm-slim",
  "public.ecr.aws/docker/library/debian:bookworm-slim",
  "debian:bookworm-slim",
];
const base = haveDocker
  ? BASES.find((b) => docker(["image", "inspect", b]).status === 0)
  : undefined;
const ready = haveDocker && egress.proxy && egress.caFile && base;
const proxyIt = ready ? it : it.skip;
if (!ready)
  console.warn(
    `host-images-egress: ${!haveDocker ? "no Docker" : !egress.proxy || !egress.caFile ? "no proxy and CA in the engine's environment" : `none of ${BASES.join(", ")} on this machine`}, the build behind the machine's proxy was not run`,
  );

const ROOT = path.resolve(import.meta.dirname, "../../..");
const NAMESPACE = `localhost/hq-egress-test-${process.pid}`;

/** The base Dockerfile's egress prologue: from its `ARG NODE_EXTRA_CA_CERTS` to the end of the RUN that follows. */
function egressPrologue(): string {
  const text = fs.readFileSync(
    path.join(ROOT, "images/base/Dockerfile"),
    "utf8",
  );
  const m = /^ARG NODE_EXTRA_CA_CERTS\n[\s\S]*?\n {4}fi\n/m.exec(text);
  if (!m) throw new Error("images/base/Dockerfile: no egress prologue");
  return m[0];
}

describe("`hq host images` behind the machine's proxy (Docker, the engine's environment)", () => {
  const engineRoot = tempDir("hq-images-net-");
  after(() => {
    docker(["image", "rm", "-f", `${NAMESPACE}/factory-base:5`]);
    fs.rmSync(engineRoot, { recursive: true, force: true });
  });

  proxyIt(
    "builds through the proxy, trusting its CA, with nothing around docker; the URL is in no log line",
    async () => {
      fs.mkdirSync(path.join(engineRoot, "images/base"), { recursive: true });
      fs.writeFileSync(
        path.join(engineRoot, "images/base/Dockerfile"),
        [
          "FROM scratch AS egress",
          `FROM ${base}`,
          egressPrologue(),
          // Through the proxy, over HTTPS, trusting the machine's CA (apt's own setting). The
          // nonce makes the step run every time, never from the build cache.
          `RUN : ${Date.now()} && apt-get update -qq \\`,
          " && apt-get install -y -qq --no-install-recommends ca-certificates curl >/dev/null \\",
          " && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/00hq-egress-ca \\",
          // Again, with the system store alone: the CA joined it, and the proxy answered the CONNECT.
          " && echo \"egress-proof $(curl -sS -o /dev/null -w 'connect=%{http_connect} status=%{http_code}' https://api.github.com/)\"",
          "",
        ].join("\n"),
      );
      const spec = HostSpecSchema.parse({
        id: "local",
        namePrefix: "local",
        machine: { provider: "existing" },
        runtime: "compose",
        transport: { provider: "local" },
        ingress: { provider: "none" },
        access: { provider: "none" },
        secrets: { provider: "orchestrator" },
        state: { backend: "file" },
        image: { namespace: NAMESPACE },
      } as HostSpecInput);
      const lines: string[] = [];
      // The build a host with a CA runs (the images stage declares this script as a command).
      const images = machineImages(spec);
      await localRunner.run(
        {
          host: "localhost",
          user: os.userInfo().username,
          privateKey: "",
          hostKey: { alias: spec.id },
          transport: "local",
        },
        renderMachineImageBuild(images, engineRoot, buildEgress(egress)),
        { log: (l) => lines.push(l) },
      );
      assert.deepEqual(
        images.map((i) => i.ref),
        [`${NAMESPACE}/factory-base:5`],
      );
      const log = lines.join("\n");
      assert.ok(log.includes("the build trusts the machine's CA"), log);
      assert.ok(
        log.includes(
          "the build reaches the internet through the machine's proxy",
        ),
        log,
      );
      assert.ok(log.includes(`built ${NAMESPACE}/factory-base:5`), log);
      // The request went through the proxy (its CONNECT answered 200) and TLS held with the
      // store the CA joined (curl printed a status, so it did not fail the check).
      assert.match(log, /egress-proof connect=200 status=[1-5]\d\d/);
      assert.ok(!log.includes(egress.proxy!.url), log);
      // The proxy's variables are build arguments Docker keeps out of the image.
      const history = docker([
        "image",
        "history",
        "--no-trunc",
        `${NAMESPACE}/factory-base:5`,
      ]);
      assert.equal(history.status, 0);
      assert.ok(!history.stdout.includes(egress.proxy!.url), history.stdout);
      const config = docker([
        "image",
        "inspect",
        "--format",
        "{{json .Config.Env}}",
        `${NAMESPACE}/factory-base:5`,
      ]);
      assert.doesNotMatch(config.stdout, /PROXY/i);
    },
  );
});
