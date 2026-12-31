import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir } from "@clankerlabs/common/testing";
import { defaultSshRunner, type SshTarget } from "../src/transport/ssh.ts";
import {
  HostKeyError,
  firstHostKeyLine,
  hostKeyFingerprint,
  isHostKeyRefusal,
  parseHostKeyLine,
} from "../src/host/hostkey.ts";

/**
 * Every connection checks the host's key. The runner is EXECUTED against a
 * stand-in `ssh` that records its argv and the known_hosts file it was handed
 * (its content and mode AT THE TIME OF THE CALL), so what is pinned is what
 * the real client would have been told.
 */

/** An ed25519 public key blob: string "ssh-ed25519" + string(32 bytes). */
function keyBlob(seed: number): string {
  const type = Buffer.from("ssh-ed25519");
  const raw = Buffer.alloc(32, seed);
  const len = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  return Buffer.concat([len(type.length), type, len(raw.length), raw]).toString(
    "base64",
  );
}
const LINE_A = `dev-host ssh-ed25519 ${keyBlob(1)}`;
const LINE_B = `dev-host ssh-ed25519 ${keyBlob(2)}`;

describe("the host key line", () => {
  it("parses only an ed25519 line, ignores a comment, and fingerprints like OpenSSH", () => {
    assert.deepEqual(parseHostKeyLine(LINE_A), {
      alias: "dev-host",
      type: "ssh-ed25519",
      key: keyBlob(1),
    });
    assert.equal(parseHostKeyLine(`${LINE_A} root@box`)?.key, keyBlob(1));
    assert.equal(parseHostKeyLine("dev-host ssh-rsa AAAA"), undefined);
    assert.equal(parseHostKeyLine(""), undefined);
    assert.equal(parseHostKeyLine("a b"), undefined);
    assert.match(hostKeyFingerprint(LINE_A), /^SHA256:[A-Za-z0-9+/]{43}$/);
    assert.notEqual(hostKeyFingerprint(LINE_A), hostKeyFingerprint(LINE_B));
  });

  const haveKeygen =
    spawnSync("sh", ["-c", "command -v ssh-keygen"]).status === 0;
  (haveKeygen ? it : it.skip)(
    "agrees with ssh-keygen -lf on the same key",
    () => {
      const dir = tempDir("hk-fp-");
      try {
        const f = path.join(dir, "k.pub");
        fs.writeFileSync(f, `${LINE_A.replace("dev-host ", "")}\n`);
        const r = spawnSync("ssh-keygen", ["-lf", f], { encoding: "utf8" });
        assert.equal(r.stdout.split(" ")[1], hostKeyFingerprint(LINE_A));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("picks the line filed under the alias out of a known_hosts file", () => {
    const text = `other ssh-ed25519 ${keyBlob(9)}\n${LINE_A}\n`;
    assert.equal(firstHostKeyLine(text, "dev-host"), LINE_A);
    assert.equal(firstHostKeyLine(text, "nope"), undefined);
  });

  it("recognises ssh's own refusal text and nothing else", () => {
    assert.equal(isHostKeyRefusal("Host key verification failed.\n"), true);
    assert.equal(
      isHostKeyRefusal(
        "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@",
      ),
      true,
    );
    assert.equal(
      isHostKeyRefusal("ssh: connect to host x port 22: Connection refused"),
      false,
    );
  });
});

describe("the ssh runner's host key handling", () => {
  const oldPath = process.env.PATH;
  const dirs: string[] = [];
  afterEach(() => {
    process.env.PATH = oldPath;
    delete process.env.FAKE_SSH_WRITE;
    delete process.env.FAKE_SSH_FAIL;
    for (const d of dirs.splice(0))
      fs.rmSync(d, { recursive: true, force: true });
  });

  /** A stand-in `ssh`: logs argv, the known_hosts it was given, optionally writes a key or refuses. */
  function standIn(): { log: string } {
    const dir = tempDir("fake-ssh-hk-");
    dirs.push(dir);
    const log = path.join(dir, "calls.log");
    fs.writeFileSync(
      path.join(dir, "ssh"),
      [
        "#!/bin/bash",
        `echo "ARGV $*" >> ${log}`,
        'for a in "$@"; do case "$a" in UserKnownHostsFile=*) KH="${a#UserKnownHostsFile=}";; esac; done',
        `echo "KNOWN $(tr '\\n' '|' < "$KH") MODE $(stat -c %a "$KH")" >> ${log}`,
        'if [ -n "$FAKE_SSH_WRITE" ]; then echo "$FAKE_SSH_WRITE" >> "$KH"; fi',
        'echo "KHPATH $KH" >> ' + log,
        'if [ -n "$FAKE_SSH_FAIL" ]; then echo "$FAKE_SSH_FAIL" >&2; exit 255; fi',
        "cat > /dev/null",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.PATH = `${dir}:${oldPath}`;
    return { log };
  }

  const target = (hostKey: SshTarget["hostKey"]): SshTarget => ({
    host: "203.0.113.10",
    user: "root",
    privateKey: "k",
    hostKey,
  });

  it("never turns host key checking off or throws the known hosts away", async () => {
    const { log } = standIn();
    await defaultSshRunner.run(
      target({ alias: "dev-host", line: LINE_A }),
      "echo hi",
    );
    const text = fs.readFileSync(log, "utf8");
    assert.ok(!text.includes("StrictHostKeyChecking=no"), text);
    assert.ok(!text.includes("UserKnownHostsFile=/dev/null"), text);
  });

  it("a recorded key: StrictHostKeyChecking=yes against a 0600 known_hosts that holds exactly that line, removed afterwards", async () => {
    const { log } = standIn();
    await defaultSshRunner.run(
      target({ alias: "dev-host", line: LINE_A }),
      "echo hi",
    );
    const text = fs.readFileSync(log, "utf8");
    assert.ok(text.includes("StrictHostKeyChecking=yes"), text);
    assert.ok(text.includes("HostKeyAlias=dev-host"), text);
    assert.ok(text.includes("HostKeyAlgorithms=ssh-ed25519"), text);
    assert.ok(text.includes("HashKnownHosts=no"), text);
    assert.ok(text.includes(`KNOWN ${LINE_A}| MODE 600`), text);
    const khPath = /KHPATH (.*)/.exec(text)![1]!;
    assert.equal(fs.existsSync(khPath), false);
  });

  it("no recorded key: the first connection records what it saw, through the callback, and later calls are pinned to it", async () => {
    const { log } = standIn();
    process.env.FAKE_SSH_WRITE = LINE_A;
    const recorded: string[] = [];
    const t = target({
      alias: "dev-host",
      record: async (l) => {
        recorded.push(l);
      },
    });
    await defaultSshRunner.waitReady(t, { attempts: 1 });
    assert.deepEqual(recorded, [LINE_A]);
    assert.equal(t.hostKey.line, LINE_A);
    // The first call had an EMPTY known_hosts and accept-new; the second is strict.
    delete process.env.FAKE_SSH_WRITE;
    await defaultSshRunner.run(t, "echo hi");
    const calls = fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("ARGV") || l.startsWith("KNOWN"));
    assert.ok(calls[0]?.includes("StrictHostKeyChecking=accept-new"));
    assert.equal(calls[1], "KNOWN  MODE 600");
    assert.ok(calls[2]?.includes("StrictHostKeyChecking=yes"));
    assert.equal(calls[3], `KNOWN ${LINE_A}| MODE 600`);
    assert.equal(recorded.length, 1);
  });

  it("a changed key is a refusal that names the fix, and `run` sends nothing further", async () => {
    standIn();
    process.env.FAKE_SSH_FAIL =
      "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.";
    const p = defaultSshRunner.run(
      target({ alias: "dev-host", line: LINE_A }),
      "echo secrets",
    );
    await assert.rejects(p, HostKeyError);
    await assert.rejects(p, { message: /hq host trust --host dev-host/ });
    await assert.rejects(p, { message: /SHA256:/ });
  });

  it("waitReady does not retry a refused key: one attempt, then the refusal", async () => {
    const { log } = standIn();
    process.env.FAKE_SSH_FAIL = "Host key verification failed.";
    await assert.rejects(
      defaultSshRunner.waitReady(target({ alias: "dev-host", line: LINE_A }), {
        attempts: 5,
        delayMs: 1,
      }),
      HostKeyError,
    );
    const argvLines = fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("ARGV"));
    assert.equal(argvLines.length, 1);
  });

  it("waitReady asks again while the host does not answer, and gives up after the last attempt", async () => {
    const { log } = standIn();
    // Not a key refusal: a host that is still booting.
    process.env.FAKE_SSH_FAIL = "ssh: connect to host: Connection refused";
    const lines: string[] = [];
    await assert.rejects(
      defaultSshRunner.waitReady(target({ alias: "dev-host", line: LINE_A }), {
        attempts: 3,
        delayMs: 1,
        log: (l) => lines.push(l),
      }),
      { message: /not reachable after 3 attempts/ },
    );
    const argvLines = fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("ARGV"));
    assert.equal(argvLines.length, 3);
    assert.deepEqual(lines, [
      "ssh 203.0.113.10: not ready (attempt 1/3)",
      "ssh 203.0.113.10: not ready (attempt 2/3)",
      "ssh 203.0.113.10: not ready (attempt 3/3)",
    ]);
  });

  it("waitReady stops at the first answer", async () => {
    const { log } = standIn();
    const lines: string[] = [];
    await defaultSshRunner.waitReady(
      target({ alias: "dev-host", line: LINE_A }),
      { attempts: 5, delayMs: 1, log: (l) => lines.push(l) },
    );
    assert.deepEqual(lines, ["ssh 203.0.113.10: ready (attempt 1)"]);
    assert.equal(
      fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("ARGV")).length,
      1,
    );
  });
});
