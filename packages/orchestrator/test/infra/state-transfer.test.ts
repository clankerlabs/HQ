import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import type { HostEngineDeps } from "../../src/host/engine.js";
import type { SstRunner } from "../../src/infra/driver.js";
import { stateFor } from "../../src/infra/state.js";
import { cloudflareObjects } from "../../src/providers/state/objects.js";
import { HostSpecSchema } from "../../src/schema/host.js";
import { decrypt, generateIdentity } from "../../src/state/age.js";
import {
  exportState,
  importState,
  isHostObject,
  moveState,
  readHostState,
  rewriteStateBlock,
} from "../../src/state/transfer.js";
import { run } from "../../src/cli.js";
import { REPO_ROOT } from "../helpers/specs.js";

/**
 * `state export`, `import` and `move` (docs/state.md) against folder homes on disk. The binary is
 * a fake that keeps a stage's secret store as a file in the home it is handed
 * (`$XDG_CONFIG_HOME/sst/state/secret/<app>/<stage>.json`), so a name reads back from the
 * target only when the copy carried that object, as with the real one.
 */

const EXAMPLE = path.join(REPO_ROOT, "examples", ".hq", "hosts", "docker.yml");
const APP = "local-host";
const STAGE = "local";

/** A place: its own data and runtime folders, and the HQ folder holding the host spec. */
function place(backend: "file" | "ephemeral") {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "state-place-"));
  const root = path.join(base, "hq");
  fs.mkdirSync(path.join(root, "hosts"), { recursive: true });
  const file = path.join(root, "hosts", `${STAGE}.yml`);
  const text = fs
    .readFileSync(EXAMPLE, "utf8")
    .replace(/backend: file/, `backend: ${backend}`);
  fs.writeFileSync(file, text);
  const spec = HostSpecSchema.parse(yaml.parse(text));
  const run = fakeBinary();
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
    infraRun: run,
    fetch: async () => {
      throw new Error("no network in this test");
    },
    now: () => new Date("2026-12-17T12:00:00Z"),
    log: () => {},
  };
  return { base, root, file, spec, deps, env };
}

function storeFile(env: NodeJS.ProcessEnv, stage: string): string {
  return path.join(
    env.XDG_CONFIG_HOME!,
    "sst",
    "state",
    "secret",
    APP,
    `${stage}.json`,
  );
}

/** The binary, as far as the secret verbs go: a stage's store in the home it is handed. */
function fakeBinary(): SstRunner {
  return async (args, o) => {
    const stage = args[args.indexOf("--stage") + 1]!;
    const file = storeFile(o.env, stage);
    const read = (): Record<string, string> =>
      fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    if (args[0] === "secret" && args[1] === "set") {
      const all = read();
      all[args[2]!] = o.input ?? "";
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(all));
      const pass = path.join(path.dirname(file), "..", "..", "passphrase", APP);
      fs.mkdirSync(pass, { recursive: true });
      fs.writeFileSync(path.join(pass, `${stage}.json`), "PASSPHRASE");
    }
    if (args[0] === "secret" && args[1] === "list")
      return {
        code: 0,
        stderr: "",
        stdout: [
          `# ${APP}/${stage}`,
          ...Object.entries(read()).map(([k, v]) => `${k}=${v}`),
        ].join("\n"),
      };
    return { code: 0, stdout: "", stderr: "" };
  };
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
  expect(code).toBe(0);
}

