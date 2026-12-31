import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import type { HostEngineDeps } from "../../src/host/deps.ts";
import { encodeSecretName } from "../../src/infra/names.ts";
import { fakeInfra } from "../helpers/fake-infra.ts";
import { stateFor } from "../../src/infra/state.ts";
import { cloudflareObjects } from "../../src/providers/state/objects.ts";
import { HostSpecSchema } from "../../src/schema/host.ts";
import { decrypt, generateIdentity } from "../../src/state/age.ts";
import {
  exportState,
  importState,
  isHostObject,
  moveState,
  readHostState,
  rewriteStateBlock,
} from "../../src/state/transfer.ts";
import { run } from "../../src/cli.ts";
import { REPO_ROOT } from "../helpers/specs.ts";

/**
 * `state export`, `import` and `move` (docs/state.md) against folder homes on disk. The stored values are
 * the engine's own, sealed in the home, so a name reads back from the target only when the copy
 * carried both the values and their key.
 */

const EXAMPLE = path.join(REPO_ROOT, "examples", ".hq", "hosts", "docker.yml");
const APP = "local-host";
const STAGE = "local";

/** A place: its own data and runtime folders, and the HQ folder holding the host spec. */
function place(backend: "file" | "ephemeral") {
  const base = tempDir("state-place-");
  const root = path.join(base, "hq");
  fs.mkdirSync(path.join(root, "hosts"), { recursive: true });
  const file = path.join(root, "hosts", `${STAGE}.yml`);
  const text = fs
    .readFileSync(EXAMPLE, "utf8")
    .replace(/backend: file/, `backend: ${backend}`);
  fs.writeFileSync(file, text);
  const spec = HostSpecSchema.parse(yaml.parse(text));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_DATA_HOME: path.join(base, "data"),
    XDG_RUNTIME_DIR: path.join(base, "run"),
    XDG_CONFIG_HOME: path.join(base, "config"),
    ORCHESTRATOR_WORKDIR: path.join(base, "work"),
  };
  fs.mkdirSync(path.join(base, "run"), { mode: 0o700 });
  fs.mkdirSync(path.join(base, "work"), { mode: 0o700 });
  const deps = {
    env,
    root,
    fetch: async () => {
      throw new Error("no network in this test");
    },
    now: () => new Date("2026-12-17T12:00:00Z"),
    log: () => {},
  };
  return { base, root, file, spec, deps, env };
}

/** Store secrets through the CLI, as a person would. */
async function setSecret(
  p: ReturnType<typeof place>,
  name: string,
  value: string,
): Promise<void> {
  const code = await run(["secrets", "set", name, "--host", STAGE], {
    out: () => {},
    err: (s) => {
      throw new Error(s);
    },
    env: p.env,
    readStdin: async () => value,
    engineDeps: p.deps as unknown as HostEngineDeps,
  });
  assert.equal(code, 0);
}

const STATE = `.pulumi/stacks/${APP}/${STAGE}.json`;

/** A stage's state, as an apply leaves it. */
async function writeState(
  p: ReturnType<typeof place>,
  text = '{"checkpoint":1}',
) {
  const home = stateFor(p.spec, p.env).objects({});
  await home.put(STATE, Buffer.from(text));
  await home.put(".pulumi/meta.yaml", Buffer.from("version: 1\n"));
}

describe("a host's objects", () => {
  it("are the stage's state, passphrase and values, the app's fallbacks and the home's layout; never history or a lock", () => {
    for (const k of [
      STATE,
      `passphrase/${APP}/${STAGE}`,
      `secret/${APP}/${STAGE}`,
      `passphrase/${APP}/_fallback`,
      `secret/${APP}/_fallback`,
      ".pulumi/meta.yaml",
    ])
      assert.equal(isHostObject(k, APP, STAGE), true);
    for (const k of [
      `.pulumi/locks/organization/${APP}/${STAGE}/1.json`,
      `.pulumi/history/${APP}/${STAGE}/1.json`,
      `.pulumi/backups/${APP}/${STAGE}/1.json`,
      `.pulumi/stacks/${APP}/other.json`,
      `.pulumi/stacks/${APP}/_fallback.json`,
      `.pulumi/stacks/other-app/${STAGE}.json`,
    ])
      assert.equal(isHostObject(k, APP, STAGE), false);
  });
});

