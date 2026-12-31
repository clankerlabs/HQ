// The gateway's data copied out of one gateway and put back into another, by the gateway's own
// commands (`gateway-server inventory | backup | restore`, src/server/backup.ts): the ones the engine's
// `hq gateway backup|restore` runs in the gateway's image against its volume, with the container
// stopped. Here each "host" is a data directory and a real server started on it; the container
// engine and the transport between the hosts are the engine's and are tested there
// (packages/orchestrator/test/gateway-data.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { standIn, tempDir } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { testServer, client, fakeGithub, SERVER_CLI } from "./helpers.ts";
import { connectKey, sealValue } from "../src/connect/vault.ts";
import { connectionsFor } from "../src/connect/records.ts";
import { STORAGE_KEYS } from "../src/server/workerd-config.ts";

const USERS = { ghp_octo: { login: "octo", id: 1001 } };
const BROKER = "a-broker-secret-of-at-least-32-characters!";

/** `gateway-server <args>` with `input` on its standard input; stdout is kept as bytes. */
const server = (args: string[], input?: Buffer, env = {}) => {
  const r = spawnSync(process.execPath, [SERVER_CLI, ...args, "--quiet"], {
    input,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr.toString("utf8") };
};
/** What `dir` holds, with its size checked and set apart (it is not the same on two hosts). */
const counts = ({ bytes, ...rest }: { bytes: number }) => {
  assert.ok(
    Number.isInteger(bytes) && bytes > 0,
    "the size of the data, in bytes",
  );
  return rest;
};
const inventoryOf = (dir: string): Json => {
  const r = server(["inventory", "--data", dir]);
  assert.equal(r.code, 0, r.err);
  return counts(JSON.parse(r.out.toString("utf8")));
};
const backupOf = (dir: string) => {
  const r = server(["backup", "--data", dir]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([...r.out.subarray(0, 2)], [0x1f, 0x8b], "a gzip stream");
  return r.out;
};

const call = async (
  url: string,
  p: string,
  {
    method = "GET",
    token,
    body,
  }: { method?: string; token?: string; body?: object } = {},
) => {
  const r = await fetch(url + p, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: r.status,
    data: await r
      .text()
      .then(JSON.parse)
      .catch(() => null),
  };
};

/** Gateways that sign people in with GitHub (an organisation gate, its App), all with the same settings: the hosts of one team. */
async function team() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const APP = {
    id: 4321,
    publicKey,
    installations: {},
    orgInstallations: { acme: 7 },
    permissions: {},
  };
  const gh = await fakeGithub({
    users: USERS,
    orgs: { acme: ["octo"] },
    app: APP,
  });
  const github = {
    GATEWAY_GITHUB_API: gh.url,
    GATEWAY_GITHUB_URL: gh.url,
    GATEWAY_GITHUB_ORG: "acme",
    GATEWAY_GITHUB_APP_ID: String(APP.id),
    GATEWAY_PUBLIC_ORIGIN: "https://api.clanker.test",
  };
  const secrets = {
    GATEWAY_GITHUB_APP_KEY: privateKey,
    GATEWAY_BROKER_SECRET: BROKER,
  };
  // `keys`: the gateway's own keys where a test gives it others than the team's.
  return {
    gh,
    start: (dataDir?: string, keys = {}) =>
      testServer({
        github,
        secrets: { ...secrets, ...keys },
        ...(dataDir ? { dataDir } : {}),
      }),
  };
}

/** One gateway with a sign-in, a workspace with a repository head, and a board with a message. */
async function filled(t: Pick<Awaited<ReturnType<typeof team>>, "start">) {
  const s = await t.start();
  const token = (
    await call(s.url, "/auth/token", {
      method: "POST",
      body: { github_token: "ghp_octo" },
    })
  ).data.token;
  assert.ok(token, "octo signs in");
  const ws = client(s.url, "team", { token });
  assert.equal(
    (await ws("PUT", "/repos/api", { url: "https://example.com/u.git" }))
      .status,
    201,
  );
  await ws("POST", "/repos/api/head", { sha: "7".repeat(40), agent: "octo" });
  assert.equal(
    (await call(s.url, "/b", { method: "POST", token, body: { name: "kept" } }))
      .status,
    201,
  );
  assert.equal(
    (
      await call(s.url, "/b/kept/messages", {
        method: "POST",
        token,
        body: { channel: "dev", text: "in the backup" },
      })
    ).status,
    201,
  );
  return { s, token };
}

test("backup on one gateway and restore on another keeps the sign-ins, the workspaces and the boards", async () => {
  const t = await team();
  const { s: first, token } = await filled(t);
  // A second host's gateway: started, and asked once with the first host's token, which it does
  // not know. That request makes its sign-in store, with nobody in it: it still holds nothing.
  const second = await t.start();
  try {
    assert.equal(
      (await call(second.url, "/auth/whoami", { token })).status,
      401,
    );
    await first.stop();
    const archive = backupOf(first.dataDir);
    assert.deepEqual(inventoryOf(first.dataDir), {
      workspaces: 1,
      boards: 1,
      signIns: 1,
      connections: 0,
      hooks: 0,
      apps: 0,
      holdsData: true,
    });
    await second.stop();
    assert.deepEqual(
      inventoryOf(second.dataDir),
      {
        workspaces: 0,
        boards: 0,
        signIns: 0,
        connections: 0,
        hooks: 0,
        apps: 0,
        holdsData: false,
      },
      "a gateway that only started, and refused a token, holds nothing",
    );

    const r = server(["restore", "--data", second.dataDir], archive);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(counts(JSON.parse(r.out.toString("utf8"))), {
      workspaces: 1,
      boards: 1,
      signIns: 1,
      connections: 0,
      hooks: 0,
      apps: 0,
      holdsData: true,
      tools: "none",
    });
    assert.ok(
      !readdirSync(second.dataDir).some((n) => n.startsWith(".restore-")),
      "the staging folder is gone",
    );

    const again = await t.start(second.dataDir);
    try {
      // The sign-in made on the first host is valid on the second: nobody signs in again.
      const who = await call(again.url, "/auth/whoami", { token });
      assert.equal(who.status, 200);
      assert.equal(who.data.login, "octo");
      const ws = client(again.url, "team", { token });
      assert.equal((await ws("GET", "/")).data.repos[0].head, "7".repeat(40));
      assert.deepEqual(
        (await call(again.url, "/b", { token })).data.boards.map(
          (b: { name: unknown }) => b.name,
        ),
        ["kept"],
      );
      const texts = (
        await call(again.url, "/b/kept/messages?channel=dev", { token })
      ).data.messages.map((m: { text: unknown }) => m.text);
      assert.deepEqual(texts, ["in the backup"]);
      // And it takes writes again.
      assert.equal(
        (
          await call(again.url, "/b/kept/messages", {
            method: "POST",
            token,
            body: { channel: "dev", text: "after the restore" },
          })
        ).status,
        201,
      );
    } finally {
      await again.stop();
    }
  } finally {
    first.cleanup();
    second.cleanup();
    await t.gh.close();
  }
});

/** The one sign-in store's database file in a stopped gateway's data. */
const authDb = (dataDir: string) => {
  const dir = path.join(dataDir, "objects", STORAGE_KEYS.auth);
  const files = readdirSync(dir).filter((f) =>
    /^[0-9a-f]{64}\.sqlite$/.test(f),
  );
  assert.equal(files.length, 1, "one sign-in store");
  return path.join(dir, files[0]!);
};
/** The `connections` rows of a stopped gateway, as its Auth object hands them to src/connect. */
async function connectionRows(dataDir: string) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(authDb(dataDir), { readOnly: true });
  try {
    return db.prepare("SELECT * FROM connections").all();
  } finally {
    db.close();
  }
}
const CONNECT_SERVERS = JSON.stringify([
  { name: "clanker", url: "https://mcp.clanker.test/mcp" },
]);
/** What a gateway holding `key` hands a pod of octo's from these rows (src/connect, the broker's read). */
const handedOut = (rows: Json, key?: string) =>
  connectionsFor(
    standIn({
      GATEWAY_CONNECT_KEY: key,
      GATEWAY_CONNECT_SERVERS: CONNECT_SERVERS,
      AUTH: {
        getByName: () => ({
          connections: { read: async () => ({ version: 1, rows }) },
        }),
      },
    }),
    "octo",
  );

