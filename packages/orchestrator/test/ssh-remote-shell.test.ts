import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  defaultSshRunner,
  remoteShell,
  sshDestination,
} from "../src/transport/ssh.ts";
import { HostSpecSchema } from "../src/schema/host.ts";

/**
 * Every script the engine sends is written for root. A login that is not root
 * (the account cloud images give: `ubuntu`, `ec2-user`) runs the same script
 * through `sudo -n`, so a host is not limited to images that allow a root login.
 */
describe("the remote shell", () => {
  const oldPath = process.env.PATH;
  const dirs: string[] = [];
  afterEach(() => {
    process.env.PATH = oldPath;
    for (const d of dirs.splice(0))
      fs.rmSync(d, { recursive: true, force: true });
  });

  it("a login or an address that ssh would read as an option is refused, in the spec and at the call", () => {
    assert.equal(
      sshDestination({ user: "ubuntu", host: "203.0.113.7" }),
      "ubuntu@203.0.113.7",
    );
    assert.equal(
      sshDestination({ user: "root", host: "2001:db8::1" }),
      "root@2001:db8::1",
    );
    assert.throws(
      () => sshDestination({ user: "-oProxyCommand=id", host: "203.0.113.7" }),
      { message: /not a login name/ },
    );
    assert.throws(
      () => sshDestination({ user: "root", host: "-oProxyCommand=id" }),
      { message: /not a host name or an address/ },
    );
    assert.throws(() => sshDestination({ user: "root", host: "a b" }), {
      message: /not a host name/,
    });
    const spec = (ssh: { address: string; user: string }) =>
      HostSpecSchema.safeParse({
        id: "dev",
        zone: "example.com",
        machine: { provider: "existing" },
        runtime: "compose",
        transport: { provider: "ssh", ssh },
      });
    const messages = (r: ReturnType<typeof spec>) =>
      r.success ? [] : r.error.issues.map((i) => i.message);
    assert.ok(
      messages(spec({ address: "-oProxyCommand=id", user: "root" })).includes(
        "a host name or an IP address",
      ),
    );
    assert.ok(
      messages(spec({ address: "203.0.113.7", user: "-l root" })).includes(
        "a login name: letters, digits, `_`, `.` and `-`",
      ),
    );
  });

  it("root pipes into bash; any other login pipes into non-interactive sudo", () => {
    assert.deepEqual(remoteShell("root"), ["bash", "-s"]);
    assert.deepEqual(remoteShell("ubuntu"), ["sudo", "-n", "-H", "bash", "-s"]);
  });

  it("EXECUTED against a stand-in ssh: the argv after user@host is the remote shell, and the script arrives on stdin", async () => {
    const dir = tempDir("fake-ssh-");
    dirs.push(dir);
    const log = path.join(dir, "argv.log");
    fs.writeFileSync(
      path.join(dir, "ssh"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${log}\ncat > ${dir}/stdin.$$\ncat ${dir}/stdin.$$ >> ${dir}/stdin.log\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${dir}:${oldPath}`;
    await defaultSshRunner.run(
      {
        host: "h1",
        user: "root",
        privateKey: "k",
        hostKey: {
          alias: "h",
          line: "h ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA",
        },
      },
      "echo as-root",
    );
    await defaultSshRunner.run(
      {
        host: "h2",
        user: "ubuntu",
        privateKey: "k",
        hostKey: {
          alias: "h",
          line: "h ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA",
        },
      },
      "echo as-ubuntu",
    );
    const [root, ubuntu] = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.match(root!, / root@h1 bash -s$/);
    assert.match(ubuntu!, / ubuntu@h2 sudo -n -H bash -s$/);
    assert.equal(
      fs.readFileSync(path.join(dir, "stdin.log"), "utf8"),
      "echo as-rootecho as-ubuntu",
    );
  });
});
