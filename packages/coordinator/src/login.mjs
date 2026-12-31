// Signing a pod's coding agent in from the chat.
//
// The harnesses sign in with their own CLI, interactively: Claude Code prints
// an authorize URL and waits for the code the browser shows to be pasted back;
// Codex prints a device URL and a one-time code to type there; the Antigravity CLI
// (`agy acp --login`) signs in with a Google account by pasting a code in the terminal.
// This module runs
// that CLI in a pseudo-terminal (`script`, util-linux, in every Debian base),
// reads what it prints, hands the URL (and the code) to the chat as a sign-in
// card, and -- when the CLI asks for one -- types back the secret the agent's
// OWNER pasted in the app (apps/gateway/src/workspace/agent-login.ts holds it in memory, read once).
//
// What the CLIs print is recorded in test/fixtures/login-transcripts/ for the
// versions pinned in images/features/src/; a version bump re-records it. The
// Antigravity CLI's is not recorded yet (it needs a real login): its paste prompt is matched by
// the words the binary carries ("Paste the authorization code"), a URL and a quiet terminal
// still show the card after the fallback, and it has no status command.
//
// THE SECRET IS NEVER LOGGED OR ECHOED: the terminal echoes what is typed, so
// nothing the CLI prints after it is passed on, and any error text that could
// carry it is masked first.

import { spawn } from "node:child_process";
import { LOGIN_CLI } from "./login-cli-lifecycle.mjs";
import { transition } from "./lifecycle.mjs";

const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
// The CLI is ready for the person when it has printed its own marker: the paste prompt (Claude's) or
// the one-time code (Codex's). A terminal that prints the URL and goes quiet before the marker is
// slow, not done, so a quiet spell is no signal; only a CLI whose marker we do not know (its words
// changed) is shown after this long without one, as a flow with nothing to paste.
const PROMPT_FALLBACK_MS = 20_000;

/** Strip terminal control: OSC (hyperlinks), CSI (colour, cursor), the rest. */
export function plain(s) {
  return String(s)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][A-Z0-9]/g, "")
    .replace(/\x1b[78=>DEHMNOZc]/g, "")
    .replace(/\r/g, "");
}

/**
 * What a login CLI has printed so far, read: the URL to open, a one-time code
 * to type there (device flows), and whether it is waiting for something to be
 * pasted back.
 */