test("connected services and hook URLs come back only on a gateway that holds the same keys as the one backed up", async () => {
  const t = await team();
  const KEY = randomBytes(32).toString("hex");
  const s = await t.start(undefined, { GATEWAY_CONNECT_KEY: KEY });
  const restored = [];
  try {
    const token = (
      await call(s.url, "/auth/token", {
        method: "POST",
        body: { github_token: "ghp_octo" },
      })
    ).data.token;
    assert.equal(
      (
        await call(s.url, "/b", {
          method: "POST",
          token,
          body: { name: "team" },
        })
      ).status,
      201,
    );
    const hook = await client(s.url, "team", { token })("POST", "/hooks", {
      channel: "ci",
      name: "ci",
    });
    assert.equal(hook.status, 201, JSON.stringify(hook.data));
    const hookPath = new URL(hook.data.url).pathname;
    await s.stop();
    // A connected service as the gateway keeps it: its value sealed under GATEWAY_CONNECT_KEY for
    // (login, name) (src/connect sealValue), written into the stopped gateway's sign-in store.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(authDb(s.dataDir));
    const blob = await sealValue(
      (await connectKey({ GATEWAY_CONNECT_KEY: KEY }))!,
      "octo",
      "clanker",
      { key: "ck_minted" },
    );
    db.prepare(
      "INSERT INTO connections (login, name, github_id, kind, blob, created_at, updated_at) VALUES ('octo', 'clanker', 1001, 'key', ?, 0, 0)",
    ).run(blob);
    db.close();
    const archive = backupOf(s.dataDir);
    assert.deepEqual(inventoryOf(s.dataDir), {
      workspaces: 1,
      boards: 1,
      signIns: 1,
      connections: 1,
      hooks: 1,
      apps: 0,
      holdsData: true,
    });

    // The same data on two gateways: one with the keys of the first, one with keys of its own.
    const OTHER = {
      GATEWAY_CONNECT_KEY: randomBytes(32).toString("hex"),
      GATEWAY_BROKER_SECRET: "another-broker-secret-of-32-characters-or-more",
    };
    for (const [keys, works] of [
      [{ GATEWAY_CONNECT_KEY: KEY }, true],
      [OTHER, false],
    ]) {
      const dir = tempDir("cb-restored-");
      restored.push(dir);
      const r = server(["restore", "--data", dir], archive);
      assert.equal(r.code, 0, r.err);
      const rows = await connectionRows(dir);
      assert.equal(rows.length, 1, "the sealed row is restored either way");
      const handed = await handedOut(
        rows,
        (keys! as { GATEWAY_CONNECT_KEY?: string }).GATEWAY_CONNECT_KEY,
      );
      assert.deepEqual(
        handed.connections,
        works ? [{ name: "clanker", value: "ck_minted" }] : [],
        works
          ? "the same key opens it"
          : "another key does not: the person connects the service again",
      );
      const g = await t.start(dir, keys);
      try {
        // The sign-ins are hashes of the tokens: they survive on both.
        assert.equal(
          (await call(g.url, "/auth/whoami", { token })).status,
          200,
        );
        const posted = await fetch(g.url + hookPath, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "after the move" }),
        });
        assert.equal(
          posted.status,
          works ? 201 : 404,
          works
            ? "the hook URL still posts"
            : "its URL was signed under another broker secret: the hook is made again",
        );
      } finally {
        await g.stop();
      }
    }
  } finally {
    s.cleanup();
    for (const d of restored) rmSync(d, { recursive: true, force: true });
    await t.gh.close();
  }
});

