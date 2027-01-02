// The third harness, the Antigravity CLI (`agy`): how the coordinator runs it and signs it in.
// What `agy` itself prints is NOT recorded here (that needs a real Google sign-in, so it is
// proven on a real host); these tests use a stand-in program for the CLI and so check the
// coordinator's side only: the command, the environment, the paste flow and the check.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { standIn } from "@clankerlabs/common/testing";

import { HARNESSES } from "@clankerlabs/coordinator/agent/harnesses";
import { AgentRunner } from "@clankerlabs/coordinator/agent/runner";
import {
  loginSpec,
  readPrompt,
  runLogin,
  signedIn,
} from "@clankerlabs/coordinator/agent/login";
import { tempDir } from "@clankerlabs/common/testing";
import type { CardPrompt } from "../../../packages/coordinator/src/agent/login.ts";

// A stand-in `agy`: records its argv and the update switch, prints a URL and a paste prompt,
// and signs in when the line it reads is FAKE_LOGIN_CODE. Its words are its own, not Google's.
function fakeAgy(dir: string) {
  const file = path.join(dir, "stand-in-agy.mjs");
  writeFileSync(
    file,
    `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const out = process.env.FAKE_RECORD;
writeFileSync(out + ".argv", JSON.stringify(process.argv.slice(2)));
writeFileSync(out + ".env", JSON.stringify({ update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null, role: process.env.GATEWAY_ROLE ?? null }));
process.stdout.write("Open https://login.example.test/authorize?state=abc in a browser.\\r\\nPaste the code here: ");
createInterface({ input: process.stdin }).once("line", (line) => {
  if (line.trim() === process.env.FAKE_LOGIN_CODE) {
    writeFileSync(out + ".creds", "{}");
    process.stdout.write("\\r\\nSigned in.\\r\\n");
    process.exit(0);
  }
  process.stdout.write("\\r\\nWrong code.\\r\\n");
  process.exit(1);
});
`,
  );
  return file;
}

test("the Antigravity harness runs `agy acp`, with its own updater off, next to Claude Code and Codex", () => {
  const dir = tempDir("agy-");
  const runner = new AgentRunner({
    client: standIn({ options: {}, boardName: () => "acme" }),
    harness: "antigravity",
    stateDir: dir,
    cwd: dir,
  });
  assert.deepEqual(runner.program, {
    name: "Antigravity",
    command: "agy",
    args: ["acp"],
    mode: HARNESSES.antigravity.mode,
  });
  assert.equal(runner.childEnv().AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(runner.childEnv().GATEWAY_ROLE, "agent");
  // The other two harnesses keep their adapters and their environment.
  const claude = new AgentRunner({
    client: standIn({ options: {}, boardName: () => "acme" }),
    harness: "claude",
    stateDir: dir,
    cwd: dir,
  });
  const codex = new AgentRunner({
    client: standIn({ options: {}, boardName: () => "acme" }),
    harness: "codex",
    stateDir: dir,
    cwd: dir,
  });
  assert.equal(claude.program.command, "claude-agent-acp");
  assert.equal(codex.program.command, "codex-acp");
  assert.equal(
    claude.childEnv().AGY_CLI_DISABLE_AUTO_UPDATE,
    process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  );
});

test("its sign-in is `agy acp --login`, a paste flow, and it has no status command: the check answers unknown", async () => {
  const spec = loginSpec("antigravity");
  assert.equal(spec.provider, "antigravity");
  assert.equal(spec.pastes, true);
  assert.deepEqual(
    [spec.login.command, ...spec.login.args],
    ["agy", "acp", "--login"],
  );
  assert.equal(spec.status, null);
  assert.equal(
    await signedIn(spec, { env: process.env }),
    null,
    "no status command: neither signed in nor out",
  );
  // A command named on the command line (`--command`) keeps its own arguments.
  const named = loginSpec("antigravity", {
    command: "/opt/agy",
    args: ["acp", "--sandbox"],
  });
  assert.deepEqual(
    [named.login.command, ...named.login.args],
    ["/opt/agy", "acp", "--sandbox", "--login"],
  );
});

test("a login through the stand-in: the URL out, the code in, signed in; the CLI got `acp --login` and the pinned-updater switch", async () => {
  const dir = tempDir("agy-");
  const program = fakeAgy(dir);
  const record = path.join(dir, "rec");
  const runner = new AgentRunner({
    client: standIn({ options: {}, boardName: () => "acme" }),
    harness: "antigravity",
    command: process.execPath,
    args: [program, "acp"],
    stateDir: dir,
    cwd: dir,
  });
  const spec = runner.signIn.spec;
  assert.deepEqual(spec.login.args, [program, "acp", "--login"]);
  const prompts: CardPrompt[] = [];
  const r = await runLogin(spec, {
    env: {
      ...runner.childEnv(),
      FAKE_RECORD: record,
      FAKE_LOGIN_CODE: "good-code",
    },
    cwd: dir,
    onPrompt: async (p) => void prompts.push(p),
    readSecret: async () => "good-code",
  });
  assert.deepEqual(r, { ok: true, detail: "signed in" });
  assert.deepEqual(prompts, [
    {
      url: "https://login.example.test/authorize?state=abc",
      userCode: null,
      needsSecret: true,
    },
  ]);
  assert.deepEqual(JSON.parse(readFileSync(`${record}.argv`, "utf8")), [
    "acp",
    "--login",
  ]);
  assert.deepEqual(JSON.parse(readFileSync(`${record}.env`, "utf8")), {
    update: "true",
    role: "agent",
  });
  assert.ok(existsSync(`${record}.creds`));
});

test("a wrong code fails the stand-in's login without carrying the code", async () => {
  const dir = tempDir("agy-");
  const program = fakeAgy(dir);
  const spec = loginSpec("antigravity", {
    command: process.execPath,
    args: [program, "acp"],
  });
  const r = await runLogin(spec, {
    env: {
      ...process.env,
      FAKE_RECORD: path.join(dir, "rec"),
      FAKE_LOGIN_CODE: "good-code",
    },
    cwd: dir,
    onPrompt: async () => {},
    readSecret: async () => "wrong-secret-77",
  });
  assert.equal(r.ok, false);
  assert.match(r.detail, /Wrong code/);
  assert.doesNotMatch(r.detail, /wrong-secret-77/);
  assert.equal(existsSync(path.join(dir, "rec.creds")), false);
});

test("the words the CLI's binary carries for its paste prompt are read as a paste prompt, so the card needs no wait", () => {
  for (const line of [
    "Paste the authorization code below: ",
    "Enter the authorization code: ",
    "Please enter the authorization code.",
  ]) {
    const p = readPrompt(
      `Open https://login.example.test/authorize?state=abc in a browser.\r\n${line}`,
    );
    assert.equal(p.wantsPaste, true, line);
    assert.equal(p.url, "https://login.example.test/authorize?state=abc");
  }
  // Codex's device flow is not one.
  assert.equal(
    readPrompt(
      "Visit https://login.example.test/device and enter this one-time code ABCD-EFGH12",
    ).wantsPaste,
    false,
  );
});
