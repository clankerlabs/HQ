import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import { assertParts } from "@clankerlabs/common/testing";
import { localRunner } from "../../src/transport/local.ts";
import type { SshRunner, SshTarget } from "../../src/transport/ssh.ts";
import {
  VolumeInTheWay,
  exportScript,
  exportVolume,
  importScript,
  importVolume,
  ReaderImageMissing,
  ensureReaderImage,
  hostHasImage,
  isDockerData,
  observeHost,
  observeScript,
  parseObserved,
  parseStarted,
  parseStopped,
  readerImageScript,
  startContainers,
  startScript,
  stopContainers,
  stopScript,
  volumeFate,
} from "../../src/container/volume-copy.ts";

/**
 * VOLUMES COPIED BETWEEN HOSTS (container/volume-copy.ts), for `hq host move`. The scripts are pinned
 * here and their output read; the live block (`HQ_LIVE_DOCKER=1`) runs them against this machine's
 * Docker: a pod's volumes are observed, its containers stopped, each volume exported from one
 * "host" and imported on another, the digests compared, and what the target holds is read back.
 */

const target = {
  host: "127.0.0.1",
  user: "root",
  transport: "local",
} as unknown as SshTarget;

describe("what a move does with each volume", () => {
  it("copies data, leaves identities, and leaves the inner Docker's images when asked", () => {
    for (const key of [
      "repo-data",
      "postgres-data",
      "web-repo-data",
      "workspace-data",
      "web-redis-data",
      "web-s3-data",
    ])
      assert.equal(volumeFate(key, false), "copy");
    for (const key of ["tailscale-state", "ssh-keys", "web-tailscale-state"])
      assert.equal(volumeFate(key, false), "identity");
    assert.equal(volumeFate("docker-data", false), "copy");
    assert.equal(volumeFate("docker-data", true), "cache");
    assert.equal(volumeFate("web-docker-data", true), "cache");
    assert.equal(isDockerData("docker-data"), true);
    assert.equal(isDockerData("repo-data"), false);
  });
});

