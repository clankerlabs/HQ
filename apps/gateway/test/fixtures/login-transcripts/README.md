# Recorded logged-out flows

What the sign-in CLIs pinned in `images/features/src/` print when they are
not signed in. The driver's matchers (`src/workspace/agent-login.ts`) are tested against
these files, and `test/fake-login.ts` replays them. A version bump
re-records them: the prompts are the CLIs' own text and change between
versions.

Claude is signed in through the ACP adapter's own CLI
(`claude-agent-acp --cli`, the credentials the adapter reads), not through the
`claude` of the claude-code Feature's `version`, so its `acpVersion` is the pin
that re-records its two files. They were recorded in a clean container of the
base image as a new user, with claude-agent-acp 0.100.0 (its own Claude Code
2.1.316). The Codex files were recorded on a clean runner with Codex CLI
0.155.1 (codex-acp 2.5.0).

- `claude-status.json` — `claude-agent-acp --cli auth status` (JSON; logged
  out it exits 1)
- `claude-login.txt` — `claude-agent-acp --cli auth login --claudeai` in a
  pseudo-terminal: an OSC 8 hyperlink to the authorize URL, then the paste
  prompt
- `codex-status.txt` — `codex login status`
- `codex-device.txt` — `codex login --device-auth`: a URL and a one-time code,
  nothing to paste back

Over ACP, logged out: Claude opens a session and fails the PROMPT with
JSON-RPC -32000 "Authentication required"; Codex fails `session/new` the same
way.

The Antigravity CLI (`agy`, pinned in `images/sources.json`) has no recording here yet: its
logged-out output has not been captured on a runner. Its sign-in is `agy acp --login`, which asks for a code
pasted back (the paste flow of `src/workspace/agent-login.ts`); `test/antigravity.test.ts` runs the harness against a
stand-in `agy` that says only what the protocol says, so no transcript is invented. Record it from a real
logged-out `agy` when the pin is next moved.