export function readPrompt(raw) {
  const text = plain(raw);
  const urls = [...text.matchAll(/https:\/\/[^\s"'<>]+/g)].map((m) => m[0]);
  // A hyperlink can leave its target glued to its text: keep the first URL whole.
  let url = urls[0] ?? null;
  if (url) {
    const again = url.indexOf("https://", 8);
    if (again > 0) url = url.slice(0, again);
  }
  const code = /\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/.exec(text);
  return {
    url,
    userCode: code ? code[1] : null,
    // Claude Code's "Paste code here", the Antigravity CLI's "Paste the authorization code below" and
    // "Enter the authorization code". Codex's device flow says "one-time code" and matches none.
    wantsPaste: /(?:paste|enter) (?:the )?(?:authorization )?code/i.test(text),
  };
}

export function mask(text, secret) {
  let s = String(text ?? "");
  if (secret) s = s.split(secret).join("•••");
  return s;
}

const quote = (a) => `'${String(a).replace(/'/g, "'\\''")}'`;

/** The sign-in commands for a harness. `adapter` is the ACP adapter command. */
export function loginSpec(harness, adapter = {}) {
  if (harness === "antigravity") {
    // `agy acp --login` signs in with Google by pasting a code in the terminal, and works over ssh,
    // so it needs no browser here. The CLI has no sign-in status command: `status` is absent, the
    // check answers "unknown", and the pod learns it is signed out from ACP's authentication error.
    const cmd = adapter.command ?? "agy";
    return {
      provider: "antigravity",
      method: "google-code",
      pastes: true,
      title: "Sign the Antigravity CLI in with your Google account",
      status: null,
      login: { command: cmd, args: [...(adapter.args ?? ["acp"]), "--login"] },
      loggedIn: () => null,
    };
  }
  if (harness === "codex") {
    return {
      provider: "codex",
      method: "chatgpt-device",
      title: "Sign Codex in with ChatGPT",
      status: { command: "codex", args: ["login", "status"] },
      login: { command: "codex", args: ["login", "--device-auth"] },
      loggedIn: (out, code) => code === 0 && !/not logged in/i.test(out) && /logged in/i.test(out),
    };
  }
  // Claude: the adapter's own CLI (`--cli`), so the credentials it writes are
  // the ones the adapter reads.
  const cmd = adapter.command ?? "claude-agent-acp";
  const pre = [...(adapter.args ?? []), "--cli"];
  return {
    provider: "claude",
    method: "claude-ai",
    pastes: true, // its sign-in ends with a code pasted back
    title: "Sign Claude Code in with your Claude account",
    status: { command: cmd, args: [...pre, "auth", "status"] },
    login: { command: cmd, args: [...pre, "auth", "login", "--claudeai"] },
    loggedIn: (out, code) => {
      try {
        return JSON.parse(plain(out).trim().replace(/^[^{]*/, "")).loggedIn === true;
      } catch {
        return false;
      }
    },
  };
}

/** Is the harness signed in? true, false, or null when the check itself failed (or the CLI has no check). */
export function signedIn(spec, { env, cwd, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    if (!spec.status) {
      resolve(null);
      return;
    }
    let out = "";
    let child;
    try {
      child = spawn(spec.status.command, spec.status.args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(spec.loggedIn(out, code));
    });
  });
}

/**
 * Run the login CLI in a pseudo-terminal.
 *
 *   onPrompt({url, userCode, needsSecret}) -> Promise   post the sign-in card
 *   readSecret() -> Promise<string|null>                 the owner's paste (null: gave up)
 *
 * Resolves {ok, detail}. `detail` never carries the secret.
 */
export function runLogin(spec, { env, cwd, onPrompt, readSecret, signal, timeoutMs = LOGIN_TIMEOUT_MS, log = () => {} }) {
  return new Promise((resolve) => {
    const cmdline = [spec.login.command, ...spec.login.args].map(quote).join(" ");
    // `script` gives the CLI a terminal (both CLIs refuse to prompt without
    // one) and relays our stdin to it.
    const child = spawn("script", ["-qfec", cmdline, "/dev/null"], {
      cwd,
      env: { ...env, NO_BROWSER: "1", BROWSER: "true", TERM: env?.TERM || "xterm-256color", COLUMNS: "400" },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let out = "";
    // Where the run is (src/login-cli-lifecycle.mjs): every end, whichever comes first, is one event, and
    // an event that finds the run over is refused.
    let at = LOGIN_CLI.initial;
    const happen = (event, ctx) => {
      const r = transition(LOGIN_CLI, at, event, ctx);
      if (r.ok) at = r.state;
      return r;
    };
    let secret = null;
    let settle = null;
    const conclude = (ok, detail) => {
      clearTimeout(timer);
      clearTimeout(settle);
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* gone */
      }
      resolve({ ok, detail: mask(detail, secret) });
    };
    /** The run ends by `event`, once: a second end finds it over and says nothing. */
    const finish = (event, ok, detail) => {
      if (happen(event).ok) conclude(ok, detail);
    };
    const timer = setTimeout(() => finish("timeout", false, "the sign-in took too long; start it again"), timeoutMs);
    timer.unref?.();
    signal?.addEventListener?.("abort", () => finish("stopped", false, "the sign-in was stopped"));
    // A signal that was aborted before this call never fires again.
    if (signal?.aborted) finish("stopped", false, "the sign-in was stopped");
    // The CLI can end between its prompt and our paste: that is a failed sign-in, not a crash.
    child.stdin.on("error", (e) => finish("stdin_error", false, `the sign-in ended before the code was typed (${e.message})`));

    const prompt = async (fallback = false) => {
      if (at !== "starting") return;
      const p = readPrompt(out);
      if (!p.url) return;
      happen("prompt_found");
      // A CLI that printed no marker we know (the fallback) is the flow its spec says it is.
      const needsSecret = p.wantsPaste || (fallback && spec.pastes === true);
      try {
        await onPrompt({ url: p.url, userCode: p.userCode, needsSecret });
      } catch (e) {
        finish("card_failed", false, `could not show the sign-in: ${e.message}`);
        return;
      }
      // The run may have ended while the card was going up: then there is no one to ask.
      if (!happen("card_shown", { needsSecret }).ok) return;
      if (!needsSecret) return; // a device flow: the CLI finishes when the person approves
      // `null` is the person giving up; a read that FAILED is something else, and is said so.
      let unread = null;
      const s = await readSecret().catch((e) => {
        unread = e;
        return null;
      });
      if (unread) {
        finish("secret_unread", false, `could not read the code: ${unread.message}`);
        return;
      }
      if (!s) {
        finish("secret_none", false, "the sign-in was cancelled");
        return;
      }
      if (!happen("secret_typed").ok) return;
      secret = s;
      child.stdin.write(`${s}\r`);
    };
    const onData = (d) => {
      // Before the secret is typed the output is the CLI's prompt; after, the
      // terminal echoes the secret, so nothing more is read for the card.
      if (secret === null) out += d.toString("utf8");
      else out += mask(d.toString("utf8"), secret);
      if (at === "starting") {
        clearTimeout(settle);
        const p = readPrompt(out);
        // Wait for the prompt to finish printing (the URL first, the paste
        // prompt or the code just after it).
        if (p.url && (p.wantsPaste || p.userCode)) prompt();
        else if (p.url) settle = setTimeout(() => prompt(true), PROMPT_FALLBACK_MS);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (e) => finish("spawn_error", false, `could not start the sign-in (${e.message})`));
    child.on("exit", (code) => {
      const ended = happen("exited");
      if (!ended.ok) return;
      const tail = plain(out).trim().split("\n").slice(-3).join(" ").slice(0, 400);
      log(`sign-in CLI exited ${code}`);
      if (ended.effects.includes("end-not-started")) conclude(false, `the sign-in did not start: ${tail || `exit ${code}`}`);
      else conclude(code === 0, code === 0 ? "signed in" : `the sign-in failed: ${tail || `exit ${code}`}`);
    });
  });
}
