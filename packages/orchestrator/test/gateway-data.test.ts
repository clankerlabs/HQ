import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import * as gatewayData from "../src/host/gateway-data.ts";
import {
  assertHostRunsGateway,
  backupGatewayData,
  gatewayBackupScript,
  GatewayRestoreRefused,
  gatewayRestoreScript,
  restoreGatewayData,
  type GatewayBackup,
  type GatewayDataIo,
} from "../src/host/gateway-data.ts";
import { walkGatewayCopy } from "../src/host/gateway-copy-lifecycle.ts";
import { localRunner } from "../src/transport/local.ts";
import type { SshRunner, SshTarget } from "../src/transport/ssh.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * `hq gateway backup|restore` on a host (host/gateway-data.ts): the scripts run through the real
 * local runner, in bash, against a `docker` that stands in for the container engine. Its `run`
 * hands the gateway's own command (`gateway-server inventory|backup|restore`,
 * apps/gateway/src/server/backup.ts) a folder that stands for the volume, so the copy itself is the
 * gateway's; the gateway's own test (apps/gateway/test/backup-restore.test.ts) proves that a
 * real server finds its workspaces, boards and sign-ins after it. The fake records whether the
 * gateway was running when its data was read or written.
 */

/** The gateway's command, built here from its source: its own package may not be installed beside this one. */
const GATEWAY_PACKAGE = path.join(REPO_ROOT, "apps", "gateway");
const BUILT = tempDir("gateway-server-");
const GATEWAY_SERVER = path.join(BUILT, "dist", "gateway-server.js");
before(async () => {
  fs.copyFileSync(
    path.join(GATEWAY_PACKAGE, "package.json"),
    path.join(BUILT, "package.json"),
  );
  await build({
    entryPoints: [path.join(GATEWAY_PACKAGE, "src", "server", "cli.ts")],
    outfile: GATEWAY_SERVER,
    bundle: true,
    platform: "node",
    format: "esm",
    tsconfigRaw: {},
    external: ["workerd"],
    alias: {
      "@clankerlabs/common/core/lifecycle": path.join(
        REPO_ROOT,
        "packages/common/src/core/lifecycle.ts",
      ),
    },
  });
});
after(() => fs.rmSync(BUILT, { recursive: true, force: true }));

const FAKE_DOCKER = `#!/bin/bash
S="$FAKE_DOCKER_STATE"
case "$1" in
  inspect)
    case "$*" in
      *tools-door) [ -f "$S/tools-secret" ] || exit 1; echo "$S/tools-secret"; exit 0 ;;
      *" tools") [ -f "$S/tools-running" ] || exit 1; cat "$S/tools-running"; exit 0 ;;
    esac
    [ -f "$S/exists" ] || exit 1
    case "$*" in
      *Config.Image*) echo localhost/hq/factory-gateway:test ;;
      *State.Running*) cat "$S/running" ;;
      *State.Health*) cat "$S/health" 2>/dev/null || echo healthy ;;
    esac ;;
  "exec") echo "exec $4" >> "$S/events"; [ ! -f "$S/tools-broken" ] ;;
  stop) if [ "$4" = tools ]; then echo false > "$S/tools-running"; echo "stop tools" >> "$S/events"; exit 0; fi
    echo false > "$S/running"; echo stop >> "$S/events" ;;
  start) if [ "$2" = tools ]; then echo true > "$S/tools-running"; echo "start tools" >> "$S/events"; exit 0; fi
    echo true > "$S/running"; echo start >> "$S/events" ;;
  run)
    shift; mode=rw
    while [ $# -gt 0 ]; do
      case "$1" in
        --rm|-i) shift ;;
        -e) case "$2" in TOOLS_GATEWAY=*) export "$2"; export GATEWAY_TOOLS_SECRET_FILE="$S/tools-secret"; set -- "$@" --tools "$S/tools-volume" ;; esac; shift 2 ;;
        --network|--entrypoint|--user|--cap-drop|--cap-add) shift 2 ;;
        -v) case "$2" in *:/data:ro) mode=ro ;; esac; shift 2 ;;
        *) break ;;
      esac
    done
    shift
    echo "$1 $mode running=$(cat "$S/running")" >> "$S/events"
    # An image built before gateway-server had inventory, backup and restore: it knows none of them.
    if [ -n "\${FAKE_OLD_IMAGE:-}" ] && [ "$1" != serve ]; then echo "unknown command: $1"; echo "usage: gateway-server serve | config | version | help"; exit 2; fi
    if [ "$1" = inventory ] && [ -n "\${FAKE_INVENTORY:-}" ]; then echo "$FAKE_INVENTORY"; exit 0; fi
    exec node "$GATEWAY_SERVER" "$@" --data "$S/volume" ;;
  *) echo "fake docker: $*" >&2; exit 9 ;;
esac
`;

const OBJECT = (n: number) => `${String(n).repeat(64).slice(0, 64)}.sqlite`;

