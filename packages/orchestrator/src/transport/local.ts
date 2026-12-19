import * as os from "node:os";
import { spawnScript, type SshRunner, type SshTarget } from "./ssh.js";
import { withEngine } from "../runtime/compose/engine.js";

/**
 * The host transport for a host that IS this machine (transport `local`). It takes the same two calls
 * as the ssh transport (transport/ssh.ts) and the same scripts, so no call site changes: a script goes to
 * `bash -s` here instead of over ssh. There is no key, no host key and no network.
 *
 * Who the script runs as is the target's `user`: `root` runs it as root (through `sudo -n -H` when
 * this process is not root: non-interactive, so a sudo that wants a password fails at once with its
 * own message instead of waiting on a prompt), any other value means "this process's own user", and
 * it must name that user: the transport never switches to someone else.
 */
export function localShell(
  user: string,
  self: { uid: number; name: string } = currentUser(),
): string[] {
  if (user === "root")
    return self.uid === 0 ? ["bash", "-s"] : ["sudo", "-n", "-H", "bash", "-s"];
  if (user !== self.name)
    throw new Error(
      `local: the host's scripts run as \`${user}\`, but this process runs as \`${self.name}\`: run hq as that user, or let the scripts run as root`,
    );
  return ["bash", "-s"];
}

function currentUser(): { uid: number; name: string } {
  const info = os.userInfo();
  return { uid: info.uid, name: info.username };
}

/** Does this target run on this machine? */
export function isLocalTarget(target: Pick<SshTarget, "transport">): boolean {
  return target.transport === "local";
}

export const localRunner: SshRunner = {
  async run(target, script, opts = {}) {
    const [command, ...args] = localShell(target.user);
    const { code, output } = await spawnScript(
      command!,
      args,
      withEngine(script, target.containerEngine),
      opts.log,
      opts.signal,
    );
    if (code !== 0) {
      // The output is in the log already (masked); it is not repeated in the error, which a caller may print unmasked.
      throw new Error(`local: script exited ${code}`);
    }
    return output;
  },
  async waitReady(target, opts = {}) {
    // Nothing to boot: the machine is the one running this. One check that the shell answers.
    const [command, ...args] = localShell(target.user);
    const { code } = await spawnScript(command!, args, "true\n");
    if (code !== 0)
      throw new Error(
        `local: \`${[command, ...args].join(" ")}\` did not run${target.user === "root" ? " (sudo needs a password here: allow it without one for this user, or run hq as root)" : ""}`,
      );
    opts.log?.("local: ready");
  },
};

/** One runner for every target: a local one runs here, any other goes over ssh. */
export function hostRunner(
  ssh: SshRunner,
  local: SshRunner = localRunner,
): SshRunner {
  return {
    run: (t, s, o) => (isLocalTarget(t) ? local : ssh).run(t, s, o),
    waitReady: (t, o) => (isLocalTarget(t) ? local : ssh).waitReady(t, o),
  };
}
