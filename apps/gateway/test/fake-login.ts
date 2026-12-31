#!/usr/bin/env node
// A harness's sign-in CLI, logged out, for the sign-in's tests: it replays
// what the real ones print (test/fixtures/login-transcripts/).
//
//   fake-login.ts status   prints Claude's `auth status` JSON (FAKE_CREDS decides)
//   fake-login.ts login    the Claude flow: URL, paste prompt, reads the code;
//                           FAKE_LOGIN_CODE is the right one -> writes FAKE_CREDS
//   fake-login.ts device   the Codex flow: URL + code, approves after FAKE_DEVICE_MS
// FAKE_PROMPT_DELAY_MS: the Claude flow prints its paste prompt that late after the URL.
// FAKE_STATUS_DELAY_MS: `status` answers that late.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const transcript = (f: string) =>
  readFileSync(path.join(here, "fixtures", "login-transcripts", f), "utf8");
const creds = process.env.FAKE_CREDS ?? "";
const mode = process.argv[2];

if (mode === "status") {
  if (process.env.FAKE_STATUS_DELAY_MS)
    await new Promise((r) =>
      setTimeout(r, Number(process.env.FAKE_STATUS_DELAY_MS)),
    );
  process.stdout.write(
    JSON.stringify(
      { loggedIn: existsSync(creds), authMethod: "none" },
      null,
      2,
    ) + "\n",
  );
  process.exit(0);
}
if (mode === "device") {
  process.stdout.write(transcript("codex-device.txt"));
  setTimeout(
    () => {
      writeFileSync(creds, "{}");
      process.stdout.write("Successfully logged in\r\n");
      process.exit(0);
    },
    Number(process.env.FAKE_DEVICE_MS ?? 300),
  );
} else {
  const shown = transcript("claude-login.txt");
  const at = shown.indexOf("Paste code");
  if (process.env.FAKE_PROMPT_DELAY_MS && at > 0) {
    process.stdout.write(shown.slice(0, at));
    await new Promise((r) =>
      setTimeout(r, Number(process.env.FAKE_PROMPT_DELAY_MS)),
    );
    process.stdout.write(shown.slice(at));
  } else {
    process.stdout.write(shown);
  }
  if (!process.stdin.isTTY) {
    process.stderr.write(
      "Raw mode is not supported on the current process.stdin\n",
    );
    process.exit(1);
  }
  const rl = createInterface({ input: process.stdin });
  rl.once("line", (line) => {
    if (line.trim() === process.env.FAKE_LOGIN_CODE) {
      writeFileSync(creds, "{}");
      process.stdout.write("\r\nLogin successful.\r\n");
      process.exit(0);
    }
    process.stdout.write("\r\nOAuth error: Invalid code\r\n");
    process.exit(1);
  });
}