describe("the scripts", () => {
  it("read the source and never remove or write on it", () => {
    for (const s of [
      observeScript({
        projects: ["ada-pod"],
        gatewayVolume: "gateway_gateway-data",
      }),
      exportScript({ volume: "ada-pod_repo-data", image: "img:1" }),
    ]) {
      assert.doesNotMatch(s, /docker (rm|volume rm|volume create|kill)/);
      assert.ok(s.includes("--network none"), s);
    }
    assert.ok(exportScript({ volume: "v", image: "img:1" }).includes(":ro"));
  });

  it("stop with a grace, start in passes, and answer what happened", () => {
    assert.ok(stopScript(["a", "b"]).includes("docker stop -t 60"));
    assert.ok(startScript(["a", "b"]).includes("for pass in 1 2 3"));
    assert.deepEqual(
      parseStopped("@@HQ-STOPPED@@ a\nnoise\n@@HQ-STOPPED@@ b\n"),
      ["a", "b"],
    );
    assert.deepEqual(parseStarted("@@HQ-STARTED@@ a\n@@HQ-NOT-STARTED@@ b\n"), {
      started: ["a"],
      notStarted: ["b"],
    });
  });

  it("the import refuses before it writes: a container, or a volume this move did not make", () => {
    const s = importScript({
      volume: "p_repo-data",
      project: "p",
      key: "repo-data",
      image: "img:1",
      moveId: "0123456789ab",
      archive: Buffer.from("x"),
    });
    assert.ok(s.indexOf("@@HQ-EXISTS@@") < s.indexOf("docker volume create"));
    assert.ok(s.includes("hq.move=0123456789ab"), s);
    assert.ok(s.includes("com.docker.compose.project=p"), s);
    // The only volume it ever removes is one this move made: by label, or on its own failure.
    assert.equal(s.match(/docker volume rm/g)?.length, 2);
    assert.ok(s.includes("hq-keep-checkout"), s);
    // The image is put there before anything is stopped (`readerImageScript`): the import never pulls.
    assert.ok(!s.includes("docker pull"), s);
    assert.ok(s.includes("@@HQ-NO-IMAGE@@"), s);
    assert.ok(
      !importScript({
        volume: "p_postgres-data",
        project: "p",
        key: "postgres-data",
        image: "i",
        moveId: "0123456789ab",
        archive: Buffer.from("x"),
      }).includes("hq-keep-checkout"),
    );
  });

  it("an observation reads into pods, volumes with sizes, and the gateway", () => {
    const o = parseObserved(
      [
        "@@HQ-CONTAINER@@ ada-pod ada-pod-app-1 true img:1",
        "@@HQ-CONTAINER@@ ada-pod ada-pod-redis-1 false redis:7",
        "@@HQ-IMAGE@@ ada-pod img:1",
        "@@HQ-VOLUME@@ ada-pod ada-pod_repo-data repo-data 1024",
        "@@HQ-VOLUME@@ ada-pod ada-pod_web-redis-data web-redis-data -",
        "@@HQ-GATEWAY@@ true gw:1 2048 false",
        "docker noise",
      ].join("\n"),
    );
    assert.equal(o.pods.length, 1);
    assert.equal(o.pods[0]!.image, "img:1");
    assert.deepEqual(o.pods[0]!.containers, [
      { name: "ada-pod-app-1", running: true, image: "img:1" },
      { name: "ada-pod-redis-1", running: false, image: "redis:7" },
    ]);
    assert.deepEqual(o.pods[0]!.volumes[0], {
      name: "ada-pod_repo-data",
      key: "repo-data",
      bytes: 1024,
    });
    assert.equal(Number.isNaN(o.pods[0]!.volumes[1]!.bytes), true);
    // `none`: the host runs no tools server.
    assert.equal(
      parseObserved("@@HQ-GATEWAY@@ true gw:1 2048 none").gateway!.tools,
      undefined,
    );
    assert.deepEqual(o.gateway, {
      running: true,
      image: "gw:1",
      bytes: 2048,
      tools: false,
    });
  });
});

describe("the image that reads the volumes", () => {
  const registry = { host: "ghcr.io", user: "ada", token: "tok-123" };
  it("is pulled after the provision's own login, and only to the registry it belongs to", () => {
    const priv = readerImageScript({ image: "ghcr.io/acme/dev:1", registry });
    assert.ok(priv.indexOf("docker login") < priv.indexOf("docker pull"));
    assert.ok(priv.includes("--password-stdin"), priv);
    // The token is read over stdin, never an argument.
    assert.equal(priv.match(/tok-123/g)?.length, 1);
    assert.ok(priv.includes("printf '%s' 'tok-123' | docker login"), priv);
    // Another registry's image gets no login.
    assert.ok(
      !readerImageScript({
        image: "docker.io/library/debian:12",
        registry,
      }).includes("docker login"),
    );
    assert.ok(
      !readerImageScript({ image: "localhost/hq/pod:1" }).includes(
        "docker login",
      ),
    );
  });

  it("is checked for the tools the copy runs, on both hosts", () => {
    assert.ok(readerImageScript({ image: "i" }).includes("@@HQ-NO-TOOLS@@"));
    assert.ok(readerImageScript({ image: "i" }).includes("grep -q GNU"));
    assert.ok(
      observeScript({ projects: ["p"] }).includes("@@HQ-NO-TOOLS@@ $p"),
    );
    assertParts(
      parseObserved(
        "@@HQ-IMAGE@@ p img:1\n@@HQ-NO-TOOLS@@ p\n@@HQ-VOLUME@@ p p_repo-data repo-data 5\n",
      ).pods[0],
      { project: "p", image: "img:1", lacksTools: true },
    );
    assert.equal(
      parseObserved("@@HQ-IMAGE@@ p img:1\n").pods[0]!.lacksTools,
      undefined,
    );
  });

  const runner = (answer: (script: string) => string): SshRunner => ({
    async run(_t, script) {
      return answer(script);
    },
    async waitReady() {},
  });
  const log = () => {};

  it("is refused before anything stops when it is missing, private, or lacks a tool", async () => {
    const ask = (out: string, image = "ghcr.io/acme/dev:1") =>
      ensureReaderImage({ ssh: runner(() => out), log }, target, {
        host: "b",
        image,
      });
    await assert.rejects(ask("@@HQ-NO-IMAGE@@\n"), { message: /pull token/ });
    await assert.rejects(ask("@@HQ-NO-IMAGE@@\n"), ReaderImageMissing);
    await assert.rejects(ask("@@HQ-NO-IMAGE@@\n", "localhost/hq/pod:1"), {
      message: /hq host images --host b/,
    });
    await assert.rejects(ask("@@HQ-NO-TOOLS@@\n"), { message: /GNU tar/ });
    await assert.rejects(ask(""), { message: /did not report/ });
    assert.equal(await ask("@@HQ-READY@@\n"), undefined);
  });

  it("is looked for without being pulled", async () => {
    const seen: string[] = [];
    const has = (out: string) =>
      hostHasImage(
        {
          ssh: runner((s) => {
            seen.push(s);
            return out;
          }),
          log,
        },
        target,
        "img:1",
      );
    assert.equal(await has("@@HQ-HAS-IMAGE@@\n"), true);
    assert.equal(await has(""), false);
    assert.ok(!seen[0]?.includes("docker pull"));
    assert.ok(seen[0]?.includes("docker image inspect"));
  });
});

