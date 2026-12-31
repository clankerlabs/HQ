// What the tests of more than one package need: a scratch folder, files in it, git, a server on a free port, a wait.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = new Set<string>();
process.once("exit", () => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A new folder for this process, removed when it exits. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  scratch.add(dir);
  return dir;
}

/** Writes files (path to text) under a folder, with the folders they need. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

/** Every file under `dir`, in all its folders; with `named`, those whose name it matches. */
export const filesUnder = (dir: string, named = /./): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && named.test(e.name))
    .map((e) => path.join(e.parentPath, e.name));

/** What git runs with in a test: an author of its own, and no setting of this machine (a signing key, a hook). */
export const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** Runs git in a folder and returns what it printed; it throws what git said when git fails. */
export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** Commits one file with this text and returns the commit. */
export function commitFile(
  cwd: string,
  file: string,
  text: string,
  message = `edit ${file}`,
): string {
  writeFiles(cwd, { [file]: text });
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

/** Starts a server on a free port of this machine and returns its address. */
export async function listen(
  server: Server,
): Promise<{ url: string; port: number }> {
  await new Promise<void>((done, failed) => {
    server.once("error", failed);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the server has no port");
  return { url: `http://127.0.0.1:${address.port}`, port: address.port };
}

export const sleep = (ms: number) =>
  new Promise<void>((done) => setTimeout(done, ms));

/** Asks again until the answer is truthy, and returns it. */
export async function waitFor<T>(
  ask: () => T | Promise<T>,
  { timeoutMs = 10_000, every = 25, what = "the condition" } = {},
): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const answer = await ask();
    if (answer) return answer;
    if (Date.now() > end)
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(every);
  }
}

/** What `JSON.parse` gives: an answer a test reads fields of, with no type to hold it to. */
export type Json = ReturnType<typeof JSON.parse>;

/** A stand-in for a value of which the code under test reads only these parts. */
export const standIn = <T>(parts: unknown): T => parts as T;

/**
 * `actual` has these parts. An object may have more fields than named; a list must have as many items as
 * named, which `assert.partialDeepStrictEqual` alone does not ask.
 */
export function assertParts(actual: unknown, parts: unknown): void {
  assert.partialDeepStrictEqual(actual, parts);
  sameLengths(actual, parts, "");
}

function sameLengths(actual: Json, parts: Json, at: string): void {
  if (parts === null || typeof parts !== "object") return;
  if (Array.isArray(parts))
    assert.equal(
      actual.length,
      parts.length,
      `the items of ${at || "the list"}`,
    );
  for (const key of Object.keys(parts))
    sameLengths(actual[key], parts[key], `${at}.${key}`);
}

/** A promise the test settles by hand. */
export function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The nth of a list, which must be there. */
export function nth<T>(list: readonly T[], i: number): T {
  const x = list[i];
  if (x === undefined) throw new Error(`nothing at ${i}`);
  return x;
}