describe("state export and import", () => {
  it("export here, import on a fresh place: the same objects and the same secret names, and the file opens only with the key", async () => {
    const from = place("ephemeral");
    await setSecret(from, "gatewayBrokerSecret", "BROKER-CANARY-VALUE");
    await setSecret(from, "ghcrPullToken", "GHCR-CANARY-VALUE");
    await writeState(from);
    const key = generateIdentity();
    const out = await exportState(from.spec, from.deps, [key.recipient]);
    assert.equal(out.secretNames!.length, 2);
    assert.deepEqual(out.keys, [
      ".pulumi/meta.yaml",
      STATE,
      `passphrase/${APP}/${STAGE}`,
      `secret/${APP}/${STAGE}`,
    ]);
    // Unreadable without the key: no value, no name, no key in the clear.
    for (const clear of [
      "BROKER-CANARY-VALUE",
      "passphrase",
      "checkpoint",
      APP,
    ])
      assert.equal(out.file.includes(Buffer.from(clear)), false);
    assert.throws(() => decrypt(out.file, [generateIdentity().identity]), {
      message: /not sealed to this identity/,
    });

    const to = place("ephemeral");
    const r = await importState(to.spec, to.deps, out.file, [key.identity]);
    assert.deepEqual(r.written, out.keys);
    assert.deepEqual(r.secretNames, out.secretNames);
    assert.equal(r.bundle.backend, "ephemeral");
    const home = stateFor(to.spec, to.env).objects({});
    assert.equal((await home.get(STATE))!.toString(), '{"checkpoint":1}');

    // A second import of the same file changes nothing; a different state is never overwritten.
    const again = await importState(to.spec, to.deps, out.file, [key.identity]);
    assert.deepEqual(again.written, []);
    assert.deepEqual(again.unchanged, out.keys);
    await writeState(to, '{"checkpoint":2}');
    await assert.rejects(
      importState(to.spec, to.deps, out.file, [key.identity]),
      {
        message:
          /already holds other bytes for \.pulumi\/stacks\/local-host\/local\.json: nothing was written/,
      },
    );
  });

  it("a file of another host, a changed object, a locked state and a state with no key are refused", async () => {
    const from = place("file");
    await setSecret(from, "gatewayBrokerSecret", "v");
    const key = generateIdentity();
    const out = await exportState(from.spec, from.deps, [key.recipient]);

    const other = place("file");
    const otherText = fs
      .readFileSync(other.file, "utf8")
      .replace(/^id: local$/m, "id: there");
    const otherSpec = HostSpecSchema.parse(yaml.parse(otherText));
    await assert.rejects(
      importState(otherSpec, other.deps, out.file, [key.identity]),
      { message: /holds the state of host local .*not of host there/ },
    );

    const home = stateFor(from.spec, from.env).objects({});
    const lock = `.pulumi/locks/organization/${APP}/${STAGE}/1.json`;
    await home.put(lock, Buffer.from("{}"));
    await assert.rejects(exportState(from.spec, from.deps, [key.recipient]), {
      message: /is locked/,
    });
    await home.delete(lock);

    await home.delete(`passphrase/${APP}/${STAGE}`);
    await assert.rejects(exportState(from.spec, from.deps, [key.recipient]), {
      message: /not passphrase\/local-host\/local, the key that decrypts them/,
    });
  });

  it("a host with no state has nothing to carry", async () => {
    const p = place("file");
    await assert.rejects(
      exportState(p.spec, p.deps, [generateIdentity().recipient]),
      { message: /holds no state for local-host\/local/ },
    );
  });
});

describe("state move", () => {
  it("file to ephemeral: copied, read back, the spec's state block rewritten with its comments, the source left in place", async () => {
    const p = place("file");
    await setSecret(p, "gatewayBrokerSecret", "v1");
    const source = stateFor(p.spec, p.env).objects({});
    const r = await moveState(p.spec, p.deps, STAGE, { backend: "ephemeral" });
    assert.deepEqual(r.written, [
      `passphrase/${APP}/${STAGE}`,
      `secret/${APP}/${STAGE}`,
    ]);
    assert.equal(r.secretNames!.length, 1);
    const text = fs.readFileSync(p.file, "utf8");
    assert.ok(text.includes("backend: ephemeral"), text);
    assert.ok(text.includes("# Written by `hq init host"), text);
    const moved = HostSpecSchema.parse(yaml.parse(text));
    assert.equal(moved.state.backend, "ephemeral");
    assert.notEqual(await source.get(`secret/${APP}/${STAGE}`), undefined);
    // Moving it again to where it is now is refused.
    await assert.rejects(
      moveState(moved, p.deps, STAGE, { backend: "ephemeral" }),
      { message: /already keeps its state/ },
    );
  });

  it("a target the spec cannot take is refused before anything is copied", async () => {
    const p = place("file");
    await setSecret(p, "gatewayBrokerSecret", "v1");
    const before = fs.readFileSync(p.file, "utf8");
    await assert.rejects(moveState(p.spec, p.deps, STAGE, { backend: "r2" }), {
      message: /needs `accountId`/,
    });
    assert.equal(fs.readFileSync(p.file, "utf8"), before);
  });

  it("names that do not read back from the target leave the spec as it was", async () => {
    const p = place("file");
    await setSecret(p, "gatewayBrokerSecret", "v1");
    const before = fs.readFileSync(p.file, "utf8");
    // The source answers the name, the target nothing.
    const { io } = fakeInfra();
    const answers = [{ [encodeSecretName("gatewayBrokerSecret")]: "v1" }, {}];
    io.secrets.read = async (stage) =>
      stage === STAGE ? { ...answers.shift() } : {};
    await assert.rejects(
      moveState(p.spec, { ...p.deps, infra: io }, STAGE, {
        backend: "ephemeral",
      }),
      {
        message:
          /do not read back from it: gatewayBrokerSecret\. The host spec was not changed/,
      },
    );
    assert.equal(fs.readFileSync(p.file, "utf8"), before);
  });

  it("rewrites only the backend's keys of the state block", () => {
    const text = [
      "id: x",
      "state:",
      "  # where it lives",
      "  backend: s3",
      "  region: eu-west-1",
      "  app: x-host",
      "",
    ].join("\n");
    assert.equal(
      rewriteStateBlock(text, {
        backend: "r2",
        accountId: "0123456789abcdef0123456789abcdef",
      }),
      [
        "id: x",
        "state:",
        "  # where it lives",
        "  backend: r2",
        "  app: x-host",
        "  accountId: 0123456789abcdef0123456789abcdef",
        "",
      ].join("\n"),
    );
  });
});

