import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as os from "node:os";
import {
  hostRunner,
  isLocalTarget,
  localRunner,
  localShell,
} from "../src/transport/local.ts";
import type { SshRunner, SshTarget } from "../src/transport/ssh.ts";
import { sharedMasker } from "../src/providers/secrets/mask.ts";

/**
 * The host transport for a host that is this machine: the same scripts the ssh transport sends,
 * run in a shell here. The acceptance: a script's output comes back, a non-zero exit is an error,
 * its log is masked like the ssh transport's, and a runner built from both sends each target to
 * the right one.
 */
const me = os.userInfo().username;
const local = (user = me): SshTarget => ({
  host: "localhost",
  user,
  privateKey: "",
  hostKey: { alias: "local" },
  transport: "local",
});

describe("the local runner", () => {
  it("runs the script in a shell here and returns what it printed, stdout and stderr", async () => {
    const out = await localRunner.run(
      local(),
      'echo "on $(hostname)"\necho to-stderr >&2\n',
    );
    assert.ok(out.includes(`on ${os.hostname()}`), out);
    assert.ok(out.includes("to-stderr"), out);
  });

  it("a script that exits non-zero is an error that names the code and not the output", async () => {
    await assert.rejects(
      localRunner.run(local(), "echo the-output\nexit 3\n"),
      { message: /^local: script exited 3$/ },
    );
  });

  it("masks every logged line, as the ssh transport does, and returns the data as written", async () => {
    const secret = "s3cret-value-for-the-local-runner";
    sharedMasker.add([secret]);
    const log: string[] = [];
    const out = await localRunner.run(local(), `echo "token=${secret}"\n`, {
      log: (l) => log.push(l),
    });
    assert.ok(out.includes(secret), out);
    assert.ok(!log.join("\n").includes(secret));
    assert.equal(log.length, 1);
  });

  it("is ready at once: a shell that answers", async () => {
    const log: string[] = [];
    await localRunner.waitReady(local(), { log: (l) => log.push(l) });
    assert.deepEqual(log, ["local: ready"]);
  });

  it("runs as root through sudo -n when this process is not root, never as anyone else", () => {
    assert.deepEqual(localShell("root", { uid: 0, name: "root" }), [
      "bash",
      "-s",
    ]);
    assert.deepEqual(localShell("root", { uid: 1000, name: "ana" }), [
      "sudo",
      "-n",
      "-H",
      "bash",
      "-s",
    ]);
    assert.deepEqual(localShell("ana", { uid: 1000, name: "ana" }), [
      "bash",
      "-s",
    ]);
    assert.throws(() => localShell("bob", { uid: 1000, name: "ana" }), {
      message: /run as `bob`, but this process runs as `ana`/,
    });
  });
});

describe("one runner for every target", () => {
  it("sends a local target to the local runner and any other to ssh", async () => {
    const calls: string[] = [];
    const fake = (name: string): SshRunner => ({
      run: async (t) => {
        calls.push(`${name}:run:${t.host}`);
        return "";
      },
      waitReady: async (t) => {
        calls.push(`${name}:wait:${t.host}`);
      },
    });
    const runner = hostRunner(fake("ssh"), fake("local"));
    const remote: SshTarget = {
      host: "203.0.113.7",
      user: "root",
      privateKey: "k",
      hostKey: { alias: "far" },
    };
    await runner.run(remote, "true");
    await runner.run(local(), "true");
    await runner.waitReady(remote);
    await runner.waitReady(local());
    assert.deepEqual(calls, [
      "ssh:run:203.0.113.7",
      "local:run:localhost",
      "ssh:wait:203.0.113.7",
      "local:wait:localhost",
    ]);
    assert.equal(isLocalTarget(remote), false);
    assert.equal(isLocalTarget(local()), true);
  });
});