test("a restore onto a gateway that holds data is refused without --replace, and leaves it as it was", async () => {
  const t = await team();
  const { s, token } = await filled(t);
  try {
    await s.stop();
    const archive = backupOf(s.dataDir);
    // After the backup, more is written: a second board.
    const later = await t.start(s.dataDir);
    assert.equal(
      (
        await call(later.url, "/b", {
          method: "POST",
          token,
          body: { name: "later" },
        })
      ).status,
      201,
    );
    await later.stop();
    const before = inventoryOf(s.dataDir);
    assert.equal(before.boards, 2);

    const refused = server(["restore", "--data", s.dataDir], archive);
    assert.equal(refused.code, 3, "a refusal, apart from a failure");
    assert.match(
      refused.err,
      /already holds a gateway's data \(1 workspace, 2 boards, 1 person signed in\).*--replace/,
    );
    assert.deepEqual(inventoryOf(s.dataDir), before, "nothing changed");

    const replaced = server(
      ["restore", "--data", s.dataDir, "--replace"],
      archive,
    );
    assert.equal(replaced.code, 0, replaced.err);
    assert.equal(
      inventoryOf(s.dataDir).boards,
      1,
      "the data is the archive's: the later board is gone",
    );
    const back = await t.start(s.dataDir);
    try {
      assert.deepEqual(
        (await call(back.url, "/b", { token })).data.boards.map(
          (b: { name: unknown }) => b.name,
        ),
        ["kept"],
      );
    } finally {
      await back.stop();
    }
  } finally {
    s.cleanup();
    await t.gh.close();
  }
});

