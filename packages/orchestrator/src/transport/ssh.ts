import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { sharedMasker } from "../providers/secrets/mask.js";
import { SSH_ADDRESS_PATTERN, SSH_LOGIN_PATTERN } from "../schema/refs.js";
import {
  HostKeyError,
  firstHostKeyLine,
  isHostKeyRefusal,
} from "../host/hostkey.js";
import type { ContainerEngineId } from "../schema/host.js";
import { withEngine } from "../runtime/compose/engine.js";
import { phase } from "../host/phase.js";
import { pollMachine } from "./poll.machine.js";

/**
 * The SSH seam for the converge. One shape, injected (tests fake it):
 * run a bash script on the host with the script on STDIN. The private key
 * is written to a 0600 temp file for the duration of one call and removed
 * in `finally` — it is never an argument, never an env var, never a stack
 * output (it comes from the secrets provider).
 *
 * THE HOST'S KEY IS CHECKED ON EVERY CONNECTION (host/hostkey.ts). A target
 * carries its `hostKey` policy: with a recorded line the client runs with
 * `StrictHostKeyChecking=yes` against a known_hosts file generated for that
 * one call (0600, in the same private folder as the key, removed with it);
 * with none it is the FIRST USE: `accept-new` against an empty file, and the
 * key the connection saw is handed to `record` (the engine stores it) and
 * pinned on the target for every later call of the run. A refused key is a
 * `HostKeyError`, never retried.
 */
export interface HostKeyPolicy {
  /** The name the key is filed under (the host id): the same host is reached on more than one address. */
  alias: string;
  /** The recorded `<alias> ssh-ed25519 <key>`; absent on first use. Set once the first use has recorded. */
  line?: string | undefined;
  /** First use: told the key the first successful connection saw. May throw (a deliberate `host trust` that does not match). */
  record?: ((line: string) => Promise<void>) | undefined;
}

export interface SshTarget {
  host: string;
  user: string;
  privateKey: string;
  hostKey: HostKeyPolicy;
  /**
   * `local`: the host is the machine this process runs on (transport `local`), and a script runs in
   * a shell here (transport/local.ts). There is no key and no host key to check: `privateKey` is
   * empty and `hostKey` is never consulted. Absent: ssh.
   */
  transport?: "local" | undefined;
  /**
   * The container engine the host's scripts run against (`runtime/compose/engine.ts`): a runner binds
   * it to the scripts' one vocabulary (`withEngine`) before it hands one to the machine. Absent: Docker.
   */
  containerEngine?: ContainerEngineId | undefined;
}

export interface SshRunner {
  /**
   * Run `bash -s` on the host with `script` on stdin; resolves with stdout+stderr, rejects on non-zero exit.
   * `signal`: when it aborts, the transport is sent SIGTERM (the script's own trap does the rest).
   */
  run(
    target: SshTarget,
    script: string,
    opts?: { log?: (line: string) => void; signal?: AbortSignal | undefined },
  ): Promise<string>;
  /** Poll until `true` runs on the host or the attempts are exhausted. */
  waitReady(
    target: SshTarget,
    opts?: {
      attempts?: number;
      delayMs?: number;
      log?: (line: string) => void;
    },
  ): Promise<void>;
}

const SSH_BASE_ARGS = [
  // Host key: one algorithm, filed under the alias, no system-wide file, no
  // DNS, no key rotation by the server. StrictHostKeyChecking and the
  // known_hosts path are per call (`hostKeyArgs`).
  "-o",
  "HostKeyAlgorithms=ssh-ed25519",
  "-o",
  "HashKnownHosts=no",
  "-o",
  "GlobalKnownHostsFile=/dev/null",
  "-o",
  "UpdateHostKeys=no",
  "-o",
  "VerifyHostKeyDNS=no",
  "-o",
  "CheckHostIP=no",
  "-o",
  "LogLevel=ERROR",
  "-o",
  "ServerAliveInterval=30",
  // An address nothing answers on: without it each try waits for the kernel's own timeout, over two minutes.
  "-o",
  "ConnectTimeout=20",
  "-o",
  "BatchMode=yes",
];

interface SshFiles {
  keyFile: string;
  /** The generated known_hosts for this call. */
  knownHosts: string;
}

