import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import {
  REDIS_IMAGE,
  REDIS_REST_IMAGE,
  S3_BINARY,
  S3_IMAGE,
} from "../src/pod/build.ts";
import {
  composeProject,
  recordFunctions,
  serviceFunctions,
} from "../src/runtime/in-place/parts.ts";
import { servicePins } from "../src/runtime/in-place/pins.ts";
import type { InPlaceModel } from "../src/runtime/in-place/model.ts";
import { replicaRoot } from "../src/replica/replica.ts";

/**
 * The parts of the sandbox script that run on their own: the services a repository declares (the same
 * images and releases a pod runs), the record of a run, and the Redis REST proxy a sandbox with no
 * container runtime uses.
 */

const SHIM = path.join(
  replicaRoot(),
  "packages/orchestrator/src/runtime/in-place/redis-rest.mjs",
);

const model = (over: Partial<InPlaceModel> = {}): InPlaceModel => ({
  repos: [],
  steps: [],
  skipped: [],
  apt: [],
  node: false,
  pnpm: "1.0.0",
  files: [],
  limits: [],
  redis: { usedBy: ["app"], restShim: fs.readFileSync(SHIM, "utf8") },
  s3: { usedBy: ["app"], buckets: ["app-storage"] },
  ...over,
});

let tmp: string;
beforeEach(() => {
  tmp = tempDir("in-place-services-");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("the services of a sandbox", () => {
  it("runs a pod's own images where a container runtime answers, on loopback names a pod uses", () => {
    const project = composeProject(model()) as {
      services: Record<
        string,
        { image: string; environment?: Record<string, string> }
      >;
    };
    assert.equal(project.services.redis?.image, "${HQ_REDIS_IMAGE}");
    assert.equal(
      project.services["redis-rest"]?.image,
      "${HQ_REDIS_REST_IMAGE}",
    );
    assert.equal(project.services.s3?.image, "${HQ_S3_IMAGE}");
    assertParts(project.services["redis-rest"]?.environment, {
      SRH_PORT: "8079",
      SRH_CONNECTION_STRING: "redis://localhost:6379",
      SRH_TOKEN: "${HQ_REDIS_REST_TOKEN}",
    });
    // No secret is written into the file: Compose reads each from the environment of the command.
    assert.doesNotMatch(JSON.stringify(project), /minted/);
  });

  it("downloads the binary of the same release the pod's image holds, checked against its SHA-256", () => {
    assert.ok(S3_IMAGE.includes(`:v${S3_BINARY.version}@`), S3_IMAGE);
    const script = serviceFunctions(model()).join("\n");
    assert.ok(script.includes("sha256sum -c --quiet -"), script);
    // The pins are asked of the engine when the script runs: it carries no digest of its own.
    assert.ok(script.includes("hq sandbox setup --pins"), script);
    assert.doesNotMatch(script, /[0-9a-f]{64}/);
    const pins = new Map(servicePins());
    assert.equal(pins.get("HQ_REDIS_IMAGE"), REDIS_IMAGE);
    assert.equal(pins.get("HQ_REDIS_REST_IMAGE"), REDIS_REST_IMAGE);
    assert.equal(pins.get("HQ_S3_IMAGE"), S3_IMAGE);
    assert.equal(pins.get("S3_VERSION"), S3_BINARY.version);
    for (const arch of ["x86_64", "arm64"] as const)
      assert.equal(
        `sha256:${pins.get(`S3_SUM_${arch}`)}`,
        S3_BINARY.sha256[arch],
      );
  });

  it("starts only what the fleet declares, and the REST proxy only for a REST export", () => {
    const noRest = serviceFunctions(
      model({ redis: { usedBy: ["app"] }, s3: undefined }),
    ).join("\n");
    assert.ok(noRest.includes("native_redis() {"), noRest);
    assert.ok(!noRest.includes("native_redis_rest"), noRest);
    assert.ok(!noRest.includes("native_s3"), noRest);
    assert.ok(!noRest.includes("make_buckets"), noRest);
  });

  it("is a script bash reads", () => {
    const file = path.join(tmp, "services.sh");
    fs.writeFileSync(file, serviceFunctions(model()).join("\n"));
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    assert.equal(r.stderr, "");
    assert.equal(r.status, 0);
  });
});

describe("the record of a run", () => {
  const run = (body: string[]) => {
    const file = path.join(tmp, "s.sh");
    fs.writeFileSync(
      file,
      [
        "set -euo pipefail",
        `STATE_DIR=${tmp}/state`,
        "MODE=full",
        'DEV_USER="$(id -un)"',
        "cleanup() { :; }",
        'warn() { WARNINGS+=("$*"); }',
        "log() { printf '==> %s\\n' \"$*\"; }",
        ...recordFunctions(),
        'mkdir -p "$STATE_DIR"',
        "start_record",
        ...body,
      ].join("\n"),
    );
    const r = spawnSync("bash", [file], { encoding: "utf8" });
    const record = JSON.parse(
      fs.readFileSync(path.join(tmp, "state", "last.json"), "utf8"),
    ) as Record<string, unknown>;
    return { r, record };
  };

  it("says what each repository ended as, however the script ended, and keeps the log", () => {
    const { r, record } = run([
      "note 'app' failed $'the hook \\'migrate\\' failed:\\n\"tsx\" \\\\ not found'",
      "note 'lib' ok ''",
      "mark app",
      "warn 'one \"quoted\" warning'",
      "log 'about to stop'",
      "exit 1",
    ]);
    assert.equal(r.status, 1);
    assert.equal(record.status, "failed");
    assert.deepEqual(record.repos, [
      {
        name: "app",
        state: "failed",
        why: "the hook 'migrate' failed: \"tsx\" \\ not found",
      },
      { name: "lib", state: "ok", why: "" },
    ]);
    assert.deepEqual(record.warnings, ['one "quoted" warning']);
    assert.deepEqual(Object.keys(record.steps as object), ["app"]);
    assert.ok(
      fs.readFileSync(record.log as string, "utf8").includes("about to stop"),
    );
  });

  it("says a run that ended well ended well, with nothing left out of the log", () => {
    const { r, record } = run(["log 'done'"]);
    assert.equal(r.status, 0);
    assert.equal(record.status, "ok");
    assert.equal(record.error, "");
    assert.deepEqual(record.repos, []);
  });
});

const haveFlock = spawnSync("flock", ["--version"]).status === 0;

(haveFlock ? describe : describe.skip)("one run at a time", () => {
  const script = (body: string[]) => {
    const file = path.join(tmp, "lock.sh");
    fs.writeFileSync(
      file,
      [
        "set -euo pipefail",
        `STATE_DIR=${tmp}`,
        'die() { echo "$*" >&2; exit 1; }',
        ...recordFunctions(),
        ...body,
      ].join("\n"),
    );
    return file;
  };

  it("makes a second run wait, and leaves nothing held by a program the first left behind", () => {
    // The first run leaves a long-running program that holds the lock's file open, and ends.
    const first = spawnSync(
      "bash",
      [
        script([
          "take_lock",
          `sleep 30 > /dev/null 2>&1 &`,
          `echo $! > ${tmp}/left.pid`,
          "release_lock",
        ]),
      ],
      { encoding: "utf8" },
    );
    assert.equal(first.status, 0);
    const left = Number(fs.readFileSync(path.join(tmp, "left.pid"), "utf8"));
    try {
      const second = spawnSync("bash", [script(["take_lock", "echo got it"])], {
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(second.stdout, "got it\n");
      assert.equal(second.stderr, "");
      // While one holds it, the next says it waits.
      const held = spawnSync(
        "bash",
        [
          "-c",
          `flock ${tmp}/lock sleep 1 & sleep 0.2; bash ${script(["take_lock", "echo after"])}`,
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(held.stdout, "after\n");
      assert.ok(held.stderr.includes("waiting for it"), held.stderr);
    } finally {
      process.kill(left);
    }
  });
});

/** A Redis that knows the few commands the proxy is asked here. */
function fakeRedis(): net.Server {
  const store = new Map<string, string>();
  const bulk = (v: string | undefined) =>
    v === undefined ? "$-1\r\n" : `$${Buffer.byteLength(v)}\r\n${v}\r\n`;
  return net.createServer((socket) => {
    let queued: string[][] | null = null;
    const answer = ([name, key, val]: string[]): string => {
      if (name === "SET") return (store.set(key!, val!), "+OK\r\n");
      if (name === "GET") return bulk(store.get(key!));
      if (name === "INCR") {
        const n = Number(store.get(key!) ?? 0) + 1;
        store.set(key!, String(n));
        return `:${n}\r\n`;
      }
      return `-ERR unknown command '${name}'\r\n`;
    };
    socket.on("data", (data) => {
      const lines = data.toString("utf8").split("\r\n");
      for (let i = 0; i < lines.length && lines[i]!.startsWith("*"); ) {
        const n = Number(lines[i]!.slice(1));
        const args = Array.from({ length: n }, (_, k) => lines[i + 2 + 2 * k]!);
        i += 1 + 2 * n;
        if (args[0] === "MULTI") {
          queued = [];
          socket.write("+OK\r\n");
        } else if (args[0] === "EXEC") {
          const replies = queued!.map(answer);
          queued = null;
          socket.write(`*${replies.length}\r\n${replies.join("")}`);
        } else if (queued) {
          queued.push(args);
          socket.write("+QUEUED\r\n");
        } else socket.write(answer(args));
      }
    });
  });
}

const listen = (server: net.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as net.AddressInfo).port),
    ),
  );

describe("the Redis REST proxy of a sandbox", () => {
  let redis: net.Server;
  let proxy: ChildProcess;
  let base: string;

  beforeEach(async () => {
    redis = fakeRedis();
    const redisPort = await listen(redis);
    const probe = net.createServer();
    const port = await listen(probe);
    await new Promise((r) => probe.close(r));
    base = `http://127.0.0.1:${port}`;
    proxy = spawn(process.execPath, [SHIM], {
      env: {
        SRH_TOKEN: "t",
        SRH_PORT: String(port),
        REDIS_PORT: String(redisPort),
      },
    });
    for (let i = 0; i < 100; i += 1) {
      const up = await fetch(base).then(
        () => true,
        () => false,
      );
      if (up) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the proxy did not start");
  });

  afterEach(async () => {
    proxy.kill();
    await new Promise((r) => redis.close(r));
  });

  const post = async (
    url: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    const r = await fetch(`${base}${url}`, {
      method: "POST",
      headers: { authorization: "Bearer t", ...headers },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as unknown };
  };

  it("answers a command, a pipeline and a transaction as Upstash does", async () => {
    assert.deepEqual(await post("/", ["SET", "k", "né"]), {
      status: 200,
      body: { result: "OK" },
    });
    assert.deepEqual(await post("/", ["GET", "k"]), {
      status: 200,
      body: { result: "né" },
    });
    assert.deepEqual(
      await post("/pipeline", [["GET", "missing"], ["NOPE"], ["INCR", "n"]]),
      {
        status: 200,
        body: [
          { result: null },
          { error: "ERR unknown command 'NOPE'" },
          { result: 1 },
        ],
      },
    );
    assert.deepEqual(
      await post("/multi-exec", [
        ["INCR", "n"],
        ["GET", "k"],
      ]),
      {
        status: 200,
        body: [{ result: 2 }, { result: "né" }],
      },
    );
  });

  it("answers strings in base64 when asked, but never OK", async () => {
    const h = { "upstash-encoding": "base64" };
    await post("/", ["SET", "k", "v"], h);
    assert.deepEqual((await post("/", ["GET", "k"], h)).body, {
      result: Buffer.from("v").toString("base64"),
    });
    assert.deepEqual((await post("/", ["SET", "k", "w"], h)).body, {
      result: "OK",
    });
  });

  it("asks for the token", async () => {
    const r = await fetch(base, {
      method: "POST",
      headers: { authorization: "Bearer other" },
      body: '["GET","k"]',
    });
    assert.equal(r.status, 401);
  });
});