/** A checkpoint, as the binary would leave it after an apply. */
function writeCheckpoint(env: NodeJS.ProcessEnv): void {
  const dir = path.join(env.XDG_CONFIG_HOME!, "sst", "state", "app", APP);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${STAGE}.json`), '{"checkpoint":1}');
}

describe("a host's objects", () => {
  it("are the stage's checkpoint, passphrase and secrets, the app's fallbacks, and the published outputs; never history or a lock", () => {
    for (const k of [
      `app/${APP}/${STAGE}.json`,
      `passphrase/${APP}/${STAGE}.json`,
      `secret/${APP}/${STAGE}.json`,
      `passphrase/${APP}/_fallback.json`,
      `secret/${APP}/_fallback.json`,
      `orchestrator-outputs/${APP}/${STAGE}`,
    ])
      expect(isHostObject(k, APP, STAGE)).toBe(true);
    for (const k of [
      `lock/${APP}/${STAGE}.json`,
      `snapshot/${APP}/${STAGE}/1.json`,
      `eventlog/${APP}/${STAGE}/1.json`,
      `app/${APP}/other.json`,
      `app/${APP}/_fallback.json`,
      `app/other-app/${STAGE}.json`,
    ])
      expect(isHostObject(k, APP, STAGE)).toBe(false);
  });
});

describe("state export and import", () => {
  it("export here, import on a fresh place: the same objects and the same secret names, and the file opens only with the key", async () => {
    const from = place("ephemeral");
    await setSecret(from, "gatewayBrokerSecret", "BROKER-CANARY-VALUE");
    await setSecret(from, "ghcrPullToken", "GHCR-CANARY-VALUE");
    const fromState = stateFor(from.spec, from.env);
    writeCheckpoint(fromState.env());
    const key = generateIdentity();
    const out = await exportState(from.spec, from.deps, [key.recipient]);
    expect(out.secretNames!.length).toBe(2);
    expect(out.keys).toEqual([
      `app/${APP}/${STAGE}.json`,
      `passphrase/${APP}/${STAGE}.json`,
      `secret/${APP}/${STAGE}.json`,
    ]);
    // Unreadable without the key: no value, no name, no key in the clear.
    for (const clear of [
      "BROKER-CANARY-VALUE",
      "PASSPHRASE",
      "checkpoint",
      APP,
    ])
      expect(out.file.includes(Buffer.from(clear))).toBe(false);
    expect(() => decrypt(out.file, [generateIdentity().identity])).toThrow(
      /not sealed to this identity/,
    );

    const to = place("ephemeral");
    const r = await importState(to.spec, to.deps, out.file, [key.identity]);
    expect(r.written).toEqual(out.keys);
    expect(r.secretNames).toEqual(out.secretNames);
    expect(r.bundle.backend).toBe("ephemeral");
    const toRoot = stateFor(to.spec, to.env).env().XDG_CONFIG_HOME!;
    expect(
      fs.readFileSync(
        path.join(toRoot, "sst", "state", "app", APP, `${STAGE}.json`),
        "utf8",
      ),
    ).toBe('{"checkpoint":1}');

    // A second import of the same file changes nothing; a different state is never overwritten.
    const again = await importState(to.spec, to.deps, out.file, [key.identity]);
    expect(again.written).toEqual([]);
    expect(again.unchanged).toEqual(out.keys);
    fs.writeFileSync(
      path.join(toRoot, "sst", "state", "app", APP, `${STAGE}.json`),
      '{"checkpoint":2}',
    );
    await expect(
      importState(to.spec, to.deps, out.file, [key.identity]),
    ).rejects.toThrow(
      /already holds other bytes for app\/local-host\/local.json: nothing was written/,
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
    await expect(
      importState(otherSpec, other.deps, out.file, [key.identity]),
    ).rejects.toThrow(/holds the state of host local .*not of host there/);

    const root = stateFor(from.spec, from.env).env().XDG_CONFIG_HOME!;
    const lock = path.join(root, "sst", "state", "lock", APP);
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, `${STAGE}.json`), "{}");
    await expect(
      exportState(from.spec, from.deps, [key.recipient]),
    ).rejects.toThrow(/is locked/);
    fs.rmSync(path.join(lock, `${STAGE}.json`));

    fs.rmSync(path.join(root, "sst", "state", "passphrase"), {
      recursive: true,
    });
    await expect(
      exportState(from.spec, from.deps, [key.recipient]),
    ).rejects.toThrow(
      /not passphrase\/local-host\/local.json, the key that decrypts them/,
    );
  });

  it("a host with no state has nothing to carry", async () => {
    const p = place("file");
    await expect(
      exportState(p.spec, p.deps, [generateIdentity().recipient]),
    ).rejects.toThrow(/holds no state for local-host\/local/);
  });
});

describe("state move", () => {
  it("file to ephemeral: copied, read back, the spec's state block rewritten with its comments, the source left in place", async () => {
    const p = place("file");
    await setSecret(p, "gatewayBrokerSecret", "v1");
    const sourceRoot = stateFor(p.spec, p.env).env().XDG_CONFIG_HOME!;
    const r = await moveState(p.spec, p.deps, STAGE, { backend: "ephemeral" });
    expect(r.written).toEqual([
      `passphrase/${APP}/${STAGE}.json`,
      `secret/${APP}/${STAGE}.json`,
    ]);
    expect(r.secretNames!.length).toBe(1);
    const text = fs.readFileSync(p.file, "utf8");
    expect(text).toContain("backend: ephemeral");
    expect(text).toContain("# Written by `orchestrator init host");
    const moved = HostSpecSchema.parse(yaml.parse(text));
    expect(moved.state.orchestrator?.backend).toBe("ephemeral");
    expect(
      fs.existsSync(
        path.join(sourceRoot, "sst", "state", "secret", APP, `${STAGE}.json`),
      ),
    ).toBe(true);
    // Moving it again to where it is now is refused.
    await expect(
      moveState(moved, p.deps, STAGE, { backend: "ephemeral" }),
    ).rejects.toThrow(/already keeps its state/);
  });

  it("a target the spec cannot take is refused before anything is copied", async () => {
    const p = place("file");
    await setSecret(p, "gatewayBrokerSecret", "v1");
    const before = fs.readFileSync(p.file, "utf8");
    await expect(
      moveState(p.spec, p.deps, STAGE, { backend: "r2" }),
    ).rejects.toThrow(/needs `accountId`/);
    expect(fs.readFileSync(p.file, "utf8")).toBe(before);
  });

  it("names that do not read back from the target leave the spec as it was", async () => {
    const p = place("file");
    await setSecret(p, "gatewayBrokerSecret", "v1");
    const before = fs.readFileSync(p.file, "utf8");
    // A binary that reads nothing from the target.
    const blind: SstRunner = async (args, o) =>
      o.env.XDG_CONFIG_HOME?.includes(`${path.sep}run${path.sep}`)
        ? { code: 0, stdout: `# ${APP}/${STAGE}\n`, stderr: "" }
        : fakeBinary()(args, o);
    await expect(
      moveState(p.spec, { ...p.deps, infraRun: blind }, STAGE, {
        backend: "ephemeral",
      }),
    ).rejects.toThrow(
      /do not read back from it: gatewayBrokerSecret\. The host spec was not changed/,
    );
    expect(fs.readFileSync(p.file, "utf8")).toBe(before);
  });

  it("rewrites only the backend's keys of the state block", () => {
    const text = [
      "id: x",
      "state:",
      "  provider: orchestrator",
      "  orchestrator:",
      "    # where it lives",
      "    backend: s3",
      "    region: eu-west-1",
      "    app: x-host",
      "",
    ].join("\n");
    expect(
      rewriteStateBlock(text, {
        backend: "r2",
        accountId: "0123456789abcdef0123456789abcdef",
      }),
    ).toBe(
      [
        "id: x",
        "state:",
        "  provider: orchestrator",
        "  orchestrator:",
        "    # where it lives",
        "    backend: r2",
        "    app: x-host",
        "    accountId: 0123456789abcdef0123456789abcdef",
        "",
      ].join("\n"),
    );
  });
});