/** A SQLite database at `file` made by `sql`. */
function database(file: string, sql: string): void {
  const r = spawnSync(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec(process.argv[2]);
       db.close();`,
      file,
      sql,
    ],
    { env: { ...process.env, NODE_NO_WARNINGS: "1" }, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(r.stderr);
}

/** `n` rows of `insert`, as one statement each. */
const rows = (n: number, insert: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => insert(i)).join(";\n");

/**
 * A volume as a gateway leaves it: the namespaces' folders, and the objects it holds. A workspace
 * is a database (the first one holds `hooks` incoming hooks); the sign-in store is a database with
 * a row in `people` for each person who signed in (none is a store a refused token made) and a
 * row in `connections` for each connected service.
 */
function fillVolume(
  dir: string,
  objects: {
    workspace?: number;
    board?: number;
    people?: number;
    connections?: number;
    hooks?: number;
  },
): void {
  for (const key of [
    "clankbase-workspace",
    "clankbase-board",
    "clankbase-auth",
    "clankbase-board-registry",
  ]) {
    fs.mkdirSync(path.join(dir, "objects", key), { recursive: true });
    fs.writeFileSync(path.join(dir, "objects", key, "metadata.sqlite"), "idx");
  }
  fs.writeFileSync(
    path.join(dir, "objects", "clankbase-board-registry", OBJECT(9)),
    "the list of boards",
  );
  for (let i = 1; i <= (objects.workspace ?? 0); i++)
    database(
      path.join(dir, "objects", "clankbase-workspace", OBJECT(i)),
      `CREATE TABLE repos (name TEXT PRIMARY KEY);
       CREATE TABLE hooks (id TEXT PRIMARY KEY);
       ${i === 1 ? rows(objects.hooks ?? 0, (n) => `INSERT INTO hooks VALUES ('h${n}')`) : ""}`,
    );
  for (let i = 1; i <= (objects.board ?? 0); i++)
    fs.writeFileSync(
      path.join(dir, "objects", "clankbase-board", OBJECT(i)),
      `board ${i}`,
    );
  if (objects.people !== undefined)
    database(
      path.join(dir, "objects", "clankbase-auth", OBJECT(1)),
      `CREATE TABLE people (login TEXT PRIMARY KEY);
       CREATE TABLE connections (login TEXT, name TEXT, blob TEXT, PRIMARY KEY (login, name));
       ${rows(objects.people, (n) => `INSERT INTO people VALUES ('person${n}')`)};
       ${rows(objects.connections ?? 0, (n) => `INSERT INTO connections VALUES ('person0', 'service${n}', 'v1.sealed')`)}`,
    );
}

/** Every file under `dir` with its contents, for comparing two volumes. */
function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), {
      withFileTypes: true,
    })) {
      const p = path.join(rel, e.name);
      if (e.isDirectory()) walk(p);
      else out[p] = fs.readFileSync(path.join(dir, p)).toString("base64");
    }
  };
  walk("");
  return out;
}

interface FakeHost {
  state: string;
  volume: string;
  events: () => string[];
  running: () => boolean;
}

let bin: string;
const hosts: string[] = [];
const savedPath = process.env.PATH;

/** The host gets a tools server beside its gateway: its secret, its container and its data, `apps` of which ran. */
function withTools(
  h: FakeHost,
  o: { secret?: string; says: string; apps?: number },
): void {
  fs.writeFileSync(
    path.join(h.state, "tools-secret"),
    o.secret ?? "7".repeat(64),
  );
  fs.writeFileSync(path.join(h.state, "tools-running"), "true");
  const ran = path.join(
    h.state,
    "tools-volume",
    "workerd",
    "executor-app-data",
  );
  fs.mkdirSync(ran, { recursive: true });
  for (let i = 1; i <= (o.apps ?? 0); i++)
    fs.writeFileSync(path.join(ran, OBJECT(i)), "ran");
  fs.writeFileSync(path.join(h.state, "tools-volume", "says"), o.says);
}
const toolsSay = (h: FakeHost) =>
  fs.readFileSync(path.join(h.state, "tools-volume", "says"), "utf8");

before(() => {
  bin = tempDir("gateway-data-bin-");
  fs.writeFileSync(path.join(bin, "docker"), FAKE_DOCKER, { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;
  process.env.GATEWAY_SERVER = GATEWAY_SERVER;
});

after(() => {
  process.env.PATH = savedPath;
  delete process.env.GATEWAY_SERVER;
  delete process.env.FAKE_DOCKER_STATE;
  delete process.env.FAKE_INVENTORY;
  delete process.env.FAKE_OLD_IMAGE;
  fs.rmSync(bin, { recursive: true, force: true });
  for (const h of hosts) fs.rmSync(h, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.FAKE_INVENTORY;
  delete process.env.FAKE_OLD_IMAGE;
});

/** A host whose gateway container exists (running or not) and whose volume holds `objects`; the runner works on it from here on. */
function host(
  objects: Parameters<typeof fillVolume>[1] | null,
  opts: { running?: boolean; container?: boolean } = {},
): FakeHost {
  const state = tempDir("gateway-data-host-");
  hosts.push(state);
  const volume = path.join(state, "volume");
  fs.mkdirSync(volume);
  if (objects) fillVolume(volume, objects);
  if (opts.container !== false)
    fs.writeFileSync(path.join(state, "exists"), "");
  fs.writeFileSync(
    path.join(state, "running"),
    opts.running === false ? "false" : "true",
  );
  process.env.FAKE_DOCKER_STATE = state;
  const read = (f: string) =>
    fs.existsSync(path.join(state, f))
      ? fs.readFileSync(path.join(state, f), "utf8")
      : "";
  return {
    state,
    volume,
    events: () => read("events").split("\n").filter(Boolean),
    running: () => read("running").trim() === "true",
  };
}

const target: SshTarget = {
  host: "localhost",
  user: os.userInfo().username,
  privateKey: "",
  hostKey: { alias: "local" },
  transport: "local",
};

const specInput = (gateway: Record<string, unknown> | undefined) => ({
  id: "local",
  namePrefix: "local",
  machine: { provider: "existing" },
  runtime: "compose",
  transport: { provider: "local" },
  ingress: { provider: "none" },
  dns: { provider: "manual", zones: ["localhost"] },
  access: { provider: "none" },
  secrets: { provider: "orchestrator" },
  state: { backend: "file", app: "local-host" },
  image: { namespace: "localhost/hq" },
  ...(gateway ? { gateway } : {}),
});
const spec = (gateway: Record<string, unknown> | undefined): HostSpec =>
  HostSpecSchema.parse(specInput(gateway));
const GATEWAY = {
  host: "gateway.localhost",
  imageTag: "v1.0.0",
  app: { serve: "host" },
};

const SPEC = spec(GATEWAY);
/** The same host with a tools server; the spec's own rules on one are tools-server.test.ts's. */
const withToolsSpec = (gatewayHost = GATEWAY.host): HostSpec =>
  ({
    ...SPEC,
    gateway: {
      ...SPEC.gateway!,
      host: gatewayHost,
      tools: { host: "tools.localhost" },
    },
  }) as HostSpec;
const TOOLS_SPEC = withToolsSpec();

function deps(log: string[] = []) {
  return { ssh: localRunner, log: (l: string) => log.push(l) };
}

describe("gateway backup", () => {
  it("stops the gateway for the copy, starts it again, and hands back the archive and what it holds", async () => {
    const a = host({
      workspace: 2,
      board: 1,
      people: 2,
      connections: 3,
      hooks: 2,
    });
    const log: string[] = [];
    const { archive, inventory } = await backupGatewayData(
      SPEC,
      deps(log),
      target,
    );
    assertParts(inventory, {
      workspaces: 2,
      boards: 1,
      signIns: 2,
      connections: 3,
      hooks: 2,
      holdsData: true,
    });
    assert.deepEqual([...archive.subarray(0, 2)], [0x1f, 0x8b]);
    // The data was counted and read with the gateway stopped.
    assert.deepEqual(a.events(), [
      "help rw running=true",
      "stop",
      "inventory rw running=false",
      "backup ro running=false",
      "start",
    ]);
    assert.equal(a.running(), true);
    // The archive holds every sign-in: not one line of it is in the log.
    const b64 = archive.toString("base64");
    assert.equal(
      log.some((l) => b64.includes(l) && l.length > 20),
      false,
    );
    assert.ok(!log.join("\n").includes("@@HQ-"));

    // The archive is the volume: unpacked, it is the same files.
    const out = tempDir("gateway-data-out-");
    hosts.push(out);
    const r = spawnSync("tar", ["-xzf", "-", "-C", out], { input: archive });
    assert.equal(r.status, 0);
    assert.deepEqual(contents(out), contents(a.volume));
  });

  it("leaves a stopped gateway stopped", async () => {
    const a = host({ board: 1 }, { running: false });
    await backupGatewayData(SPEC, deps(), target);
    assert.deepEqual(a.events(), [
      "help rw running=false",
      "inventory rw running=false",
      "backup ro running=false",
    ]);
    assert.equal(a.running(), false);
  });

  it("starts the gateway again when the copy fails, and fails", async () => {
    // A volume with no objects folder is no gateway's data: the gateway's own backup refuses it.
    const a = host(null);
    await assert.rejects(backupGatewayData(SPEC, deps(), target), {
      message: /script exited 1/,
    });
    assert.equal(a.events().at(-1), "start");
    assert.equal(a.running(), true);
  });

  it("says so when the host has no gateway container", async () => {
    host(null, { container: false });
    await assert.rejects(backupGatewayData(SPEC, deps(), target), {
      message:
        /host local has no gateway container: bring the host up first \(`hq host up --host local`\)/,
    });
  });

  it("refuses a gateway image that has no backup command before it stops anything", async () => {
    const a = host({ board: 1 });
    process.env.FAKE_OLD_IMAGE = "1";
    await assert.rejects(backupGatewayData(SPEC, deps(), target), {
      message:
        /host local's gateway image has no backup command .*: run `hq host converge --host local` first to roll out a current gateway; nothing was stopped or changed/,
    });
    assert.deepEqual(a.events(), ["help rw running=true"]);
    assert.equal(a.running(), true);
  });

  /** The local runner, with `noise` spliced into what it hands back, as a transport that mixes standard error in would. */
  const noisy = (noise: (output: string) => string): SshRunner => ({
    ...localRunner,
    run: async (t, script, o) => noise(await localRunner.run(t, script, o)),
  });
  const inArchive = (output: string, splice: (line: string) => string) => {
    const lines = output.split("\n");
    const at = lines.indexOf("@@HQ-ARCHIVE-BEGIN@@") + 2;
    lines[at] = splice(lines[at]!);
    return lines.join("\n");
  };

  for (const [what, splice] of [
    [
      "a line of standard error between two of the archive's",
      (l: string) =>
        `${l}\nWarning: Permanently added 'host' to the list of known hosts.`,
    ],
    [
      "a chunk of standard error inside one of the archive's lines",
      (l: string) => `${l.slice(0, 30)}ssh: warning${l.slice(30)}`,
    ],
    [
      "a mangled character",
      (l: string) =>
        `${l.slice(0, 10)}${l[10] === "A" ? "B" : "A"}${l.slice(11)}`,
    ],
  ] as [string, (l: string) => string][])
    it(`refuses an archive that did not arrive intact: ${what}`, async () => {
      // Enough data that the archive is several lines of base64.
      const a = host({ workspace: 3, board: 2, people: 1 });
      const err = await backupGatewayData(
        SPEC,
        { ssh: noisy((o) => inArchive(o, splice)), log: () => {} },
        target,
      ).catch((e: unknown) => e);
      assert.match(
        String(err),
        /the archive from host local did not arrive intact \(the host sent [0-9a-f]{64} \d+, this end read [0-9a-f]{64} \d+\); nothing was written/,
      );
      assert.equal(a.running(), true);
    });

  it("refuses data larger than one copy carries, and starts the gateway again", async () => {
    const a = host({ board: 1 });
    process.env.FAKE_INVENTORY = JSON.stringify({
      workspaces: 0,
      boards: 1,
      signIns: 0,
      holdsData: true,
      bytes: 300 * 1024 * 1024,
    });
    await assert.rejects(backupGatewayData(SPEC, deps(), target), {
      message:
        /300\.0 MiB, more than the 256\.0 MiB one copy carries; copy the volume `gateway_gateway-data` on the host instead/,
    });
    assert.deepEqual(a.events(), [
      "help rw running=true",
      "stop",
      "inventory rw running=false",
      "start",
    ]);
    assert.equal(a.running(), true);
  });
});

describe("gateway restore", () => {
  async function archiveOf(objects: Parameters<typeof fillVolume>[1]) {
    host(objects);
    return (await backupGatewayData(SPEC, deps(), target)).archive;
  }

  it("puts the archive on a gateway that holds nothing, with the gateway stopped, and waits for its health", async () => {
    const archive = await archiveOf({ workspace: 1, board: 2, people: 1 });
    const source = process.env.FAKE_DOCKER_STATE!;
    // The second host: a gateway that only started (its folders, the list of boards) and refused a
    // token, which made its sign-in store with nobody in it.
    const b = host({ people: 0 });
    const r = await restoreGatewayData(SPEC, deps(), target, archive, {
      replace: false,
    });
    assert.equal(r.before.holdsData, false);
    assertParts(r.after, {
      workspaces: 1,
      boards: 2,
      signIns: 1,
    });
    assert.equal(r.health, "healthy");
    assert.deepEqual(b.events(), [
      "help rw running=true",
      "stop",
      "inventory rw running=false",
      "restore rw running=false",
      "start",
    ]);
    assert.deepEqual(contents(b.volume), contents(path.join(source, "volume")));
  });

  it("refuses a gateway that holds data without --replace, and starts it again unchanged", async () => {
    const archive = await archiveOf({ board: 1 });
    const b = host({ workspace: 3 });
    const before = contents(b.volume);
    const err = await restoreGatewayData(SPEC, deps(), target, archive, {
      replace: false,
    }).catch((e: unknown) => e);
    assert.ok(err instanceof GatewayRestoreRefused);
    assert.match(
      String(err),
      /host local's gateway already holds data \(3 workspaces, 0 boards, 0 people signed in\), and a restore replaces all of it: nothing was changed\. Back it up first, then pass --replace/,
    );
    assert.deepEqual(b.events(), [
      "help rw running=true",
      "stop",
      "inventory rw running=false",
      "start",
    ]);
    assert.equal(b.running(), true);
    assert.deepEqual(contents(b.volume), before);
  });

  it("with --replace, the archive's data takes the place of what was there", async () => {
    const archive = await archiveOf({ board: 1 });
    const b = host({ workspace: 3, people: 2 });
    const r = await restoreGatewayData(SPEC, deps(), target, archive, {
      replace: true,
    });
    assertParts(r.before, { workspaces: 3, signIns: 2 });
    assertParts(r.after, {
      workspaces: 0,
      boards: 1,
      signIns: 0,
    });
    assert.equal(b.running(), true);
  });

  it("reports a gateway that does not come back healthy", async () => {
    const archive = await archiveOf({ board: 1 });
    const b = host({});
    fs.writeFileSync(path.join(b.state, "health"), "unhealthy");
    const r = await restoreGatewayData(SPEC, deps(), target, archive, {
      replace: false,
    });
    assert.equal(r.health, "unhealthy");
  });

  it("refuses a gateway image that has no restore command before it stops anything", async () => {
    const archive = await archiveOf({ board: 1 });
    const b = host({});
    process.env.FAKE_OLD_IMAGE = "1";
    await assert.rejects(
      restoreGatewayData(SPEC, deps(), target, archive, { replace: false }),
      {
        message:
          /host local's gateway image has no backup command .*hq host converge --host local/,
      },
    );
    assert.deepEqual(b.events(), ["help rw running=true"]);
    assert.equal(b.running(), true);
  });

  it("refuses an archive that reaches the host damaged, before it stops the gateway", async () => {
    const archive = await archiveOf({ workspace: 2, board: 1 });
    const b = host({});
    const before = contents(b.volume);
    // The archive's second line, changed on the way to the host.
    const damaging: SshRunner = {
      ...localRunner,
      run: (t, script, o) => {
        const lines = script.split("\n");
        const at =
          lines.findIndex((l) => l.endsWith("<<'HQ_GATEWAY_ARCHIVE'")) + 2;
        lines[at] =
          `${lines[at]!.slice(0, 5)}${lines[at]![5] === "A" ? "B" : "A"}${lines[at]!.slice(6)}`;
        return localRunner.run(t, lines.join("\n"), o);
      },
    };
    await assert.rejects(
      restoreGatewayData(
        SPEC,
        { ssh: damaging, log: () => {} },
        target,
        archive,
        {
          replace: false,
        },
      ),
      {
        message:
          /the archive did not reach host local intact \(its SHA-256 differs there\); nothing was stopped or changed/,
      },
    );
    assert.deepEqual(b.events(), ["help rw running=true"]);
    assert.deepEqual(contents(b.volume), before);
  });

  it("refuses an archive that is cut short before reaching the host", async () => {
    const archive = await archiveOf({ workspace: 2, board: 1 });
    const calls: string[] = [];
    const ssh = {
      run: async (_t: SshTarget, s: string) => (calls.push(s), ""),
      waitReady: async () => {},
    };
    await assert.rejects(
      restoreGatewayData(
        SPEC,
        { ssh, log: () => {} },
        target,
        archive.subarray(0, archive.length - 8),
        { replace: false },
      ),
      { message: /the file is not a whole gzip archive/ },
    );
    assert.equal(calls.length, 0);
  });

  it("refuses a file that is not a gzip archive before reaching the host", async () => {
    const calls: string[] = [];
    const ssh = {
      run: async (_t: SshTarget, s: string) => (calls.push(s), ""),
      waitReady: async () => {},
    };
    await assert.rejects(
      restoreGatewayData(
        SPEC,
        { ssh, log: () => {} },
        target,
        Buffer.from("plain text"),
        { replace: false },
      ),
      { message: /the file is not a gzip archive/ },
    );
    assert.equal(calls.length, 0);
  });

  it("carries the archive inside the script, and every docker call but the restore reads no standard input", () => {
    const script = gatewayRestoreScript(
      SPEC,
      Buffer.from([0x1f, 0x8b, 1, 2, 3]),
      {
        replace: false,
      },
    );
    assert.ok(
      script.includes("<<'HQ_GATEWAY_ARCHIVE'\nH4sBAgM=\nHQ_GATEWAY_ARCHIVE\n"),
      script,
    );
    // bash reads the script from standard input: a command that reads it too would eat the rest.
    for (const s of [script, gatewayBackupScript(SPEC)])
      for (const line of s
        .split("\n")
        .filter((l) => /\bgw (:ro|"") (?!restore)/.test(l)))
        assert.ok(line.includes("</dev/null"), line);
    assert.equal(
      [script, gatewayBackupScript(SPEC)].join("\n").match(/\bgw (:ro|"") /g)
        ?.length,
      6,
    );
    assert.match(script, /gw "" restore < "\$work\/archive"/);
  });
});

describe("the tools server beside the gateway", () => {
  it("is stopped, copied and started again with it, and comes back on the same gateway", async () => {
    const a = host({ workspace: 1, people: 1 });
    withTools(a, { says: "a", apps: 2 });
    const { archive, inventory, tools } = await backupGatewayData(
      TOOLS_SPEC,
      deps(),
      target,
    );
    assert.equal(tools, true);
    assert.equal(inventory.apps, 2);
    assert.deepEqual(a.events(), [
      "help rw running=true",
      "stop",
      "stop tools",
      "inventory rw running=false",
      "backup ro running=false",
      "start",
      "start tools",
    ]);

    const b = host({});
    withTools(b, { says: "b" });
    const r = await restoreGatewayData(TOOLS_SPEC, deps(), target, archive, {
      replace: false,
    });
    assertParts(r, { tools: "restored", health: "healthy" });
    assert.equal(r.toolsNotReady, undefined);
    assertParts(r.after, { workspaces: 1, apps: 2 });
    assert.equal(toolsSay(b), "a");
    // It starts after the gateway, which is its sign-in, and is asked whether it opened the data.
    assert.deepEqual(b.events().slice(-4), [
      "start",
      "start tools",
      "exec -e",
      "exec tools-setup",
    ]);
  });

  it("keeps the host's own when the archive's cannot be opened there, and says which it is", async () => {
    const a = host({ workspace: 1 });
    withTools(a, { says: "a", apps: 1 });
    const { archive } = await backupGatewayData(TOOLS_SPEC, deps(), target);
    const elsewhere = withToolsSpec("other.localhost");
    for (const [on, secret, outcome, says] of [
      [TOOLS_SPEC, "8".repeat(64), "other-key", /GATEWAY_TOOLS_SECRET/],
      [
        elsewhere,
        undefined,
        "other-name",
        /another name than other\.localhost/,
      ],
      [SPEC, undefined, "no-server", /runs no tools server.*`gateway\.tools`/],
    ] as const) {
      const b = host({});
      withTools(b, { says: "b", ...(secret ? { secret } : {}) });
      const r = await restoreGatewayData(on, deps(), target, archive, {
        replace: false,
      });
      assert.equal(r.tools, outcome);
      assert.equal(r.after.workspaces, 1);
      assert.equal(toolsSay(b), "b");
      assert.match(gatewayData.toolsNote(on, r.tools)!, says);
    }
  });

  it("is said to be missing from the backup when the spec asks for one that is not up yet", async () => {
    host({ workspace: 1 });
    const { tools } = await backupGatewayData(TOOLS_SPEC, deps(), target);
    assert.equal(tools, false);
  });

  it("that does not open the data it was given is reported", async () => {
    const a = host({ workspace: 1 });
    withTools(a, { says: "a", apps: 1 });
    const { archive } = await backupGatewayData(TOOLS_SPEC, deps(), target);
    const b = host({});
    withTools(b, { says: "b" });
    fs.writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(b.state, "tools-broken"), "");
    const r = await restoreGatewayData(TOOLS_SPEC, deps(), target, archive, {
      replace: false,
    });
    fs.rmSync(path.join(bin, "sleep"));
    assert.equal(r.toolsNotReady, true);
  });
});

describe("which hosts have a gateway to copy", () => {
  it("refuses a host with no gateway block, a remote gateway, and a node of a cluster", () => {
    assert.throws(
      () => assertHostRunsGateway(spec(undefined), "gateway backup"),
      { message: /host local has no `gateway:` block, so it runs no gateway/ },
    );
    assert.throws(
      () =>
        assertHostRunsGateway(
          { ...SPEC, gateway: { ...SPEC.gateway!, remote: {} } } as never,
          "gateway restore",
        ),
      { message: /gateway is another host's \(`gateway.remote`\)/ },
    );
    assert.throws(
      () =>
        assertHostRunsGateway(
          { ...SPEC, gateway: { ...SPEC.gateway!, cluster: {} } } as never,
          "gateway backup",
        ),
      { message: /a node of a cluster \(`gateway.cluster`\).*not built/ },
    );
    assert.doesNotThrow(() => assertHostRunsGateway(SPEC, "gateway backup"));
  });
});

describe("the verbs", () => {
  const INVENTORY = {
    workspaces: 1,
    boards: 2,
    signIns: 1,
    connections: 0,
    hooks: 0,
    apps: 0,
    holdsData: true,
    bytes: 4096,
  };
  const GZIP = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0]);
  let root: string;
  let out: string[];
  let err: string[];
  let io: Io;

  beforeEach(() => {
    root = tempDir("gateway-data-hq-");
    hosts.push(root);
    fs.mkdirSync(path.join(root, "hosts"));
    fs.writeFileSync(
      path.join(root, "hosts", "local.yml"),
      yaml.stringify(specInput(GATEWAY)),
    );
    out = [];
    err = [];
    io = {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      env: {},
      engineDeps: {
        root,
        env: {},
        log: () => {},
        now: () => new Date("2026-12-17T10:11:12.345Z"),
      } as never,
    };
  });

  /** The verbs' two calls to the host, answered here; what they were asked is kept. */
  function hostAnswers(answer: {
    backup?: GatewayBackup;
    restore?: GatewayDataIo["restore"];
  }) {
    const backups: { id: string }[] = [];
    const restores: { id: string; archive: Buffer; replace: boolean }[] = [];
    io.gatewayData = {
      backup: async (spec) => {
        backups.push({ id: spec.id });
        assert.ok(answer.backup, "no backup is expected");
        return answer.backup;
      },
      restore: async (spec, deps, archive, opts) => {
        restores.push({ id: spec.id, archive, replace: opts.replace });
        assert.ok(answer.restore, "no restore is expected");
        return answer.restore(spec, deps, archive, opts);
      },
    };
    return { backups, restores };
  }

  it("gateway backup writes a new file only its owner reads, named for the host and the time", async () => {
    const asked = hostAnswers({
      backup: { archive: GZIP, inventory: INVENTORY, tools: false },
    });
    const cwd = process.cwd();
    process.chdir(root);
    try {
      assert.equal(await run(["gateway", "backup", "--host", "local"], io), 0);
    } finally {
      process.chdir(cwd);
    }
    const file = path.join(root, "gateway-local-2026-12-17T101112Z.tar.gz");
    assert.deepEqual(fs.readFileSync(file), GZIP);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(asked.backups, [{ id: "local" }]);
    assert.match(
      out.join("\n"),
      /the gateway's data \(1 workspace, 2 boards, 1 person signed in\) is in .*gateway-local-2026-12-17T101112Z\.tar\.gz, 8 bytes\.\nIt holds every sign-in/,
    );
    assert.doesNotMatch(out.join("\n"), /GATEWAY_CONNECT_KEY/);
  });

  it("gateway backup and restore say what works only where the gateway holds the same keys", async () => {
    const bound = { ...INVENTORY, connections: 2, hooks: 1 };
    hostAnswers({ backup: { archive: GZIP, inventory: bound, tools: true } });
    const file = path.join(root, "out.tar.gz");
    assert.equal(
      await run(["gateway", "backup", "--host", "local", "--file", file], io),
      0,
    );
    const said =
      /The data holds 2 connected services \(sealed under GATEWAY_CONNECT_KEY\) and 1 hook URL \(signed under GATEWAY_BROKER_SECRET\)\. They work only on a gateway that holds the same keys as the one backed up; on a host with keys of its own, people connect their services again and make their hooks again\./;
    assert.match(out.join("\n"), said);
    assert.match(
      out.join("\n"),
      /connected accounts, connectors and automations are in it too/,
    );

    hostAnswers({
      restore: async () => ({
        before: { ...INVENTORY, holdsData: false },
        after: bound,
        health: "healthy",
        tools: "none",
      }),
    });
    assert.equal(
      await run(["gateway", "restore", "--host", "local", "--file", file], io),
      0,
    );
    assert.match(err.join("\n"), new RegExp(`warning: ${said.source}`));
  });

  it("gateway backup never writes over a file, and reaches no host when the name is taken", async () => {
    const asked = hostAnswers({});
    const file = path.join(root, "taken.tar.gz");
    fs.writeFileSync(file, "keep me");
    assert.equal(
      await run(["gateway", "backup", "--host", "local", "--file", file], io),
      2,
    );
    assert.match(
      err.join("\n"),
      /taken\.tar\.gz exists; name a new file with --file/,
    );
    assert.deepEqual(asked.backups, []);
    assert.equal(fs.readFileSync(file, "utf8"), "keep me");
  });

  it("gateway restore needs the file, and says what the gateway holds after it", async () => {
    assert.equal(await run(["gateway", "restore", "--host", "local"], io), 2);
    assert.match(
      err.join("\n"),
      /gateway restore needs --file <archive\.tar\.gz>/,
    );

    const file = path.join(root, "in.tar.gz");
    fs.writeFileSync(file, GZIP);
    const asked = hostAnswers({
      restore: async () => ({
        before: {
          ...INVENTORY,
          workspaces: 0,
          boards: 0,
          signIns: 0,
          holdsData: false,
        },
        after: INVENTORY,
        health: "healthy",
        tools: "none",
      }),
    });
    assert.equal(
      await run(["gateway", "restore", "--host", "local", "--file", file], io),
      0,
    );
    assert.deepEqual(asked.restores, [
      { id: "local", archive: GZIP, replace: false },
    ]);
    assert.match(
      out.join("\n"),
      /the gateway's data is the archive's \(1 workspace, 2 boards, 1 person signed in\); the gateway is healthy/,
    );
    // No --replace, nothing replaced: no second file.
    assert.deepEqual(fs.readdirSync(root).sort(), ["hosts", "in.tar.gz"]);
  });

  it("gateway restore --replace keeps what it replaces beside the archive, before the restore runs", async () => {
    const file = path.join(root, "in.tar.gz");
    fs.writeFileSync(file, GZIP);
    const old = Buffer.from([0x1f, 0x8b, 0xaa]);
    const kept = path.join(
      root,
      "gateway-local-2026-12-17T101112Z-replaced.tar.gz",
    );
    const asked = hostAnswers({
      restore: async (_s, _d, _a, opts) => {
        opts.keep?.(old, INVENTORY);
        // The copy is on disk before the restore itself, which fails here.
        assert.deepEqual(fs.readFileSync(kept), old);
        throw new Error("gateway restore: the host went away");
      },
    });
    assert.equal(
      await run(
        ["gateway", "restore", "--host", "local", "--file", file, "--replace"],
        io,
      ),
      1,
    );
    assert.deepEqual(asked.restores, [
      { id: "local", archive: GZIP, replace: true },
    ]);
    assert.deepEqual(fs.readFileSync(kept), old);
    assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
    assert.match(
      out.join("\n"),
      /the data it replaces \(1 workspace, 2 boards, 1 person signed in\) is in .*-replaced\.tar\.gz; keep it until the restored gateway works/,
    );
    assert.match(err.join("\n"), /the host went away/);
  });

  it("gateway restore fails when the gateway does not come back healthy", async () => {
    const file = path.join(root, "in.tar.gz");
    fs.writeFileSync(file, GZIP);
    hostAnswers({
      restore: async () => ({
        before: INVENTORY,
        after: INVENTORY,
        health: "unhealthy",
        tools: "none",
      }),
    });
    assert.equal(
      await run(["gateway", "restore", "--host", "local", "--file", file], io),
      1,
    );
    assert.match(
      err.join("\n"),
      /did not report healthy \(unhealthy\): `hq host diagnostics --host local`/,
    );
  });
});

/**
 * The events a script printed (`gateway-copy-lifecycle.ts`): the host's script is run for real, and what
 * it observed, in order, is what the machine walks. The last one is always `settled`: the gateway is
 * left as it was found, whatever the run came to.
 */
describe("the events of the gateway copy scripts", () => {
  /** A runner that keeps what the script printed, the archive left out. */
  function recording() {
    const printed: string[] = [];
    const ssh: SshRunner = {
      ...localRunner,
      run: async (t, script, o) => {
        const out = await localRunner.run(t, script, o);
        printed.push(out);
        return out;
      },
    };
    const events = () =>
      printed
        .join("\n")
        .split("\n")
        .filter((l) => l.startsWith("@@HQ-EVENT@@ "))
        .map((l) => l.slice("@@HQ-EVENT@@ ".length));
    return { ssh, events };
  }

  it("a backup of a running gateway: counted while stopped, copied, settled", async () => {
    host({ board: 1 });
    const r = recording();
    await backupGatewayData(SPEC, { ssh: r.ssh, log: () => {} }, target);
    assert.deepEqual(r.events(), [
      "image_ok",
      "counted",
      "copy_done",
      "settled",
    ]);
    assert.deepEqual(walkGatewayCopy("backup", r.events()), {
      state: "copied",
      settled: true,
    });
  });

  it("a host with no gateway container: missing, settled", async () => {
    host(null, { container: false });
    const r = recording();
    await backupGatewayData(SPEC, { ssh: r.ssh, log: () => {} }, target).catch(
      () => {},
    );
    assert.deepEqual(r.events(), ["missing", "settled"]);
    assert.equal(walkGatewayCopy("backup", r.events()).state, "absent");
  });

  it("an image with no backup command: old_image, settled, with nothing stopped", async () => {
    const a = host({ board: 1 });
    process.env.FAKE_OLD_IMAGE = "1";
    const r = recording();
    await backupGatewayData(SPEC, { ssh: r.ssh, log: () => {} }, target).catch(
      () => {},
    );
    assert.deepEqual(r.events(), ["old_image", "settled"]);
    assert.equal(walkGatewayCopy("backup", r.events()).state, "too_old");
    assert.deepEqual(a.events(), ["help rw running=true"]);
  });

  it("data over the limit: over_limit after the count, and the gateway started again", async () => {
    const a = host({ board: 1 });
    process.env.FAKE_INVENTORY = JSON.stringify({
      workspaces: 0,
      boards: 1,
      signIns: 0,
      holdsData: true,
      bytes: 300 * 1024 * 1024,
    });
    const r = recording();
    await backupGatewayData(SPEC, { ssh: r.ssh, log: () => {} }, target).catch(
      () => {},
    );
    assert.deepEqual(r.events(), [
      "image_ok",
      "counted",
      "over_limit",
      "settled",
    ]);
    assert.equal(walkGatewayCopy("backup", r.events()).state, "too_big");
    assert.equal(a.running(), true);
  });

  it("a restore onto data without --replace: declined after the count, then settled", async () => {
    host({ board: 1 });
    const archive = (await backupGatewayData(SPEC, deps(), target)).archive;
    host({ workspace: 3 });
    const r = recording();
    await restoreGatewayData(
      SPEC,
      { ssh: r.ssh, log: () => {} },
      target,
      archive,
      { replace: false },
    ).catch(() => {});
    assert.deepEqual(r.events(), [
      "image_ok",
      "counted",
      "declined",
      "settled",
    ]);
    assert.equal(walkGatewayCopy("restore", r.events()).state, "refused");
  });

  it("a restore of an archive that arrived changed: bad_sum before anything is stopped", async () => {
    host({ board: 1 });
    const archive = (await backupGatewayData(SPEC, deps(), target)).archive;
    host({});
    const events: string[] = [];
    const damaging: SshRunner = {
      ...localRunner,
      run: async (t, script, o) => {
        const lines = script.split("\n");
        const at =
          lines.findIndex((l) => l.endsWith("<<'HQ_GATEWAY_ARCHIVE'")) + 2;
        lines[at] =
          `${lines[at]!.slice(0, 5)}${lines[at]![5] === "A" ? "B" : "A"}${lines[at]!.slice(6)}`;
        const out = await localRunner.run(t, lines.join("\n"), o);
        events.push(
          ...out
            .split("\n")
            .filter((l) => l.startsWith("@@HQ-EVENT@@ "))
            .map((l) => l.slice("@@HQ-EVENT@@ ".length)),
        );
        return out;
      },
    };
    await restoreGatewayData(
      SPEC,
      { ssh: damaging, log: () => {} },
      target,
      archive,
      { replace: false },
    ).catch(() => {});
    assert.deepEqual(events, ["image_ok", "bad_sum", "settled"]);
    assert.equal(walkGatewayCopy("restore", events).state, "damaged");
  });

  it("a restore onto an empty gateway: counted, copy_done, settled", async () => {
    host({ board: 1 });
    const archive = (await backupGatewayData(SPEC, deps(), target)).archive;
    host({ people: 0 });
    const r = recording();
    await restoreGatewayData(
      SPEC,
      { ssh: r.ssh, log: () => {} },
      target,
      archive,
      { replace: false },
    );
    assert.deepEqual(r.events(), [
      "image_ok",
      "counted",
      "copy_done",
      "settled",
    ]);
    assert.deepEqual(walkGatewayCopy("restore", r.events()), {
      state: "copied",
      settled: true,
    });
  });

  it("an output that never settled is reported, not read as an outcome", async () => {
    host({ board: 1 });
    const never: SshRunner = {
      ...localRunner,
      run: async () => "@@HQ-EVENT@@ image_ok\n@@HQ-EVENT@@ counted\n",
    };
    await assert.rejects(
      backupGatewayData(SPEC, { ssh: never, log: () => {} }, target),
      {
        message:
          /script stopped at "stopped" without saying the gateway was left as it was found/,
      },
    );
  });
});