/**
 * `user@host` as ssh's destination argument. Both come from a host spec or a provider's
 * output, and ssh reads a word that starts with `-` as an option (`-oProxyCommand=...`), so a
 * value that is not a plain login or a plain address is refused before ssh sees it.
 */
export function sshDestination(
  target: Pick<SshTarget, "user" | "host">,
): string {
  if (!SSH_LOGIN_PATTERN.test(target.user))
    throw new Error(`ssh: \`${target.user}\` is not a login name`);
  if (!SSH_ADDRESS_PATTERN.test(target.host))
    throw new Error(`ssh: \`${target.host}\` is not a host name or an address`);
  return `${target.user}@${target.host}`;
}

// The folders that hold a private key right now. A signal ends the process without running
// any `finally`, so the first one removes them and then lets the signal do its work.
const keyDirs = new Set<string>();
let cleanupOnSignal = false;
function removeKeyDirsOnSignal(): void {
  if (cleanupOnSignal) return;
  cleanupOnSignal = true;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => {
      for (const dir of keyDirs)
        fs.rmSync(dir, { recursive: true, force: true });
      process.kill(process.pid, signal);
    });
}

/** The private key and the known_hosts of one run, in a 0700 folder that is removed with them. */
async function withSshFiles<T>(
  target: SshTarget,
  fn: (files: SshFiles) => Promise<T>,
): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-ssh-"));
  keyDirs.add(dir);
  removeKeyDirsOnSignal();
  const keyFile = path.join(dir, "key");
  const { privateKey } = target;
  fs.writeFileSync(
    keyFile,
    privateKey.endsWith("\n") ? privateKey : `${privateKey}\n`,
    { mode: 0o600 },
  );
  const knownHosts = path.join(dir, "known_hosts");
  try {
    return await fn({ keyFile, knownHosts });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    keyDirs.delete(dir);
  }
}

/** The per-call half of the host key arguments: strict against the recorded line, or accept-new against an empty file. */
function hostKeyArgs(target: SshTarget, knownHosts: string): string[] {
  const { alias, line } = target.hostKey;
  fs.writeFileSync(knownHosts, line ? `${line}\n` : "", { mode: 0o600 });
  return [
    "-o",
    `HostKeyAlias=${alias}`,
    "-o",
    `UserKnownHostsFile=${knownHosts}`,
    "-o",
    `StrictHostKeyChecking=${line ? "yes" : "accept-new"}`,
  ];
}

/**
 * After a connection that ended in success: a first use records the key it
 * saw. Throws what `record` throws; the target is pinned only after it returns.
 */
async function afterConnect(target: SshTarget, knownHosts: string) {
  const hk = target.hostKey;
  if (hk.line) return;
  let seen: string | undefined;
  try {
    seen = firstHostKeyLine(fs.readFileSync(knownHosts, "utf8"), hk.alias);
  } catch {
    seen = undefined;
  }
  if (!seen)
    throw new Error(
      `ssh ${target.host}: connected, but no ed25519 host key was seen to record for \`${hk.alias}\` (the host must offer an ssh-ed25519 host key)`,
    );
  await hk.record?.(seen);
  hk.line = seen;
}

function sshExec(
  target: SshTarget,
  files: SshFiles,
  remote: string[],
  stdin: string | undefined,
  log?: (line: string) => void,
  signal?: AbortSignal,
): Promise<{ code: number; output: string }> {
  return spawnScript(
    "ssh",
    [
      ...SSH_BASE_ARGS,
      ...hostKeyArgs(target, files.knownHosts),
      "-i",
      files.keyFile,
      sshDestination(target),
      ...remote,
    ],
    stdin,
    log,
    signal,
  );
}

/**
 * Run a command with `stdin` on its standard input; resolves with its exit code and its stdout and
 * stderr together. Shared by the ssh transport and the local one (transport/local.ts), so a script's
 * output is logged the same way wherever it runs. An aborted `signal` sends the command SIGTERM, once.
 */
