// The backup and restore of docs/known-limits.md ("Backing up and restoring the gateway"), run on a real
// gateway: stop it, pack its data directory with tar, empty the directory, unpack the archive into it,
// start the gateway again, and find everything where it was. The steps are the documented ones with
// the directory in place of the volume's /data; the compose project and the container engine are the
// host's and are not part of this file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, openSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { testServer, client } from "./helpers.mjs";

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r;
};

const call = async (url, p, { method = "GET", as, body } = {}) => {
  const r = await fetch(url + p, {
    method,
    headers: { ...(as ? { authorization: `Bearer ${as}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => null) };
};

test("a gateway packed with tar, emptied and unpacked again comes back with its workspace and its boards", async () => {
  const s1 = await testServer();
  const dataDir = s1.dataDir;
  const scratch = mkdtempSync(path.join(tmpdir(), "cb-backup-"));
  const archive = path.join(scratch, `gateway-data-${new Date().toISOString().slice(0, 10)}.tar.gz`);
  try {
    const c = client(s1.url, "backup");
    await c("PUT", "/repos/api", { url: "https://example.com/u.git" });
    await c("POST", "/repos/api/head", { sha: "7".repeat(40), agent: "alice" });
    assert.equal((await call(s1.url, "/b", { method: "POST", as: "carol", body: { name: "kept" } })).status, 201);
    await call(s1.url, "/b/kept/messages", { method: "POST", as: "carol", body: { channel: "dev", text: "in the backup" } });

    // Take the copy with the gateway stopped.
    await s1.stop();
    run("tar", ["-C", dataDir, "-czf", archive, "."]);
    // Restore: first list the archive, then empty the directory and unpack the archive into it.
    run("tar", ["-tzf", archive]);
    run("sh", ["-c", 'find "$1" -mindepth 1 -delete && test -z "$(ls -A "$1")"', "sh", dataDir]);
    assert.deepEqual(readdirSync(dataDir), [], "the directory is empty before the archive goes back");
    run("sh", ["-c", 'tar -xzf - -C "$1"', "sh", dataDir], { stdio: [openSync(archive, "r"), "pipe", "pipe"] });
    assert.ok(existsSync(path.join(dataDir, "objects")), "the objects directory is back");

    const s2 = await testServer({ dataDir });
    try {
      const c2 = client(s2.url, "backup");
      assert.equal((await c2("GET", "/")).data.repos[0].head, "7".repeat(40));
      assert.deepEqual((await call(s2.url, "/b", { as: "dave" })).data.boards.map((b) => [b.name, b.creator]), [["kept", "carol"]]);
      const texts = (await call(s2.url, "/b/kept/messages?channel=dev", { as: "carol" })).data.messages.map((m) => m.text);
      assert.deepEqual(texts, ["in the backup"]);
      // And it takes writes again.
      assert.equal((await call(s2.url, "/b/kept/messages", { method: "POST", as: "carol", body: { channel: "dev", text: "after the restore" } })).status, 201);
    } finally {
      await s2.stop();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    s1.cleanup();
  }
});
