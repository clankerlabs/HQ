# Recorded logged-out flows

What the harness CLIs pinned in `images/base/Dockerfile` print when they are
not signed in, recorded on a clean runner (Claude Code 2.1.278,
claude-agent-acp 0.100.0, Codex CLI 0.155.1, codex-acp 2.5.0). The sign-in
driver's matchers (`lib/login.mjs`) are tested against these files, and
`test/fixtures/fake-login.mjs` replays them. A CLI version bump re-records
them: the prompts are the CLIs' own text and change between versions.

- `claude-status.json` — `claude auth status` (JSON; exit 0 either way)
- `claude-login.txt` — `claude auth login --claudeai` in a pseudo-terminal:
  an OSC 8 hyperlink to the authorize URL, then the paste prompt
- `codex-status.txt` — `codex login status`
- `codex-device.txt` — `codex login --device-auth`: a URL and a one-time code,
  nothing to paste back

Over ACP, logged out: Claude opens a session and fails the PROMPT with
JSON-RPC -32000 "Authentication required"; Codex fails `session/new` the same
way.

The Antigravity CLI (`agy`, pinned in `images/base/antigravity.pin.json`) has no recording here yet: its
logged-out output has not been captured on a runner. Its sign-in is `agy acp --login`, which asks for a code
pasted back (the paste flow of `lib/login.mjs`); `test/antigravity.test.mjs` runs the harness against a
stand-in `agy` that says only what the protocol says, so no transcript is invented. Record it from a real
logged-out `agy` when the pin is next moved.