export function spawnScript(
  command: string,
  args: string[],
  stdin: string | undefined,
  log?: (line: string) => void,
  signal?: AbortSignal,
): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    const stop = () => child.kill("SIGTERM");
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    // OUTPUT IS MASKED WHERE IT IS LOGGED. Every streamed line passes the
    // process-wide masker holding every resolved secret value. A chunk boundary
    // can fall inside a value, so each stream is buffered to whole lines first.
    // The returned text is the caller's DATA (a file read back, a probe's
    // answer) and stays exactly as the host wrote it.
    let output = "";
    const emit = (line: string) => {
      if (!log) return;
      const masked = sharedMasker.mask(line);
      if (masked) log(masked);
    };
    const lineBuffer = () => {
      let pending = "";
      const decoder = new StringDecoder("utf8");
      return {
        push(chunk: Buffer) {
          pending += decoder.write(chunk);
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) emit(line);
        },
        end() {
          pending += decoder.end();
          if (pending) emit(pending);
          pending = "";
        },
      };
    };
    const out = lineBuffer();
    const err = lineBuffer();
    child.stdout.on("data", (c: Buffer) => {
      output += c.toString("utf8");
      out.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      output += c.toString("utf8");
      err.push(c);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", stop);
      out.end();
      err.end();
      resolve({ code: code ?? 1, output });
    });
    // A command that exits before reading the script closes the pipe: the exit
    // code is the verdict, not the write error.
    child.stdin.on("error", () => {});
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

/**
 * The remote command a script is piped into. Every script the engine sends is
 * written for root (docker, /etc, /opt). Cloud images other than Hetzner's
 * refuse a root login and give a sudo-capable account instead (`ubuntu`,
 * `ec2-user`, `admin`), so a non-root login runs the SAME script through
 * `sudo -n`: non-interactive, it fails at once with sudo's own message when the
 * account needs a password, rather than hanging on a prompt no runner can answer.
 */
export function remoteShell(user: string): string[] {
  // `-H`: root's own HOME, as a root login has it (a tool that writes under
  // `~`, such as the registry login, must not write root-owned files into the
  // login user's home). `-n`: never wait for a password that cannot be typed.
  return user === "root" ? ["bash", "-s"] : ["sudo", "-n", "-H", "bash", "-s"];
}

export const defaultSshRunner: SshRunner = {
  async run(target, script, opts = {}) {
    return withSshFiles(target, async (files) => {
      const { code, output } = await sshExec(
        target,
        files,
        remoteShell(target.user),
        withEngine(script, target.containerEngine),
        opts.log,
        opts.signal,
      );
      if (code !== 0) {
        if (target.hostKey.line && isHostKeyRefusal(output))
          throw new HostKeyError(
            target.hostKey.alias,
            sshDestination(target),
            target.hostKey.line,
          );
        throw new Error(
          `ssh ${target.user}@${target.host}: remote script exited ${code}`,
        );
      }
      await afterConnect(target, files.knownHosts);
      return output;
    });
  },
  async waitReady(target, opts = {}) {
    const attempts = opts.attempts ?? 30;
    const delayMs = opts.delayMs ?? 10_000;
    await withSshFiles(target, async (files) => {
      const run = phase(pollMachine);
      for (let i = 1; ; i++) {
        const { code, output } = await sshExec(
          target,
          files,
          ["true"],
          undefined,
        );
        // A refused key is not a host that is still booting: waiting does not fix it.
        const refused =
          code !== 0 &&
          Boolean(target.hostKey.line) &&
          isHostKeyRefusal(output);
        run.fire(
          code === 0 ? "probe_ok" : refused ? "probe_refused" : "probe_failed",
          { more: i < attempts },
        );
        if (run.state === "ready") {
          await afterConnect(target, files.knownHosts);
          opts.log?.(`ssh ${target.host}: ready (attempt ${i})`);
          return;
        }
        if (run.state === "refused")
          throw new HostKeyError(
            target.hostKey.alias,
            sshDestination(target),
            target.hostKey.line!,
          );
        opts.log?.(`ssh ${target.host}: not ready (attempt ${i}/${attempts})`);
        await new Promise((r) => setTimeout(r, delayMs));
        if (run.state === "exhausted")
          throw new Error(
            `ssh ${target.user}@${target.host}: not reachable after ${attempts} attempts`,
          );
      }
    });
  },
};
