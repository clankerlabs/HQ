// What holds the tools server of this host back until it can start well, and hands it its credentials
// (`gateway-server tools-door`, a small container beside it: packages/orchestrator/src/host/tools.ts).
//
// The tools server reads this gateway's sign-in ONCE, as it starts: one that starts before the gateway's
// public name answers (a host that has just booted, a tunnel that is not up yet) has no sign-in until it is
// started again. So its start command first reads a named pipe that only this process writes:
//
//   1. somebody is reading the pipe: the tools server is starting, and it does not touch its data yet;
//   2. when its version is not the one that last ran on that data, the data is copied to the volume beside it
//      first: a new version changes its data as it starts, and an older one cannot read it afterwards;
//   3. the sign-in answers at its public address;
//   4. the credentials are written to the pipe, and the server starts with them. They are in no file and in
//      no container's settings.
//
// The pipe is the whole protocol: there is nothing to clean up after a crash, and no state but the
// two names kept beside the copy (`ran`, the version that last ran; `of`, the version the copy is from).
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { messageOf } from "@clankerlabs/common/core/values";

/** The name of the pipe in the volume the two containers share. */
const DOOR = "open";

/** The networks this process is on, as `address/bits`: where the host's proxy reaches the tools server from. */
export function ownNetworks(interfaces = networkInterfaces()): string[] {
  return Object.values(interfaces)
    .flatMap((addresses) => addresses ?? [])
    .filter(({ internal, family }) => !internal && family === "IPv4")
    .map(({ address, cidr }) => {
      const bits = Number(cidr?.split("/")[1]);
      const mask = (i: number): number =>
        (0xff00 >> Math.min(8, Math.max(0, bits - 8 * i))) & 0xff;
      return `${address
        .split(".")
        .map((part, i) => Number(part) & mask(i))
        .join(".")}/${bits}`;
    });
}

/** What the tools server's start command evaluates: every credential it has, derived from the one secret. */
export function toolsCredentials(
  secret: string,
  networks: readonly string[],
): string {
  const derive = (purpose: string): string =>
    createHmac("sha256", secret).update(purpose).digest("hex");
  return Object.entries({
    BETTER_AUTH_SECRET: derive("tools-sessions"),
    EXECUTOR_ENCRYPTION_KEY: derive("tools-accounts"),
    SSO_CLIENT_SECRET: secret,
    EXECUTOR_TRUSTED_PROXIES: networks.join(","),
  })
    .map(([name, value]) => `export ${name}='${value}'\n`)
    .join("");
}

const kept = (dir: string, name: string): string =>
  existsSync(path.join(dir, name))
    ? readFileSync(path.join(dir, name), "utf8")
    : "";

/** Keeps the data as it was before `version` first runs on it; says what it did, or null when there was nothing to keep. */
export function keepBefore(
  version: string,
  data: string,
  previous: string,
): string | null {
  const ran = kept(previous, "ran");
  let said: string | null = null;
  // Going back to the version the copy is from: the copy is what that version can read, so it is not replaced.
  if (ran && ran !== version && kept(previous, "of") === version)
    said = `the data has already run on ${ran}, and what it was on ${version} is in the copy`;
  else if (ran && ran !== version && readdirSync(data).length) {
    rmSync(path.join(previous, "of"), { force: true });
    rmSync(path.join(previous, "data"), { recursive: true, force: true });
    execFileSync("cp", ["-a", data, path.join(previous, "data")]);
    writeFileSync(path.join(previous, "of"), ran);
    said = `the data is kept as it was on ${ran}`;
  }
  writeFileSync(path.join(previous, "ran"), version);
  return said;
}

/** Opens the pipe for writing when somebody is reading it, else null. */
function openForReader(pipe: string): number | null {
  try {
    return openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENXIO") return null;
    throw e;
  }
}

export interface ToolsDoor {
  /** The folder of the pipe, which the two containers share. */
  readonly dir: string;
  /** The tools server's data, and the volume its copy is kept on. */
  readonly data: string;
  readonly previous: string;
  /** The version of the tools server that is about to start. */
  readonly version: string;
  /** Where the sign-in it reads is published. */
  readonly discovery: string;
  readonly secret: string;
  readonly networks?: readonly string[];
  readonly log?: (line: string) => void;
  /** Whether the sign-in at an address answers. */
  readonly answers?: (url: string) => Promise<boolean>;
  /** How long to wait before looking again, in milliseconds. */
  readonly every?: number;
  readonly signal?: AbortSignal;
}

/** Runs until `signal` is aborted. */
export async function runDoor({
  dir,
  data,
  previous,
  version,
  discovery,
  secret,
  networks = ownNetworks(),
  log = console.log,
  answers = signInAnswers,
  every = 1000,
  signal,
}: ToolsDoor): Promise<void> {
  const pipe = path.join(dir, DOOR);
  if (!existsSync(pipe)) execFileSync("mkfifo", ["-m", "0644", pipe]);
  else if (!statSync(pipe).isFIFO()) throw new Error(`${pipe} is not a pipe`);
  for (; !signal?.aborted; await sleep(every)) {
    const fd = openForReader(pipe);
    if (fd === null) continue;
    try {
      const said = keepBefore(version, data, previous);
      if (said) log(`tools-door: ${said}`);
      for (let asked = 0; !(await answers(discovery)); asked++) {
        if (asked === 0)
          log(`tools-door: waiting for the sign-in at ${discovery}`);
        if (signal?.aborted) return;
        await sleep(every);
      }
      writeSync(fd, toolsCredentials(secret, networks));
      log("tools-door: opened, the tools server starts");
    } catch (e) {
      // Nothing was written: the server's start command ends, and the container tries again.
      log(`tools-door: not opened: ${messageOf(e)}`);
    } finally {
      closeSync(fd);
    }
  }
}

const signInAnswers = (url: string): Promise<boolean> =>
  fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) }).then(
    ({ ok }) => ok,
    () => false,
  );
