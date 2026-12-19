import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { defaultSshRunner, type SshTarget } from "../src/transport/ssh.js";
import {
  HostKeyError,
  firstHostKeyLine,
  hostKeyFingerprint,
  isHostKeyRefusal,
  parseHostKeyLine,
} from "../src/host/hostkey.js";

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
    expect(parseHostKeyLine(LINE_A)).toEqual({
      alias: "dev-host",
      type: "ssh-ed25519",
      key: keyBlob(1),
    });
    expect(parseHostKeyLine(`${LINE_A} root@box`)?.key).toBe(keyBlob(1));
    expect(parseHostKeyLine("dev-host ssh-rsa AAAA")).toBeUndefined();
    expect(parseHostKeyLine("")).toBeUndefined();
    expect(parseHostKeyLine("a b")).toBeUndefined();
    expect(hostKeyFingerprint(LINE_A)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(hostKeyFingerprint(LINE_A)).not.toBe(hostKeyFingerprint(LINE_B));
  });

  const haveKeygen =
    spawnSync("sh", ["-c", "command -v ssh-keygen"]).status === 0;
  (haveKeygen ? it : it.skip)(
    "agrees with ssh-keygen -lf on the same key",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hk-fp-"));
      try {
        const f = path.join(dir, "k.pub");
        fs.writeFileSync(f, `${LINE_A.replace("dev-host ", "")}\n`);
        const r = spawnSync("ssh-keygen", ["-lf", f], { encoding: "utf8" });
        expect(r.stdout.split(" ")[1]).toBe(hostKeyFingerprint(LINE_A));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("picks the line filed under the alias out of a known_hosts file", () => {
    const text = `other ssh-ed25519 ${keyBlob(9)}\n${LINE_A}\n`;
    expect(firstHostKeyLine(text, "dev-host")).toBe(LINE_A);
    expect(firstHostKeyLine(text, "nope")).toBeUndefined();
  });

  it("recognises ssh's own refusal text and nothing else", () => {
    expect(isHostKeyRefusal("Host key verification failed.\n")).toBe(true);
    expect(
      isHostKeyRefusal(
        "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@",
      ),
    ).toBe(true);
    expect(
      isHostKeyRefusal("ssh: connect to host x port 22: Connection refused"),
    ).toBe(false);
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-ssh-hk-"));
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
    expect(text).not.toContain("StrictHostKeyChecking=no");
    expect(text).not.toContain("UserKnownHostsFile=/dev/null");
  });

  it("a recorded key: StrictHostKeyChecking=yes against a 0600 known_hosts that holds exactly that line, removed afterwards", async () => {
    const { log } = standIn();
    await defaultSshRunner.run(
      target({ alias: "dev-host", line: LINE_A }),
      "echo hi",
    );
    const text = fs.readFileSync(log, "utf8");
    expect(text).toContain("StrictHostKeyChecking=yes");
    expect(text).toContain("HostKeyAlias=dev-host");
    expect(text).toContain("HostKeyAlgorithms=ssh-ed25519");
    expect(text).toContain("HashKnownHosts=no");
    expect(text).toContain(`KNOWN ${LINE_A}| MODE 600`);
    const khPath = /KHPATH (.*)/.exec(text)![1]!;
    expect(fs.existsSync(khPath)).toBe(false);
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
    expect(recorded).toEqual([LINE_A]);
    expect(t.hostKey.line).toBe(LINE_A);
    // The first call had an EMPTY known_hosts and accept-new; the second is strict.
    delete process.env.FAKE_SSH_WRITE;
    await defaultSshRunner.run(t, "echo hi");
    const calls = fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("ARGV") || l.startsWith("KNOWN"));
    expect(calls[0]).toContain("StrictHostKeyChecking=accept-new");
    expect(calls[1]).toBe("KNOWN  MODE 600");
    expect(calls[2]).toContain("StrictHostKeyChecking=yes");
    expect(calls[3]).toBe(`KNOWN ${LINE_A}| MODE 600`);
    expect(recorded).toHaveLength(1);
  });

  it("a changed key is a refusal that names the fix, and `run` sends nothing further", async () => {
    standIn();
    process.env.FAKE_SSH_FAIL =
      "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.";
    const p = defaultSshRunner.run(
      target({ alias: "dev-host", line: LINE_A }),
      "echo secrets",
    );
    await expect(p).rejects.toBeInstanceOf(HostKeyError);
    await expect(p).rejects.toThrow(/orchestrator host trust --host dev-host/);
    await expect(p).rejects.toThrow(/SHA256:/);
  });

  it("waitReady does not retry a refused key: one attempt, then the refusal", async () => {
    const { log } = standIn();
    process.env.FAKE_SSH_FAIL = "Host key verification failed.";
    await expect(
      defaultSshRunner.waitReady(target({ alias: "dev-host", line: LINE_A }), {
        attempts: 5,
        delayMs: 1,
      }),
    ).rejects.toBeInstanceOf(HostKeyError);
    const argvLines = fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("ARGV"));
    expect(argvLines).toHaveLength(1);
  });

  it("waitReady asks again while the host does not answer, and gives up after the last attempt", async () => {
    const { log } = standIn();
    // Not a key refusal: a host that is still booting.
    process.env.FAKE_SSH_FAIL = "ssh: connect to host: Connection refused";
    const lines: string[] = [];
    await expect(
      defaultSshRunner.waitReady(target({ alias: "dev-host", line: LINE_A }), {
        attempts: 3,
        delayMs: 1,
        log: (l) => lines.push(l),
      }),
    ).rejects.toThrow(/not reachable after 3 attempts/);
    const argvLines = fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("ARGV"));
    expect(argvLines).toHaveLength(3);
    expect(lines).toEqual([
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
    expect(lines).toEqual(["ssh 203.0.113.10: ready (attempt 1)"]);
    expect(
      fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("ARGV")),
    ).toHaveLength(1);
  });
});
