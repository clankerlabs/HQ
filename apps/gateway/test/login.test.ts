// packages/coordinator/src/agent/login.ts: reading what the harness login CLIs print (the recorded
// transcripts), and driving a login through a pseudo-terminal with the fake
// CLI that replays them.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  loginSpec,
  mask,
  readPrompt,
  runLogin,
  signedIn,
} from "@clankerlabs/coordinator/agent/login";
import { plain } from "@clankerlabs/coordinator/agent/login";
import { tempDir } from "@clankerlabs/common/testing";
import { projectRoot } from "./helpers.ts";
import type { CardPrompt } from "../../../packages/coordinator/src/agent/login.ts";

const T = (f: string) =>
  readFileSync(
    path.join(projectRoot, "test", "fixtures", "login-transcripts", f),
    "utf8",
  );
const FAKE = path.join(projectRoot, "test", "fake-login.ts");
const fakeSpec = (mode: string) => ({
  ...loginSpec("claude"),
  status: { command: process.execPath, args: [FAKE, "status"] },
  login: { command: process.execPath, args: [FAKE, mode] },
});

test("Claude's login: the authorize URL once (not glued to its hyperlink text), and it wants a paste", () => {
  const p = readPrompt(T("claude-login.txt"));
  assert.match(
    p.url!,
    /^https:\/\/claude\.com\/cai\/oauth\/authorize\?code=true&client_id=/,
  );
  assert.equal(p.url!.indexOf("https://", 8), -1);
  assert.match(p.url!, /state=[A-Za-z0-9_-]+$/);
  assert.equal(p.wantsPaste, true);
  assert.equal(p.userCode, null);
  assert.ok(!plain(T("claude-login.txt")).includes("\x1b"));
});

test("Codex's device login: the device URL and the one-time code, nothing to paste", () => {
  const p = readPrompt(T("codex-device.txt"));
  assert.equal(p.url, "https://auth.openai.com/codex/device");
  assert.equal(p.userCode, "X50S-Z77MD");
  assert.equal(p.wantsPaste, false);
});

test("status: Claude's JSON and Codex's text are read the way the CLIs print them", () => {
  const claude = loginSpec("claude", { command: "claude-agent-acp", args: [] });
  assert.deepEqual(claude.status!.args, ["--cli", "auth", "status"]);
  assert.deepEqual(claude.login.args, ["--cli", "auth", "login", "--claudeai"]);
  assert.equal(claude.loggedIn(T("claude-status.json"), 0), false);
  assert.equal(claude.loggedIn('{"loggedIn": true}', 0), true);
  const codex = loginSpec("codex");
  assert.deepEqual(codex.login.args, ["login", "--device-auth"]);
  assert.equal(
    codex.loggedIn(T("codex-status.txt"), 0),
    false,
    "`Not logged in` exits 0",
  );
  assert.equal(codex.loggedIn("Logged in using ChatGPT\n", 0), true);
  assert.equal(mask("code abc#1 typed", "abc#1"), "code ••• typed");
});

test("a Claude login in a pseudo-terminal: the URL out, the right code in, signed in", async () => {
  const dir = tempDir("login-");
  const env = {
    ...process.env,
    FAKE_CREDS: path.join(dir, "creds"),
    FAKE_LOGIN_CODE: "good#code",
  };
  const spec = fakeSpec("login");
  assert.equal(await signedIn(spec, { env }), false);
  const prompts: CardPrompt[] = [];
  const r = await runLogin(spec, {
    env,
    cwd: dir,
    onPrompt: async (p) => void prompts.push(p),
    readSecret: async () => "good#code",
  });
  assert.deepEqual(r, { ok: true, detail: "signed in" });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.needsSecret, true);
  assert.match(
    prompts[0]!.url,
    /^https:\/\/claude\.com\/cai\/oauth\/authorize/,
  );
  assert.ok(existsSync(env.FAKE_CREDS));
  assert.equal(await signedIn(spec, { env }), true);
});

test("a wrong code fails, and the failure never carries what was typed", async () => {
  const dir = tempDir("login-");
  const env = {
    ...process.env,
    FAKE_CREDS: path.join(dir, "creds"),
    FAKE_LOGIN_CODE: "good#code",
  };
  const r = await runLogin(fakeSpec("login"), {
    env,
    cwd: dir,
    onPrompt: async () => {},
    readSecret: async () => "wrong#secret-123",
  });
  assert.equal(r.ok, false);
  assert.match(r.detail, /Invalid code/);
  assert.doesNotMatch(r.detail, /wrong#secret-123/);
  assert.equal(existsSync(env.FAKE_CREDS), false);
});

test("cancelled: no secret comes back, the CLI is stopped", async () => {
  const dir = tempDir("login-");
  const env = { ...process.env, FAKE_CREDS: path.join(dir, "creds") };
  const r = await runLogin(fakeSpec("login"), {
    env,
    cwd: dir,
    onPrompt: async () => {},
    readSecret: async () => null,
  });
  assert.deepEqual(r, { ok: false, detail: "the sign-in was cancelled" });
});

test('a store that cannot be read is not "cancelled": the owner is told the code could not be read', async () => {
  const dir = tempDir("login-");
  const env = { ...process.env, FAKE_CREDS: path.join(dir, "creds") };
  const r = await runLogin(fakeSpec("login"), {
    env,
    cwd: dir,
    onPrompt: async () => {},
    readSecret: async () => {
      throw new Error("the board refused the read");
    },
  });
  assert.equal(r.ok, false);
  assert.match(r.detail, /could not read the code.*the board refused the read/);
});

test("a sign-in whose signal is already aborted ends at once and starts no CLI work", async () => {
  const dir = tempDir("login-");
  const env = { ...process.env, FAKE_CREDS: path.join(dir, "creds") };
  const started = Date.now();
  const r = await runLogin(fakeSpec("login"), {
    env,
    cwd: dir,
    signal: AbortSignal.abort(),
    onPrompt: async () =>
      assert.fail("nothing is shown for a sign-in that was stopped"),
    readSecret: async () =>
      assert.fail("nothing is read for a sign-in that was stopped"),
  });
  assert.deepEqual(r, { ok: false, detail: "the sign-in was stopped" });
  assert.ok(Date.now() - started < 2000);
});

test("a device login needs nothing typed back: it finishes when the CLI does", async () => {
  const dir = tempDir("login-");
  const env = {
    ...process.env,
    FAKE_CREDS: path.join(dir, "creds"),
    FAKE_DEVICE_MS: "200",
  };
  const prompts: CardPrompt[] = [];
  const r = await runLogin(fakeSpec("device"), {
    env,
    cwd: dir,
    onPrompt: async (p) => void prompts.push(p),
    readSecret: async () => assert.fail("a device flow reads no secret"),
  });
  assert.equal(r.ok, true);
  assert.deepEqual(prompts, [
    {
      url: "https://auth.openai.com/codex/device",
      userCode: "X50S-Z77MD",
      needsSecret: false,
    },
  ]);
});