describe("a Cloudflare bucket's objects", () => {
  it("lists, reads and writes through the account's object API with the state token, and the token is in no message", async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    const stored = new Map<string, Buffer>([
      [`secret/${APP}/${STAGE}`, Buffer.from([0, 1, 2, 255])],
    ]);
    const fake = (async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
      });
      const u = new URL(url);
      if (u.pathname.endsWith("/objects")) {
        const prefix = u.searchParams.get("prefix") ?? "";
        return Response.json({
          result: [...stored.keys()]
            .filter((k) => k.startsWith(prefix))
            .map((key) => ({ key, last_modified: "2026-11-01T00:00:00Z" })),
          result_info: { is_truncated: false },
        });
      }
      const key = decodeURIComponent(u.pathname.split("/objects/")[1]!);
      if (init?.method === "PUT") {
        stored.set(key, Buffer.from(init.body as Uint8Array));
        return new Response(null, { status: 200 });
      }
      const v = stored.get(key);
      return v
        ? new Response(new Uint8Array(v))
        : Response.json(
            { errors: [{ message: "no such key" }] },
            { status: 404 },
          );
    }) as typeof fetch;
    const objects = cloudflareObjects({
      accountId: "acc",
      bucket: "hq-state",
      token: "TOKEN-CANARY",
      fetch: fake,
    });
    assertParts(await objects.list(`secret/${APP}/`), [
      { key: `secret/${APP}/${STAGE}` },
    ]);
    assert.equal(
      (await objects.get(`secret/${APP}/${STAGE}`))!.equals(
        Buffer.from([0, 1, 2, 255]),
      ),
      true,
    );
    assert.equal(await objects.get(STATE), undefined);
    await objects.put(STATE, Buffer.from("{}"));
    assert.equal(stored.get(STATE)!.toString(), "{}");
    assert.equal(
      calls.every((c) => c.auth === "Bearer TOKEN-CANARY"),
      true,
    );
    assert.equal(
      calls[0]!.url,
      "https://api.cloudflare.com/client/v4/accounts/acc/r2/buckets/hq-state/objects?prefix=secret%2Flocal-host%2F&per_page=1000",
    );
    assert.ok(!objects.where.includes("TOKEN-CANARY"), objects.where);
    await assert.rejects(objects.get("../etc/passwd"), {
      message: /not a state object key/,
    });
  });

  it("readHostState from a bucket: the host's objects only", async () => {
    const stored = new Map<string, Buffer>([
      [STATE, Buffer.from("{}")],
      [`passphrase/${APP}/${STAGE}`, Buffer.from("p")],
      [`.pulumi/stacks/${APP}/another.json`, Buffer.from("{}")],
      [`.pulumi/history/${APP}/${STAGE}/1.json`, Buffer.from("{}")],
    ]);
    const objects = {
      where: "memory",
      list: async (prefix: string) =>
        [...stored.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((key) => ({ key, lastModified: new Date(0) })),
      get: async (key: string) => stored.get(key),
      put: async () => {},
      delete: async () => {},
    };
    const items = await readHostState(objects, APP, STAGE);
    assert.deepEqual(
      items.map((i) => i.key),
      [STATE, `passphrase/${APP}/${STAGE}`],
    );
  });
});