describe("the wrappers", () => {
  const runner = (answer: (script: string) => string): SshRunner => ({
    async run(_t, script) {
      return answer(script);
    },
    async waitReady() {},
  });
  const log = () => {};

  it("refuse an archive that did not arrive intact, a volume that is gone, and one that is in the way", async () => {
    await assert.rejects(
      exportVolume({ ssh: runner(() => "@@HQ-NO-VOLUME@@\n"), log }, target, {
        host: "a",
        volume: "v",
        image: "i",
      }),
      { message: /has no volume v any more/ },
    );
    await assert.rejects(
      exportVolume(
        { ssh: runner(() => "@@HQ-TOO-BIG@@ 999999999999\n"), log },
        target,
        { host: "a", volume: "v", image: "i" },
      ),
      { message: /more than one copy carries/ },
    );
    await assert.rejects(
      exportVolume({ ssh: runner(() => "@@HQ-DIGEST@@ abc\n"), log }, target, {
        host: "a",
        volume: "v",
        image: "i",
      }),
      { message: /sent no archive/ },
    );
    const gz = spawnSync("gzip", ["-c"], { input: "hello" }).stdout;
    const base = {
      host: "b",
      volume: "p_repo-data",
      project: "p",
      key: "repo-data",
      image: "i",
      moveId: "0123456789ab",
      archive: gz,
    };
    await assert.rejects(
      importVolume(
        { ssh: runner(() => "@@HQ-EXISTS@@ a container of p\n"), log },
        target,
        base,
      ),
      VolumeInTheWay,
    );
    await assert.rejects(
      importVolume(
        { ssh: runner(() => "@@HQ-NO-IMAGE@@\n"), log },
        target,
        base,
      ),
      { message: /does not have the image/ },
    );
    await assert.rejects(
      importVolume(
        { ssh: runner(() => "@@HQ-DAMAGED@@\n"), log },
        target,
        base,
      ),
      { message: /did not reach host b intact/ },
    );
    assert.deepEqual(
      await importVolume(
        { ssh: runner(() => "@@HQ-IMPORTED@@\n@@HQ-DIGEST@@ d1\n"), log },
        target,
        base,
      ),
      { digest: "d1" },
    );
    await assert.rejects(
      importVolume({ ssh: runner(() => ""), log }, target, {
        ...base,
        archive: Buffer.from("not gzip"),
      }),
      { message: /not one this engine wrote/ },
    );
  });

  it("stop and start nothing when given nothing", async () => {
    const never = runner(() => {
      throw new Error("ran");
    });
    assert.deepEqual(await stopContainers({ ssh: never, log }, target, []), []);
    assert.deepEqual(await startContainers({ ssh: never, log }, target, []), {
      started: [],
      notStarted: [],
    });
  });
});

