import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import {
  checkpointForProvision,
  checkpointId,
  checkpointScript,
  checkpointSubject,
  CHECKPOINTS_PER_PERSON,
  createCheckpoint,
  discardRestore,
  discardScript,
  KEEP_CHECKOUT,
  deleteCheckpoint,
  listCheckpoints,
  readCheckpoint,
  restoreCheckpoint,
  restoreScript,
  runningCheckpointImages,
  takeCheckpoint,
  type CheckpointMeta,
  type CheckpointSubject,
} from "../../src/container/checkpoint.ts";
import { provision } from "../../src/container/single-container.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { sha256 } from "../../src/shared/values.ts";
import { localRunner } from "../../src/transport/local.ts";
import type { SshRunner, SshTarget } from "../../src/transport/ssh.ts";
import { stateFor } from "../../src/infra/state.ts";
import { buildContainerModel } from "../../src/pod/build.ts";
import { folderObjects } from "../../src/providers/state/objects.ts";
import { planContainer } from "../../src/plan/plan.ts";
import { HostSpecSchema, type HostSpec } from "../../src/schema/host.ts";
import {
  containerFake,
  findScript,
  heredocFile,
  loadInput,
  podInputFor,
  podRecordFixture,
  podOn,
} from "./helpers.ts";

/**
 * POD CHECKPOINTS (container/checkpoint.ts): one developer container saved into the host's state
 * home and put back, on the same host or another, in the gateway backup's format. The scripts are
 * pinned here and their output read through a fake runner; the live block (`HQ_LIVE_DOCKER=1`)
 * runs the same scripts against this machine's Docker: a container is checkpointed, then restored
 * under another project, and its clone, database and image changes are read back.
 */

const thisMachine = (): HostSpec =>
  HostSpecSchema.parse({
    id: "here",
    namePrefix: "here",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local", local: { port: 8080 } },
    ingress: { provider: "none" },
    access: { provider: "none" },
    image: { namespace: "localhost/hq" },
    dns: { provider: "manual", zones: ["localhost"] },
    secrets: { provider: "orchestrator" },
    state: { backend: "file" },
  });

const SUBJECT: CheckpointSubject = {
  project: "alice-hello",
  container: "alice-hello-app-1",
  repo: {
    name: "hello",
    slug: "acme/hello",
    url: "https://github.com/acme/hello",
  },
  volumes: { clone: "repo-data", database: "postgres-data" },
};

const target = {
  host: "127.0.0.1",
  user: "root",
  transport: "local",
} as unknown as SshTarget;

/** A runner that answers each script with `answer(script)` and keeps what it ran. */
function fakeRunner(answer: (script: string) => string): SshRunner & {
  scripts: string[];
} {
  const scripts: string[] = [];
  return {
    scripts,
    async run(_t, script, opts) {
      scripts.push(script);
      const out = answer(script);
      for (const l of out.split("\n")) opts?.log?.(l);
      return out;
    },
    async waitReady() {},
  };
}

/** What the checkpoint script prints for `archive`. */
function sent(archive: Buffer, extra = ""): string {
  const b64 = (archive.toString("base64").match(/.{1,76}/g) ?? []).join("\n");
  return `${extra}@@HQ-IMAGE@@ localhost/hq/factory-base:6
@@HQ-HOLDS@@ 3 1 10240 20480 40960
@@HQ-SHA256@@ ${sha256(archive)} ${archive.length}
@@HQ-ARCHIVE-BEGIN@@
${b64}
@@HQ-ARCHIVE-END@@
`;
}

function meta(over: Partial<CheckpointMeta> = {}): CheckpointMeta {
  return {
    version: 1,
    id: "alice-hello-20261218t001500z",
    user: "alice",
    host: "here",
    project: SUBJECT.project,
    container: SUBJECT.container,
    repo: SUBJECT.repo,
    image: "localhost/hq/factory-base:6",
    createdAt: "2026-12-18T00:15:00.000Z",
    archive: { sha256: "", bytes: 0 },
    holds: { changed: 3, deleted: 1, changes: 1, clone: 2, database: 3 },
    ...over,
  };
}

/** Puts a checkpoint into `dir`'s objects as `createCheckpoint` does. */
async function store(dir: string, m: CheckpointMeta, archive: Buffer) {
  const objects = folderObjects(dir);
  const full = {
    ...m,
    archive: { sha256: sha256(archive), bytes: archive.length },
  };
  await objects.put(`hq-checkpoints/${m.user}/${m.id}.tar.gz`, archive);
  await objects.put(
    `hq-checkpoints/${m.user}/${m.id}.json`,
    Buffer.from(JSON.stringify(full)),
  );
  return { objects, meta: full };
}

let tmp: string;