describe("a Cloudflare bucket's objects", () => {
  it("lists, reads and writes through the account's object API with the state token, and the token is in no message", async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    const stored = new Map<string, Buffer>([
      [`secret/${APP}/${STAGE}.json`, Buffer.from([0, 1, 2, 255])],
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
            .map((key) => ({ key })),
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
      accountId: "0123456789abcdef0123456789abcdef",
      bucket: "sst-state",
      token: "TOKEN-CANARY",
      fetch: fake,
    });
    expect(await objects.list(`secret/${APP}/`)).toEqual([
      `secret/${APP}/${STAGE}.json`,
    ]);
    expect(
      (await objects.get(`secret/${APP}/${STAGE}.json`))!.equals(
        Buffer.from([0, 1, 2, 255]),
      ),
    ).toBe(true);
    expect(await objects.get(`app/${APP}/${STAGE}.json`)).toBeUndefined();
    await objects.put(`app/${APP}/${STAGE}.json`, Buffer.from("{}"));
    expect(stored.get(`app/${APP}/${STAGE}.json`)!.toString()).toBe("{}");
    expect(calls.every((c) => c.auth === "Bearer TOKEN-CANARY")).toBe(true);
    expect(calls[0]!.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/r2/buckets/sst-state/objects?prefix=secret%2Flocal-host%2F&per_page=1000",
    );
    expect(objects.where).not.toContain("TOKEN-CANARY");
    await expect(objects.get("../etc/passwd")).rejects.toThrow(
      /not a state object key/,
    );
  });

  it("readHostState from a bucket: the host's objects only", async () => {
    const stored = new Map<string, Buffer>([
      [`app/${APP}/${STAGE}.json`, Buffer.from("{}")],
      [`passphrase/${APP}/${STAGE}.json`, Buffer.from("p")],
      [`app/${APP}/another.json`, Buffer.from("{}")],
      [`snapshot/${APP}/${STAGE}/1.json`, Buffer.from("{}")],
    ]);
    const objects = {
      where: "memory",
      list: async (prefix: string) =>
        [...stored.keys()].filter((k) => k.startsWith(prefix)),
      get: async (key: string) => stored.get(key),
      put: async () => {},
      delete: async () => {},
    };
    const items = await readHostState(objects, APP, STAGE);
    expect(items.map((i) => i.key)).toEqual([
      `app/${APP}/${STAGE}.json`,
      `passphrase/${APP}/${STAGE}.json`,
    ]);
  });
});