/**
 * LIVE, opt-in (`HQ_LIVE_DOCKER=1`, Docker on this machine and a Debian image, `HQ_LIVE_IMAGE`,
 * default `debian:bookworm-slim`). Two projects stand for two hosts' pod (`src` and `dst`: one daemon
 * cannot hold two volumes of one name). A pod container holds a clone (with a `.git`), a database
 * directory owned by uid 999 and a symlink; it is observed, stopped, exported, imported and read back.
 */
const live = process.env.HQ_LIVE_DOCKER === "1";
(live ? describe : describe.skip)(
  "live: volumes copied on this machine's Docker",
  () => {
    const image = process.env.HQ_LIVE_IMAGE ?? "debian:bookworm-slim";
    const tag = `hqmv${process.pid}`;
    const src = `${tag}src`;
    const dst = `${tag}dst`;
    const moveId = "abcdef012345";
    const local = { ...target, user: os.userInfo().username };
    const deps = { ssh: localRunner, log: () => {} };
    const docker = (...args: string[]) => {
      const r = spawnSync("docker", args, { encoding: "utf8" });
      if (r.status !== 0)
        throw new Error(`docker ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    };
    const quiet = (...args: string[]) => spawnSync("docker", args);
    const read = (volume: string, script: string) =>
      docker(
        "run",
        "--rm",
        "--user",
        "0",
        "-v",
        `${volume}:/v:ro`,
        "--entrypoint",
        "sh",
        image,
        "-c",
        script,
      );

    after(() => {
      quiet("rm", "-f", `${src}-app-1`, `${dst}-app-1`);
      for (const p of [src, dst])
        for (const k of ["repo-data", "postgres-data", "tailscale-state"])
          quiet("volume", "rm", `${p}_${k}`);
    });

    it("observes, stops, copies each volume with the same digest and bytes, and starts the source again", async () => {
      for (const k of ["repo-data", "postgres-data", "tailscale-state"])
        docker(
          "volume",
          "create",
          "--label",
          `com.docker.compose.project=${src}`,
          "--label",
          `com.docker.compose.volume=${k}`,
          `${src}_${k}`,
        );
      docker(
        "run",
        "-d",
        "--name",
        `${src}-app-1`,
        "--label",
        `com.docker.compose.project=${src}`,
        "-v",
        `${src}_repo-data:/home/dev/repo`,
        "-v",
        `${src}_postgres-data:/var/lib/postgresql`,
        "-v",
        `${src}_tailscale-state:/var/lib/tailscale`,
        image,
        "sleep",
        "600",
      );
      docker(
        "exec",
        `${src}-app-1`,
        "sh",
        "-c",
        "mkdir -p /home/dev/repo/.git /home/dev/repo/src /var/lib/postgresql/16/main && echo clone > /home/dev/repo/src/main.c && echo ref > /home/dev/repo/.git/HEAD && ln -s src/main.c /home/dev/repo/link && echo row1 > /var/lib/postgresql/16/main/table && chown -R 999:998 /var/lib/postgresql/16 && chmod 700 /var/lib/postgresql/16/main && echo ts > /var/lib/tailscale/key",
      );

      const seen = await observeHost(deps, local, { projects: [src] });
      assert.equal(seen.pods.length, 1);
      assert.equal(seen.pods[0]!.image, image);
      // The pod's own (Debian) image has the tools the copy runs, on this host as on the target's.
      assert.equal(seen.pods[0]!.lacksTools, undefined);
      await ensureReaderImage(deps, local, { host: "dst", image });
      assert.equal(await hostHasImage(deps, local, image), true);
      assert.deepEqual(seen.pods[0]!.containers, [
        { name: `${src}-app-1`, running: true, image },
      ]);
      const keys = seen.pods[0]!.volumes.map((v) => v.key).sort();
      assert.deepEqual(keys, ["postgres-data", "repo-data", "tailscale-state"]);
      assert.equal(
        seen.pods[0]!.volumes.every((v) => v.bytes > 0),
        true,
      );

      assert.deepEqual(await stopContainers(deps, local, [`${src}-app-1`]), [
        `${src}-app-1`,
      ]);
      assert.equal(
        (await observeHost(deps, local, { projects: [src] })).pods[0]!
          .containers[0]!.running,
        false,
      );

      for (const k of ["repo-data", "postgres-data"]) {
        const exported = await exportVolume(deps, local, {
          host: "src",
          volume: `${src}_${k}`,
          image,
        });
        const imported = await importVolume(deps, local, {
          host: "dst",
          volume: `${dst}_${k}`,
          project: dst,
          key: k,
          image,
          moveId,
          archive: exported.archive,
        });
        assert.equal(imported.digest, exported.digest);
      }
      // What the target holds: the files, the owners as numbers, the mode, the link, the labels.
      assert.equal(
        read(
          `${dst}_repo-data`,
          "cat /v/src/main.c /v/.git/HEAD; readlink /v/link",
        ),
        "clone\nref\nsrc/main.c\n",
      );
      assert.equal(
        read(
          `${dst}_postgres-data`,
          "stat -c '%u:%g %a' /v/16/main; cat /v/16/main/table",
        ),
        "999:998 700\nrow1\n",
      );
      // The clone's checkout is kept once by the next boot; the database volume carries no such mark.
      assert.equal(
        read(
          `${dst}_repo-data`,
          "test -f /v/.git/hq-keep-checkout && echo kept",
        ),
        "kept\n",
      );
      assert.ok(
        !read(`${dst}_postgres-data`, "ls -a /v/16").includes(
          "hq-keep-checkout",
        ),
      );
      const labels = docker(
        "volume",
        "inspect",
        "-f",
        '{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}} {{index .Labels "hq.move"}}',
        `${dst}_repo-data`,
      ).trim();
      assert.equal(labels, `${dst} repo-data ${moveId}`);
      // The identity volume was not copied, and the source's own volume is as it was (no mark written there).
      assert.notEqual(
        quiet("volume", "inspect", `${dst}_tailscale-state`).status,
        0,
      );
      assert.ok(
        !read(`${src}_repo-data`, "ls -a /v/.git").includes("hq-keep-checkout"),
      );

      // A retry of the same move makes the volume again (it is this move's own).
      const again = await exportVolume(deps, local, {
        host: "src",
        volume: `${src}_repo-data`,
        image,
      });
      await importVolume(deps, local, {
        host: "dst",
        volume: `${dst}_repo-data`,
        project: dst,
        key: "repo-data",
        image,
        moveId,
        archive: again.archive,
      });
      // Another move's, or a person's, is never written over.
      await assert.rejects(
        importVolume(deps, local, {
          host: "dst",
          volume: `${dst}_repo-data`,
          project: dst,
          key: "repo-data",
          image,
          moveId: "000000000000",
          archive: again.archive,
        }),
        VolumeInTheWay,
      );
      // Nor under a container that exists.
      docker(
        "run",
        "-d",
        "--name",
        `${dst}-app-1`,
        "--label",
        `com.docker.compose.project=${dst}`,
        image,
        "sleep",
        "600",
      );
      await assert.rejects(
        importVolume(deps, local, {
          host: "dst",
          volume: `${dst}_postgres-data`,
          project: dst,
          key: "postgres-data",
          image,
          moveId,
          archive: again.archive,
        }),
        VolumeInTheWay,
      );

      // Going back: the source starts again with its data as it was.
      assert.deepEqual(await startContainers(deps, local, [`${src}-app-1`]), {
        started: [`${src}-app-1`],
        notStarted: [],
      });
      assert.equal(
        docker("exec", `${src}-app-1`, "cat", "/home/dev/repo/src/main.c"),
        "clone\n",
      );
    });
  },
);