/** A file state kept under the test's own folder: the data folder, and a config folder for the binary's tools. */
const stateEnv = (dir: string): NodeJS.ProcessEnv => ({
  XDG_DATA_HOME: dir,
  XDG_CONFIG_HOME: path.join(dir, "config"),
});
/** The folder of the state inside that home: where the objects are. */
const stateFolderOf = (dir: string): string =>
  stateFor(thisMachine(), stateEnv(dir)).backendUrl.replace(/^file:\/\//, "");
beforeEach(() => {
  tmp = tempDir("hq-checkpoint-");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("what a checkpoint is taken of", () => {
  it("a lone container: its app container and its clone and database volumes", async () => {
    const input = await loadInput("minimal", "alice");
    const s = checkpointSubject(input);
    assert.equal(s.container, `${s.project}-app-1`);
    assert.deepEqual(s.volumes, {
      clone: "repo-data",
      database: "postgres-data",
    });
    assert.equal(s.service, undefined);
  });

  it("a pod: the member --entry names, else the selected one, with its own volumes", () => {
    const input = podOn(thisMachine());
    const selected = checkpointSubject(input);
    assert.equal(selected.repo.slug, "acme/other");
    const hello = checkpointSubject(input, "acme/hello");
    const m = input.members.find((x) => x.plan.slug === "acme/hello")!;
    assertParts(hello, {
      project: input.pod.project,
      container: m.plan.container,
      service: m.plan.service,
      volumes: {
        clone: `${m.plan.service}-repo-data`,
        database: `${m.plan.service}-postgres-data`,
      },
    });
    assert.deepEqual(
      [hello.volumes.clone, hello.volumes.database].filter(
        (x) => !m.plan.volumes.includes(x),
      ),
      [],
    );
    assert.throws(() => checkpointSubject(input, "acme/nope"), {
      message: /not a container member/,
    });
  });

  it("an id names the container and the time, lowercase, fit for a Docker tag and a state key", () => {
    const id = checkpointId(
      { ...SUBJECT, project: "Alice-hello", service: "web" },
      new Date("2026-12-18T00:15:00.123Z"),
    );
    assert.equal(id, "alice-hello-web-20261218t001500z");
  });
});

describe("the host scripts", () => {
  const script = checkpointScript({
    subject: SUBJECT,
    id: "alice-hello-20261218t001500z",
    head: '{"version":1',
  });

  it("stops the container for the copy and starts it again whatever happens", () => {
    assert.match(script, /trap cleanup EXIT/);
    assert.match(script, /if \[ "\$running" = true \]; then docker stop "\$c"/);
    // Started again before the archive is packed and sent, and on the way out.
    assert.ok(script.indexOf("\nagain\n") > 0);
    assert.ok(
      script.indexOf("\nagain\n") <
        script.indexOf('send_archive "$work/archive"'),
    );
    assert.match(script, /cleanup\(\) \{[^}]*\n {2}again\n\}/);
  });

  it("is an image commit: the changed paths come from `docker commit`, never from under a mount or the runtime's own", () => {
    assert.match(script, /docker diff "\$c"/);
    assert.match(script, /docker commit "\$c" "\$snap"/);
    assert.match(
      script,
      /--entrypoint tar "\$snap" -C \/ --numeric-owner --no-recursion -cf - -T -/,
    );
    assert.match(script, /\{\{range \.Mounts\}\}/);
    assert.match(script, /proc\|sys\|dev\|run\|tmp/);
    assert.ok(script.includes('docker image rm "$snap"'), script);
  });

  it("copies the clone and the database volumes, read-only, and nothing else", () => {
    assert.ok(script.includes('-v "alice-hello_repo-data:/v:ro"'), script);
    assert.ok(script.includes('-v "alice-hello_postgres-data:/v:ro"'), script);
    assert.doesNotMatch(script, /tailscale-state|ssh-keys|docker-data/);
  });

  it("marks the clone so the next boot keeps its branch, before the clone is copied", () => {
    const mark = script.indexOf(`: > /v/${KEEP_CHECKOUT}`);
    assert.equal(KEEP_CHECKOUT, ".git/hq-keep-checkout");
    assert.ok(mark > 0);
    assert.ok(mark < script.indexOf('-v "alice-hello_repo-data:/v:ro"'));
    assert.ok(mark < script.indexOf("\nagain\n"));
    // The entrypoint reads the same name.
    const entrypoint = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../../images/entrypoint.sh"),
      "utf8",
    );
    assert.ok(
      entrypoint.includes(`"$CFG_REPO_DIR/${KEEP_CHECKOUT}"`),
      entrypoint,
    );
  });

  it("leaves out what the engine wrote for its own boot: the broker credential file and the env file", () => {
    // The broker capability lives in /run/factory, which the image diff never lists.
    assert.ok(script.includes("^/(proc|sys|dev|run|"), script);
    // The clone's copy: the env file (the resolved env.secrets) is excluded, by its exact path.
    const withEnv = checkpointScript({
      subject: { ...SUBJECT, envFile: "./config/.env.dev" },
      id: "alice-hello-20261218t001500z",
      head: "{",
    });
    assert.ok(
      withEnv.includes(
        "--numeric-owner --anchored --no-wildcards --exclude='./config/.env.dev' -cf - . > \"$work/c/volumes/clone.tar\"",
      ),
      withEnv,
    );
    // The database's copy has no such exclude.
    assert.ok(
      withEnv.includes(
        '-C /v --numeric-owner -cf - . > "$work/c/volumes/database.tar"',
      ),
      withEnv,
    );
  });

  it("refuses a container that runs a restored image before it stops anything", () => {
    const refuse = script.indexOf(
      'case "$image" in localhost/hq-checkpoint/*) echo "@@HQ-RESTORED-IMAGE@@ $image"; exit 0',
    );
    assert.ok(refuse > 0);
    assert.ok(refuse < script.indexOf('docker stop "$c"'));
  });

  it("refuses data over the format's limits before it sends anything", () => {
    assert.match(script, /-gt 536870912 \]; then echo "@@HQ-TOO-BIG@@/);
    assert.match(script, /-gt 268435456 \]; then echo "@@HQ-TOO-BIG@@/);
  });

  it("a restore checks the sum and refuses a container or a volume that exists, before it makes anything", () => {
    const archive = gzipSync(Buffer.from("x"));
    const r = restoreScript({
      subject: SUBJECT,
      id: "alice-hello-20261218t001500z",
      base: "localhost/hq/factory-base:6",
      archive,
    });
    const sum = r.indexOf(`${sha256(archive)} ${archive.length}`);
    const exists = r.indexOf("docker volume inspect 'alice-hello_repo-data'");
    const create = r.indexOf("docker volume create");
    assert.ok(sum > 0);
    assert.ok(exists > sum);
    assert.ok(create > exists);
    assert.ok(r.includes("docker inspect 'alice-hello-app-1'"), r);
    // Compose's own labels, so the provision takes the volumes as the project's.
    assert.ok(
      r.includes(
        "--label com.docker.compose.project='alice-hello' --label com.docker.compose.volume='repo-data'",
      ),
      r,
    );
    // What it made goes again when it does not finish; never what it found.
    assert.match(r, /if \[ "\$finished" != yes \]/);
    assert.match(r, /made="\$made alice-hello_repo-data"/);
    assert.ok(
      r.includes("localhost/hq-checkpoint/alice-hello-20261218t001500z:1"),
      r,
    );
    // Only the names a checkpoint holds are unpacked.
    assert.match(r, /case "\$n" in checkpoint\.json\|image\/\|/);
  });
});

describe("a restore: a retry, a login, taking it back", () => {
  const id = "alice-hello-20261218t001500z";
  const archive = gzipSync(Buffer.from("x"));
  const base = "ghcr.io/acme/base:1";
  const registry = { host: "ghcr.io", user: "alice", token: "pull-TOKEN-1" };
  const script = (over: Partial<Parameters<typeof restoreScript>[0]> = {}) =>
    restoreScript({ subject: SUBJECT, id, base, archive, ...over });

  it("logs in to the base image's registry before it pulls, and to no other", () => {
    const r = script({ registry });
    const login = r.indexOf(
      "docker login 'ghcr.io' -u 'alice' --password-stdin",
    );
    assert.ok(login > 0);
    assert.ok(r.includes("printf '%s' 'pull-TOKEN-1' | docker login"), r);
    assert.ok(login < r.indexOf('docker pull --quiet "$base"'));
    // The token goes only to the registry that serves the image.
    assert.ok(
      !script({
        registry: { ...registry, host: "registry.example.com" },
      }).includes("docker login"),
    );
    assert.ok(!script().includes("docker login"));
  });

  it("labels what it makes, and takes a restore of the same checkpoint as it is (a retry)", () => {
    const r = script();
    assert.ok(r.includes(`--label 'hq.checkpoint=${id}'`), r);
    const retry = r.indexOf("@@HQ-REUSED@@");
    assert.ok(retry > 0);
    // Decided before the refusal of a container or a volume that exists, and only for the same label.
    assert.ok(retry < r.indexOf("@@HQ-EXISTS@@ container"));
    assert.ok(
      r.includes(
        `docker volume inspect -f '{{index .Labels "hq.checkpoint"}}' 'alice-hello_repo-data'`,
      ),
      r,
    );
    assert.match(
      r,
      /\[ "\$mine" = yes \] && \{ \[ -z "\$cur" \] \|\| \[ "\$cur" = "\$image" \]; \}/,
    );
  });

  it("answers made, or reused (nothing to take back), and refuses what is not its own", async () => {
    const run = (out: string) =>
      restoreCheckpoint(
        thisMachine(),
        { ssh: fakeRunner(() => out), log: () => {} },
        target,
        {
          meta: meta({ image: base }),
          archive,
          subject: SUBJECT,
          image: "i",
        },
        registry,
      );
    assert.deepEqual(await run("@@HQ-RESTORED@@ i\n"), { made: true });
    assert.deepEqual(await run("@@HQ-REUSED@@ i\n"), { made: false });
    await assert.rejects(run("@@HQ-NO-BASE@@\n"), {
      message: /does not have the image.*cannot pull it.*pull token/,
    });
  });

  it("takes back the image and the labelled volumes, unless the container exists", async () => {
    const d = discardScript({ subject: SUBJECT, id });
    const kept = d.indexOf("@@HQ-KEPT@@");
    assert.ok(d.includes("docker container inspect 'alice-hello-app-1'"), d);
    assert.ok(kept > 0);
    assert.ok(kept < d.indexOf("docker volume rm"));
    // Only what carries this checkpoint's label.
    assert.ok(d.includes(`= '${id}' ]; then docker volume rm`), d);
    assert.ok(d.includes(`= '${id}' ]; then docker image rm`), d);
    const r = { meta: meta(), archive, subject: SUBJECT, image: "i" };
    const deps = (out: string) => ({
      ssh: fakeRunner(() => out),
      log: () => {},
    });
    assert.equal(
      await discardRestore(deps("@@HQ-RESTORED@@\n"), target, r),
      true,
    );
    assert.equal(await discardRestore(deps("@@HQ-KEPT@@\n"), target, r), false);
  });

  it("reads which containers run a checkpoint's image, and nothing else", async () => {
    const ssh = fakeRunner(
      () =>
        "@@HQ-CHECKPOINT-IMAGES@@ a-1=localhost/hq-checkpoint/x:1 b-1=localhost/evil:1 c-1=localhost/hq-checkpoint/y z:1\n",
    );
    const found = await runningCheckpointImages(
      { ssh, log: () => {} },
      target,
      ["a-1", "b-1"],
    );
    assert.deepEqual([...found], [["a-1", "localhost/hq-checkpoint/x:1"]]);
    assert.ok(ssh.scripts[0]?.includes("for c in 'a-1' 'b-1'; do"));
    const none = await runningCheckpointImages(
      { ssh: fakeRunner(() => "@@HQ-CHECKPOINT-IMAGES@@\n"), log: () => {} },
      target,
      ["a-1"],
    );
    assert.equal(none.size, 0);
  });
});

describe("taking one: what the host sends", () => {
  const spec = thisMachine();
  const c = { subject: SUBJECT, id: "alice-hello-20261218t001500z", head: "{" };

  it("reads the image, what it holds and the archive, and never logs the archive", async () => {
    const archive = gzipSync(Buffer.from("a checkpoint"));
    const logs: string[] = [];
    const r = await takeCheckpoint(
      spec,
      {
        ssh: fakeRunner(() => sent(archive, "stopped\n")),
        log: (l) => logs.push(l),
      },
      target,
      c,
    );
    assert.equal(r.archive.equals(archive), true);
    assert.equal(r.image, "localhost/hq/factory-base:6");
    assert.deepEqual(r.holds, {
      changed: 3,
      deleted: 1,
      changes: 10240,
      clone: 20480,
      database: 40960,
    });
    assert.deepEqual(logs, ["stopped", ""]);
  });

  it("refuses an archive that arrived damaged (a stray line inside it)", async () => {
    const archive = gzipSync(Buffer.from("a checkpoint"));
    const damaged = sent(archive).replace(
      "@@HQ-ARCHIVE-BEGIN@@\n",
      "@@HQ-ARCHIVE-BEGIN@@\nwarning\n",
    );
    await assert.rejects(
      takeCheckpoint(
        spec,
        { ssh: fakeRunner(() => damaged), log: () => {} },
        target,
        c,
      ),
      { message: /did not arrive intact/ },
    );
  });

  it("refuses a container that runs a restored image, with the reason", async () => {
    await assert.rejects(
      takeCheckpoint(
        spec,
        {
          ssh: fakeRunner(
            () => "@@HQ-RESTORED-IMAGE@@ localhost/hq-checkpoint/x:1\n",
          ),
          log: () => {},
        },
        target,
        c,
      ),
      {
        message:
          /runs localhost\/hq-checkpoint\/x:1, the image a checkpoint restore made.*nothing was stopped/,
      },
    );
  });

  it("names what is missing, and the limits", async () => {
    const run = (out: string) =>
      takeCheckpoint(
        spec,
        { ssh: fakeRunner(() => out), log: () => {} },
        target,
        c,
      );
    await assert.rejects(run("@@HQ-NO-CONTAINER@@\n"), {
      message: /has no container alice-hello-app-1/,
    });
    await assert.rejects(run("@@HQ-NO-VOLUME@@ alice-hello_postgres-data\n"), {
      message: /no volume alice-hello_postgres-data/,
    });
    await assert.rejects(
      run(
        "@@HQ-IMAGE@@ x\n@@HQ-HOLDS@@ 1 0 1 1 999999999\n@@HQ-TOO-BIG@@ 999999999\n",
      ),
      { message: /more than one checkpoint carries/ },
    );
  });
});

describe("the state home", () => {
  it("lists a person's checkpoints, reads one checked against its sum, and deletes it", async () => {
    const archive = gzipSync(Buffer.from("a checkpoint"));
    const { objects, meta: m } = await store(tmp, meta(), archive);
    await store(
      tmp,
      meta({ id: "bob-hello-20261218t001500z", user: "bob" }),
      archive,
    );
    assert.deepEqual(
      (await listCheckpoints(objects, "Alice")).map((x) => x.id),
      [m.id],
    );
    const read = await readCheckpoint(objects, "alice", m.id);
    assert.equal(read.archive.equals(archive), true);
    // Another person's checkpoint is not there for this one.
    await assert.rejects(
      readCheckpoint(objects, "alice", "bob-hello-20261218t001500z"),
      { message: /alice has no checkpoint bob-hello/ },
    );
    assert.equal(await deleteCheckpoint(objects, "alice", m.id), true);
    assert.deepEqual(await listCheckpoints(objects, "alice"), []);
    assert.deepEqual(
      fs.readdirSync(path.join(tmp, "hq-checkpoints", "alice")),
      [],
    );
    assert.equal(await deleteCheckpoint(objects, "alice", m.id), false);
  });

  it("refuses an archive that is not the one it was written with", async () => {
    const archive = gzipSync(Buffer.from("a checkpoint"));
    const { objects, meta: m } = await store(tmp, meta(), archive);
    await objects.put(
      `hq-checkpoints/alice/${m.id}.tar.gz`,
      gzipSync(Buffer.from("another")),
    );
    await assert.rejects(readCheckpoint(objects, "alice", m.id), {
      message: /not the one it was written with/,
    });
  });

  it("refuses an id that is no checkpoint id (no path into the home)", async () => {
    await assert.rejects(
      readCheckpoint(folderObjects(tmp), "alice", "../app/x"),
      { message: /not a checkpoint id/ },
    );
  });

  it("they are kept beside the host's state: in its folder, or in its bucket", () => {
    const file = stateFor(thisMachine(), stateEnv(tmp));
    assert.equal(file.objects({}).where, stateFolderOf(tmp));
    const aws = HostSpecSchema.parse({
      ...yaml.parse(yaml.stringify(thisMachine())),
      state: {
        backend: "s3",
        region: "eu-west-1",
        bucket: "acme-state",
        app: "x",
      },
    });
    assert.ok(stateFor(aws, {}).objects({}).where.includes("acme-state"));
  });

  it("refuses a new checkpoint at the cap, before anything on the host is stopped", async () => {
    const input = {
      ...(await loadInput("minimal", "alice")),
      spec: thisMachine(),
    };
    const archive = gzipSync(Buffer.from("x"));
    const dir = stateFolderOf(tmp);
    for (let i = 0; i < CHECKPOINTS_PER_PERSON; i++)
      await store(
        dir,
        meta({
          id: `alice-hello-2026121${i}t000000z`,
          createdAt: `2026-12-1${i}`,
        }),
        archive,
      );
    const ssh = fakeRunner(() => {
      throw new Error("the host was reached");
    });
    const f = await containerFake();
    await assert.rejects(
      createCheckpoint(input, {
        ...f.deps,
        ssh,
        env: stateEnv(tmp),
      }),
      {
        message:
          /holds 5 checkpoints, the most one person keeps \(5\); nothing was stopped/,
      },
    );
    assert.deepEqual(ssh.scripts, []);
  });
});

describe("putting one back", () => {
  it("only into this person's provision of the same repository", async () => {
    const input = {
      ...(await loadInput("minimal", "alice")),
      spec: thisMachine(),
    };
    const archive = gzipSync(Buffer.from("x"));
    const dir = stateFolderOf(tmp);
    const repo = checkpointSubject(input).repo;
    await store(dir, meta({ repo }), archive);
    await store(
      dir,
      meta({
        id: "alice-other-20261218t001500z",
        repo: { name: "other", slug: "acme/other" },
      }),
      archive,
    );
    const deps = { env: stateEnv(tmp), fetch: fetch as never };
    const r = await checkpointForProvision(
      input,
      deps,
      "alice-hello-20261218t001500z",
    );
    assert.equal(r.subject.container, checkpointSubject(input).container);
    assert.equal(
      r.image,
      "localhost/hq-checkpoint/alice-hello-20261218t001500z:1",
    );
    await assert.rejects(
      checkpointForProvision(input, deps, "alice-other-20261218t001500z"),
      { message: /is of acme\/other, which this provision does not run/ },
    );
    await assert.rejects(
      checkpointForProvision(
        { ...input, user: "bob" },
        deps,
        "alice-hello-20261218t001500z",
      ),
      { message: /bob has no checkpoint/ },
    );
  });

  it("a pod: the member of the checkpoint's repository", async () => {
    const input = podOn(thisMachine());
    const subject = checkpointSubject(input, "acme/hello");
    await store(
      stateFolderOf(tmp),
      meta({ repo: subject.repo }),
      gzipSync(Buffer.from("x")),
    );
    const r = await checkpointForProvision(
      input,
      { env: stateEnv(tmp), fetch: fetch as never },
      "alice-hello-20261218t001500z",
    );
    assert.deepEqual(r.subject, subject);
  });

  it("the container runs the restored image, never pulled", async () => {
    const input = await loadInput("minimal", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const model = buildContainerModel({
      manifest: input.manifest,
      plan,
      containerDir: "/x",
      reservedNames: [],
      image: "localhost/hq-checkpoint/alice-hello-20261218t001500z:1",
    });
    assertParts(model.containers[0], {
      image: "localhost/hq-checkpoint/alice-hello-20261218t001500z:1",
      pull: "never",
    });
  });

  it("a provision puts the checkpoint on the host before compose creates the container", async () => {
    const f = await containerFake({
      sshHook: (script) =>
        script.includes("--from-checkpoint: the container's image and volumes")
          ? "@@HQ-RESTORED@@ localhost/hq-checkpoint/x:1\n"
          : undefined,
    });
    const subject = checkpointSubject(f.input);
    const id = `${subject.project}-20261218t001500z`;
    await provision(f.input, f.deps, {
      checkpoint: {
        meta: meta({
          id,
          project: subject.project,
          container: subject.container,
        }),
        archive: gzipSync(Buffer.from("x")),
        subject,
        image: `localhost/hq-checkpoint/${id}:1`,
      },
    });
    const scripts = f.sshScripts.map((s) => s.script);
    const restore = scripts.findIndex((s) =>
      s.includes("--from-checkpoint: the container's image and volumes"),
    );
    const up = scripts.findIndex((s) => s.includes(" up -d --force-recreate"));
    assert.ok(restore >= 0);
    assert.ok(up > restore);
    assert.ok(scripts[up]?.includes(`image: localhost/hq-checkpoint/${id}:1`));
    assert.ok(scripts[up]?.includes("pull_policy: never"));
  });

  const RESTORE_MARK = "--from-checkpoint: the container's image and volumes";
  const DISCARD_MARK = "take back what the restore made";
  const IMAGES_MARK = "the checkpoint images the containers run";
  const CKPT_ID = "dev-alice-20261218t001500z";
  const CKPT_IMAGE = `localhost/hq-checkpoint/${CKPT_ID}:1`;

  it("a provision that fails after the restore takes back what the restore made (a lone container)", async () => {
    const f = await containerFake({
      sshHook: (script) => {
        if (script.includes(RESTORE_MARK)) return "@@HQ-RESTORED@@ i\n";
        if (script.includes(DISCARD_MARK)) return "@@HQ-RESTORED@@\n";
        if (script.includes(" up -d --force-recreate"))
          throw new Error("compose up failed");
        return undefined;
      },
    });
    const subject = checkpointSubject(f.input);
    await assert.rejects(
      provision(f.input, f.deps, {
        checkpoint: {
          meta: meta({ id: CKPT_ID, project: subject.project }),
          archive: gzipSync(Buffer.from("x")),
          subject,
          image: CKPT_IMAGE,
        },
      }),
      { message: /compose up failed/ },
    );
    const scripts = f.sshScripts.map((x) => x.script);
    const restore = scripts.findIndex((x) => x.includes(RESTORE_MARK));
    const discard = scripts.findIndex((x) => x.includes(DISCARD_MARK));
    assert.ok(restore >= 0);
    assert.ok(discard > restore);
    assert.ok(scripts[discard]?.includes("hq.checkpoint"));
  });

  it("a retry that finds its own restore leaves it, and a failure after it takes nothing back", async () => {
    const f = await containerFake({
      sshHook: (script) => {
        if (script.includes(RESTORE_MARK))
          return `@@HQ-REUSED@@ ${CKPT_IMAGE}\n`;
        if (script.includes(" up -d --force-recreate"))
          throw new Error("compose up failed");
        return undefined;
      },
    });
    const subject = checkpointSubject(f.input);
    await assert.rejects(
      provision(f.input, f.deps, {
        checkpoint: {
          meta: meta({ id: CKPT_ID, project: subject.project }),
          archive: gzipSync(Buffer.from("x")),
          subject,
          image: CKPT_IMAGE,
        },
      }),
      { message: /compose up failed/ },
    );
    assert.equal(
      f.sshScripts.some((x) => x.script.includes(DISCARD_MARK)),
      false,
    );
  });

  it("a plain provision of a restored container keeps its image (a lone container)", async () => {
    const probe = await containerFake();
    const container = checkpointSubject(probe.input).container;
    const f = await containerFake({
      sshHook: (script) =>
        script.includes(IMAGES_MARK)
          ? `@@HQ-CHECKPOINT-IMAGES@@ ${container}=${CKPT_IMAGE}\n`
          : undefined,
    });
    await provision(f.input, f.deps);
    const up = f.sshScripts
      .map((x) => x.script)
      .find((x) => x.includes(" up -d --force-recreate"))!;
    assert.ok(up.includes(`image: ${CKPT_IMAGE}`), up);
    assert.ok(up.includes("pull_policy: never"), up);
    // Nothing was restored, so nothing is taken back either.
    assert.equal(
      f.sshScripts.some((x) => x.script.includes(RESTORE_MARK)),
      false,
    );
  });

  it("a pod: a provision for another reason keeps the restored member's image, and the unattended sync does not report it stale", async () => {
    const probe = await containerFake();
    const container = checkpointSubject(podInputFor(probe)).container;
    const hook = (script: string) =>
      script.includes(IMAGES_MARK)
        ? `@@HQ-CHECKPOINT-IMAGES@@ ${container}=${CKPT_IMAGE}\n`
        : undefined;
    const f = await containerFake({ sshHook: hook });
    await provisionPod(podInputFor(f), f.deps);
    const compose = heredocFile(
      findScript(f, "pod-selected="),
      "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml.tmp",
    );
    assert.ok(compose.includes(`image: ${CKPT_IMAGE}`), compose);
    // The other member keeps the repository's image.
    assert.equal(
      compose.match(/image: localhost\/hq-checkpoint\//g)?.length,
      1,
    );

    const g = await containerFake({
      sshHook: hook,
      hostRecord: await podRecordFixture(),
    });
    await provisionPod(podInputFor(g), g.deps, { unattended: true });
    const sync = findScript(g, "image_moved");
    assert.ok(
      sync.includes(`image_moved '${container}' '${CKPT_IMAGE}'`),
      sync,
    );
  });

  it("a pod: a provision that fails after the restore takes back what the restore made", async () => {
    const f = await containerFake({
      sshHook: (script) => {
        if (script.includes(RESTORE_MARK)) return "@@HQ-RESTORED@@ i\n";
        if (script.includes(DISCARD_MARK)) return "@@HQ-RESTORED@@\n";
        if (script.includes("pod-selected=")) throw new Error("compose failed");
        return undefined;
      },
    });
    const input = podInputFor(f);
    const subject = checkpointSubject(input);
    await assert.rejects(
      provisionPod(input, f.deps, {
        checkpoint: {
          meta: meta({ id: CKPT_ID, project: subject.project }),
          archive: gzipSync(Buffer.from("x")),
          subject,
          image: CKPT_IMAGE,
        },
      }),
      { message: /compose failed/ },
    );
    const scripts = f.sshScripts.map((x) => x.script);
    assert.ok(
      scripts.findIndex((x) => x.includes(DISCARD_MARK)) >
        scripts.findIndex((x) => x.includes(RESTORE_MARK)),
    );
  });

  it("refuses a host that already holds the container's data, and changes nothing", async () => {
    const out = "@@HQ-EXISTS@@ volume alice-hello_repo-data\n";
    await assert.rejects(
      restoreCheckpoint(
        thisMachine(),
        { ssh: fakeRunner(() => out), log: () => {} },
        target,
        {
          meta: meta(),
          archive: gzipSync(Buffer.from("x")),
          subject: SUBJECT,
          image: "i",
        },
      ),
      {
        message:
          /already has the volume alice-hello_repo-data, and a restore never writes over/,
      },
    );
  });
});

/**
 * LIVE, opt-in (`HQ_LIVE_DOCKER=1`, Docker on this machine and a Debian image, `HQ_LIVE_IMAGE`,
 * default `debian:bookworm-slim`): a container with a clone and a database volume is changed (a user
 * added, a file in root's home, a file of the image removed), checkpointed, and restored under
 * another project; what the restored image and volumes hold is read back. The engine's own credential
 * files (a broker.env in the home, the env file in the clone) are planted and must not be in the
 * archive. A retry of the same restore leaves it as it is, a checkpoint of a restored container is
 * refused, and a discard takes the restore back only while no container exists. Everything it makes
 * is removed after.
 */
const live = process.env.HQ_LIVE_DOCKER === "1";
(live ? describe : describe.skip)(
  "live: checkpoint and restore on this machine's Docker",
  () => {
    const image = process.env.HQ_LIVE_IMAGE ?? "debian:bookworm-slim";
    const tag = `hqck${process.pid}`;
    const src: CheckpointSubject = {
      project: `${tag}src`,
      container: `${tag}src-app-1`,
      repo: { name: "hello" },
      volumes: { clone: "repo-data", database: "postgres-data" },
      envFile: ".env.local",
    };
    const dst: CheckpointSubject = {
      ...src,
      project: `${tag}dst`,
      container: `${tag}dst-app-1`,
    };
    const id = `${tag}-20261218t000000z`;
    const docker = (...args: string[]) => {
      const r = spawnSync("docker", args, { encoding: "utf8" });
      if (r.status !== 0)
        throw new Error(`docker ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    };
    const quiet = (...args: string[]) => spawnSync("docker", args);
    /** The names inside the archive and inside the two tars it holds (image changes and the clone). */
    const archiveNames = (archive: Buffer): string[] => {
      const dir = fs.mkdtempSync(path.join(tmp, "x-"));
      fs.writeFileSync(path.join(dir, "a.tar.gz"), archive);
      spawnSync("tar", ["-xzf", "a.tar.gz"], { cwd: dir });
      const list = (file: string) =>
        spawnSync("tar", ["-tf", file], { cwd: dir, encoding: "utf8" })
          .stdout.split("\n")
          .filter(Boolean);
      return [
        ...list("a.tar.gz"),
        ...list("image/changes.tar"),
        ...list("volumes/clone.tar"),
      ];
    };
    const local = { ...target, user: os.userInfo().username };

    after(() => {
      quiet("rm", "-f", src.container, dst.container);
      for (const p of [src.project, dst.project])
        quiet("volume", "rm", `${p}_repo-data`, `${p}_postgres-data`);
      quiet("image", "rm", `localhost/hq-checkpoint/${id}:1`);
    });

    it("the restored container has the same clone, database and image changes", async () => {
      docker("volume", "create", `${src.project}_postgres-data`);
      docker(
        "run",
        "-d",
        "--name",
        src.container,
        "-v",
        `${src.project}_repo-data:/home/dev/repo`,
        "-v",
        `${src.project}_postgres-data:/var/lib/postgresql`,
        image,
        "sleep",
        "600",
      );
      docker(
        "exec",
        src.container,
        "sh",
        "-c",
        "echo clone > /home/dev/repo/README && mkdir -p /var/lib/postgresql/16/main && echo row1 > /var/lib/postgresql/16/main/table && chown -R 999:999 /var/lib/postgresql/16 && echo note > /root/note && useradd -m bob && rm /etc/issue && mkdir -p /run/factory && echo SECRET-BROKER > /run/factory/broker.env && echo SECRET-ENV > /home/dev/repo/.env.local",
      );
      const taken = await takeCheckpoint(
        thisMachine(),
        { ssh: localRunner, log: () => {} },
        local,
        { subject: src, id, head: `{"id":"${id}"` },
      );
      assert.equal(
        taken.image,
        docker("inspect", "-f", "{{.Config.Image}}", src.container).trim(),
      );
      assert.equal(taken.holds.deleted, 1);
      // The engine's own credential files are in neither tar of the archive.
      const names = archiveNames(taken.archive);
      assert.ok(names.join("\n").includes("README"));
      for (const planted of ["broker.env", [".env", "local"].join(".")])
        assert.ok(!names.join("\n").includes(planted));
      // Started again after the copy.
      assert.equal(
        docker("inspect", "-f", "{{.State.Running}}", src.container).trim(),
        "true",
      );
      const r = {
        meta: meta({ id, image: taken.image }),
        archive: taken.archive,
        subject: dst,
        image: `localhost/hq-checkpoint/${id}:1`,
      };
      await restoreCheckpoint(
        thisMachine(),
        { ssh: localRunner, log: () => {} },
        local,
        r,
      );
      const read = docker(
        "run",
        "--rm",
        "-v",
        `${dst.project}_repo-data:/home/dev/repo`,
        "-v",
        `${dst.project}_postgres-data:/var/lib/postgresql`,
        r.image,
        "sh",
        "-c",
        "cat /home/dev/repo/README /var/lib/postgresql/16/main/table /root/note; stat -c %u /var/lib/postgresql/16/main/table; id -u bob; test -e /etc/issue && echo issue || echo no-issue; test -e /.hq-checkpoint && echo leftover || echo clean; test -e /run/factory/broker.env && echo broker || echo no-broker; test -e /home/dev/repo/.env.local && echo env || echo no-env",
      );
      assert.deepEqual(read.trim().split("\n"), [
        "clone",
        "row1",
        "note",
        "999",
        "1000",
        "no-issue",
        "clean",
        "no-broker",
        "no-env",
      ]);
      assert.ok(
        docker(
          "volume",
          "inspect",
          "-f",
          "{{json .Labels}}",
          `${dst.project}_repo-data`,
        ).includes(`"com.docker.compose.project":"${dst.project}"`),
      );
      // A retry of the same checkpoint on the same names finds its own restore and leaves it.
      assert.deepEqual(
        await restoreCheckpoint(
          thisMachine(),
          { ssh: localRunner, log: () => {} },
          local,
          r,
        ),
        { made: false },
      );
      // Another checkpoint onto the same names is refused, and leaves them as they are.
      await assert.rejects(
        restoreCheckpoint(
          thisMachine(),
          { ssh: localRunner, log: () => {} },
          local,
          { ...r, meta: { ...r.meta, id: `${id}b` }, image: `${r.image}b` },
        ),
        { message: /already has the volume/ },
      );
      assert.ok(docker("image", "inspect", "-f", "{{.Id}}", r.image));
      // The container runs the restored image: a later provision keeps it, a checkpoint of it is refused.
      docker(
        "run",
        "-d",
        "--name",
        dst.container,
        "-v",
        `${dst.project}_repo-data:/home/dev/repo`,
        "-v",
        `${dst.project}_postgres-data:/var/lib/postgresql`,
        r.image,
        "sleep",
        "600",
      );
      const running = await runningCheckpointImages(
        { ssh: localRunner, log: () => {} },
        local,
        [dst.container, src.container],
      );
      assert.deepEqual([...running], [[dst.container, r.image]]);
      await assert.rejects(
        takeCheckpoint(
          thisMachine(),
          { ssh: localRunner, log: () => {} },
          local,
          { subject: dst, id: `${id}c`, head: "{" },
        ),
        { message: /runs localhost\/hq-checkpoint\/.*nothing was stopped/ },
      );
      assert.equal(
        docker("inspect", "-f", "{{.State.Running}}", dst.container).trim(),
        "true",
      );
      // A retry with the container on that image still finds its restore.
      assert.deepEqual(
        await restoreCheckpoint(
          thisMachine(),
          { ssh: localRunner, log: () => {} },
          local,
          r,
        ),
        { made: false },
      );
      // Taking back stops at a container that exists; once it is gone it removes what the restore made.
      assert.equal(
        await discardRestore({ ssh: localRunner, log: () => {} }, local, r),
        false,
      );
      assert.ok(docker("image", "inspect", "-f", "{{.Id}}", r.image));
      quiet("rm", "-f", dst.container);
      assert.equal(
        await discardRestore({ ssh: localRunner, log: () => {} }, local, r),
        true,
      );
      assert.notEqual(quiet("image", "inspect", r.image).status, 0);
      assert.notEqual(
        quiet("volume", "inspect", `${dst.project}_repo-data`).status,
        0,
      );
    });
  },
);
