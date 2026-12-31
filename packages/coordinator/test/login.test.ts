// src/agent/login.ts runLogin: its own three flags (`prompted`, `secret`, `done`) are the login CLI's
// process, not the sign-in card (src/agent/run-lifecycle.ts loginAskLifecycle, which the runner steps). Guards, not
// reproduced: a CLI that ends while the owner's code is awaited, and a sign-in stopped then, each end
// the login once, and a code that comes after the end is never typed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { standIn, tempDir } from "@clankerlabs/common/testing";
import { runLogin } from "../src/agent/login.ts";
import type { CardPrompt } from "../src/agent/login.ts";

// A login CLI that prints its URL and paste prompt, writes what it reads to `typed`, and exits after `exitMs` (or never).
const cli = (typed: string, exitMs: number) => ({
  pastes: true,
  login: {
    command: process.execPath,
    args: [
      "-e",
      `const fs=require("node:fs");process.stdout.write("Open https://example.test/login\\nPaste code here: ");` +
        `process.stdin.on("data",(d)=>fs.appendFileSync(${JSON.stringify(typed)},d));` +
        (exitMs
          ? `setTimeout(()=>process.exit(1),${exitMs});`
          : "setInterval(()=>{},1000);"),
    ],
  },
});

const dir = () => tempDir("login-guard-");
const read = (f: string) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return "";
  }
};

test("a CLI that ends while the code is awaited fails the sign-in once, and a code given after is not typed (guard)", async () => {
  const d = dir();
  const typed = path.join(d, "typed");
  let give: (code: string) => void;
  const prompts: CardPrompt[] = [];
  const r = await runLogin(standIn(cli(typed, 300)), {
    env: process.env,
    cwd: d,
    timeoutMs: 10_000,
    onPrompt: async (p) => void prompts.push(p),
    readSecret: () => new Promise((resolve) => (give = resolve)),
  });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.needsSecret, true);
  assert.equal(r.ok, false);
  assert.match(r.detail, /the sign-in failed/);
  give!("late#code");
  await new Promise((res) => setTimeout(res, 100));
  assert.doesNotMatch(read(typed), /late#code/);
});

test("a sign-in stopped while the code is awaited ends as stopped, once (guard)", async () => {
  const d = dir();
  const typed = path.join(d, "typed");
  const stop = new AbortController();
  let give: (code: string) => void;
  const r = await runLogin(standIn(cli(typed, 0)), {
    env: process.env,
    cwd: d,
    timeoutMs: 10_000,
    signal: stop.signal,
    onPrompt: async () => {},
    readSecret: () =>
      new Promise((resolve) => {
        give = resolve;
        setTimeout(() => stop.abort(), 50);
      }),
  });
  assert.deepEqual(r, { ok: false, detail: "the sign-in was stopped" });
  give!("late#code");
  await new Promise((res) => setTimeout(res, 100));
  assert.doesNotMatch(read(typed), /late#code/);
});