test("an archive that is not a gateway's data is refused and changes nothing", () => {
  const target = tempDir("cb-target-");
  const src = tempDir("cb-src-");
  try {
    mkdirSync(path.join(target, "objects"));
    writeFileSync(path.join(target, "objects", "kept"), "as it was");
    const pack = (dir: string) =>
      spawnSync("tar", ["-czf", "-", "-C", dir, "."], {
        maxBuffer: 16 * 1024 * 1024,
      }).stdout;

    // No objects folder: not a gateway's data.
    writeFileSync(path.join(src, "notes.txt"), "hello");
    let r = server(["restore", "--data", target], pack(src));
    assert.equal(r.code, 1);
    assert.match(r.err, /is not a gateway's data: it has no objects folder/);

    // A link inside: only plain files and folders come back.
    mkdirSync(path.join(src, "objects"));
    symlinkSync("/etc/passwd", path.join(src, "objects", "link"));
    r = server(["restore", "--data", target], pack(src));
    assert.equal(r.code, 1);
    assert.match(r.err, /not plain files or folders: objects\/link/);

    // Not an archive at all.
    r = server(["restore", "--data", target], Buffer.from("not a tar"));
    assert.equal(r.code, 1);

    assert.deepEqual(readdirSync(target).sort(), ["objects"]);
    assert.deepEqual(readdirSync(path.join(target, "objects")), ["kept"]);

    // And a backup of a folder that is no gateway's data is refused too.
    r = server(["backup", "--data", src.replace(/\/?$/, "/notes-dir")]);
    assert.equal(r.code, 1);
  } finally {
    rmSync(target, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  }
});

/** A stopped gateway's data and, beside it, a tools server's: its files, a key only its owner reads, and `apps` that ran. */
function pair(name: string, apps = 0) {
  const root = tempDir("cb-tools-");
  const data = path.join(root, "data");
  const tools = path.join(root, "tools-data");
  mkdirSync(path.join(data, "objects"), { recursive: true });
  // Named as the tools server's folder is in an archive: it stays the gateway's own.
  writeFileSync(path.join(data, "objects", "tools"), `the gateway of ${name}`);
  const ran = path.join(tools, "workerd", "executor-app-data");
  mkdirSync(ran, { recursive: true });
  for (let i = 0; i < apps; i++)
    writeFileSync(path.join(ran, `${String(i).repeat(64)}.sqlite`), "ran");
  writeFileSync(path.join(tools, "auth-secret.key"), `sealed on ${name}`, {
    mode: 0o600,
  });
  return { root, data, tools, args: ["--data", data, "--tools", tools] };
}
const says = (dir: string) =>
  readFileSync(path.join(dir, "auth-secret.key"), "utf8");
const SECRET = "7".repeat(64);
const of = (gateway = "api.clanker.test", secret = SECRET) => ({
  GATEWAY_TOOLS_SECRET: secret,
  TOOLS_GATEWAY: gateway,
});

test("the tools server's data goes with the gateway's, and comes back on a gateway of the same name with the same secret", () => {
  const a = pair("a", 2);
  const b = pair("b");
  try {
    const packed = server(["backup", ...a.args], undefined, of());
    assert.equal(packed.code, 0, packed.err);
    assert.ok(
      !packed.out.includes(SECRET),
      "the archive does not name the secret",
    );
    const r = server(["restore", ...b.args], packed.out, of());
    assert.equal(r.code, 0, r.err);
    const got = JSON.parse(r.out.toString("utf8"));
    assert.equal(got.tools, "restored");
    assert.equal(got.apps, 2);
    assert.equal(says(b.tools), "sealed on a");
    assert.equal(
      statSync(path.join(b.tools, "auth-secret.key")).mode & 0o777,
      0o600,
    );
    assert.deepEqual(readdirSync(b.tools).sort(), readdirSync(a.tools).sort());
    assert.deepEqual(
      readdirSync(b.data),
      ["objects"],
      "nothing of the tools server is in the gateway's own data",
    );
    assert.equal(
      readFileSync(path.join(b.data, "objects", "tools"), "utf8"),
      "the gateway of a",
    );
  } finally {
    for (const p of [a, b]) rmSync(p.root, { recursive: true, force: true });
  }
});

test("a gateway that cannot open the tools server's data restores the rest, keeps its own and says why", () => {
  const a = pair("a", 2);
  try {
    const archive = server(["backup", ...a.args], undefined, of()).out;
    const alone = server(["backup", "--data", a.data]).out;
    for (const [outcome, input, env, withTools] of [
      ["other-key", archive, of(undefined, "8".repeat(64)), true],
      ["other-name", archive, of("api.other.test"), true],
      ["no-server", archive, {}, false],
      ["none", alone, of(), true],
    ] as [string, Buffer, object, boolean][]) {
      const b = pair("b");
      try {
        const r = server(
          [
            "restore",
            "--data",
            b.data,
            ...(withTools ? ["--tools", b.tools] : []),
          ],
          input,
          env,
        );
        assert.equal(r.code, 0, r.err);
        assert.equal(JSON.parse(r.out.toString("utf8")).tools, outcome);
        assert.equal(
          readFileSync(path.join(b.data, "objects", "tools"), "utf8"),
          "the gateway of a",
        );
        assert.equal(says(b.tools), "sealed on b", outcome);
        assert.deepEqual(readdirSync(b.data), ["objects"], outcome);
        assert.deepEqual(
          readdirSync(b.tools).sort(),
          ["auth-secret.key", "workerd"],
          "no staging folder is left",
        );
      } finally {
        rmSync(b.root, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(a.root, { recursive: true, force: true });
  }
});

test("a tools server whose connectors ran is data: a restore needs --replace", () => {
  const a = pair("a", 1);
  const b = pair("b", 3);
  try {
    const archive = server(["backup", ...a.args], undefined, of()).out;
    const refused = server(["restore", ...b.args], archive, of());
    assert.equal(refused.code, 3, refused.err);
    assert.equal(says(b.tools), "sealed on b");
    const r = server(["restore", ...b.args, "--replace"], archive, of());
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out.toString("utf8")).apps, 1);
    assert.equal(says(b.tools), "sealed on a");
    // Which gateway the data belongs to has to be said.
    assert.match(
      server(["backup", ...a.args]).err,
      /--tools needs GATEWAY_TOOLS_SECRET/,
    );
  } finally {
    for (const p of [a, b]) rmSync(p.root, { recursive: true, force: true });
  }
});
