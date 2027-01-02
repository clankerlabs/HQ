import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ROOT } from "./helpers/repository.ts";

/**
 * The pod's scripts keep their state through `images/lib/state.sh`: a transition is `state_move` (one atomic
 * rename, under a lock, refused unless the file says FROM) or a recorded
 * intent. A hand-written "check the file, then act" is how a crash between two
 * writes left a state nobody expected. This guard lists every RAW write that is
 * left in `images/entrypoint.sh` and `images/bin/*`, each with the reason it is
 * not a state transition, and fails on:
 *
 *  - a raw atomic replace (`mv -f`) or a write to a marker-shaped name that is
 *    not on the list: new state must go through the library, or be listed here
 *    with a reason someone can disagree with;
 *  - a list entry that no longer matches a line (a stale excuse);
 *  - a script that holds state and does not use the library at all.
 */
const IMAGES = path.join(ROOT, "images");

interface Allowed {
  file: string;
  /** A substring of the (comment-free, whitespace-normalised) line. */
  line: string;
  reason: string;
}

const ALLOWED: Allowed[] = [
  // ── images/entrypoint.sh ───────────────────────────────────────────────
  {
    file: "entrypoint.sh",
    line: 'mv -f "$f.tmp.$$" "$f"',
    reason:
      "ssh_keys_put: the key cache and its fetch time are DATA replaced whole (readers run as nobody); the state word keys.state moves with state_move, written after them",
  },
  {
    file: "entrypoint.sh",
    line: 'mv -f "$FACTORY_EGRESS_SUDOERS.tmp" "$FACTORY_EGRESS_SUDOERS"',
    reason:
      "a sudoers drop-in is configuration written once per boot (visudo-style atomic replace), not a state word",
  },
  {
    file: "entrypoint.sh",
    line: 'mv -f "$FACTORY_MACHINE_SUDOERS.tmp" "$FACTORY_MACHINE_SUDOERS"',
    reason:
      "install_machine_egress: the sudoers drop-in that keeps the machine's proxy and CA for the repo user is configuration written once per boot (atomic replace), not a state word",
  },
  {
    file: "entrypoint.sh",
    line: 'mv -f "$tmp" "$FACTORY_SUDOERS_NARROW"',
    reason:
      "apply_sudo_policy: the narrow sudoers list is configuration rendered from the environment on every start (visudo-checked, then replaced whole so sudo never reads half of it), not a state word",
  },
  {
    file: "entrypoint.sh",
    line: 'mv -f "$logf.tail" "$logf"',
    reason:
      "trims a failed hook's own log to its tail; a log, not state, and only this boot's run_hooks writes it",
  },
  {
    file: "entrypoint.sh",
    line: 'mv -f "$req" "$busy"',
    reason:
      "the select queue's CLAIM: one rename takes a request out of the queue, so a request landing meanwhile is never deleted unread (docs: factory-pod-select header)",
  },
  {
    file: "entrypoint.sh",
    line: 'mv -f "$resdir/.$id.tmp" "$resdir/$id.json"',
    reason:
      "a select ANSWER (output, one file per request id, read once by its requester); the machine's state is in factory-pod-select",
  },
  {
    file: "entrypoint.sh",
    line: '>>"$FACTORY_HOOKS_REPORT"',
    reason:
      "the hook report is an append-only log, one line per hook run this boot (removed first thing on the next boot); the writer never reads it back",
  },
  {
    file: "entrypoint.sh",
    line: '>"$FACTORY_START_STATUS"',
    reason:
      "factory-start's recorded outcome and output, a report written once per boot for verify to quote; nothing acts on it",
  },
  // ── images/bin ─────────────────────────────────────────────────────────
  {
    file: "bin/factory-pod-connections",
    line: '"$f.tmp.$$" && mv -f "$f.tmp.$$" "$f"',
    reason:
      "cred_set_since: the outage's start is a TIMESTAMP datum written whole; the credential's state word moves with state_move (cred_set)",
  },
  {
    file: "bin/factory-pod-connections",
    line: 'mv -f "$tmp" "$f"',
    reason:
      "installs the credential VALUE file (0400, replaced whole); the debt it creates is recorded first with reload_move",
  },
  {
    file: "bin/factory-pod-connections",
    line: 'mv -f "$ALLOWED.tmp.$$" "$ALLOWED"',
    reason:
      "what the gateway last said a person allows, and until when: a DATUM written whole; the proxy's reload it may owe moves with reload_move",
  },
  {
    file: "bin/factory-pod-connections",
    line: 'mv -f "$tmp" "$live"',
    reason:
      "installs the proxy's own config (0400, replaced whole); the debt it creates is recorded first with reload_move",
  },
  {
    file: "bin/factory-pod-select",
    line: '"$DYNAMIC_DIR/.$PROJECT.yml.tmp" && mv -f',
    reason:
      "install_routes: the ONE Traefik file, an atomic rename in the watched directory (Traefik hot-loads on rename); step 1 of the selection machine, recorded by its intent and state",
  },
  {
    file: "bin/factory-select",
    line: 'mv -f "$REQUESTS/.select.request.$id" "$req"',
    reason:
      "a requester publishes its OWN request file whole (one file per request id); the queue's claim and answer are net's",
  },
  {
    file: "bin/factory-try",
    line: 'mv -f "$NOW.tmp" "$NOW"',
    reason:
      "what the trial is ABOUT (the review, the step, why it failed), data replaced whole for the app to show; its state word moves with state_move",
  },
  {
    file: "bin/factory-try",
    line: ': >"$TRY_DIR/$ME.ready"',
    reason:
      "says that this repository's window is up, written once when it starts; no state depends on it",
  },
  {
    file: "bin/factory-try",
    line: 'mv -f "$REQUEST" "$taken"',
    reason:
      "the CLAIM of a request: one rename takes it, so one that lands meanwhile is never lost",
  },
];

const MARKERS =
  /(?:>>?|\btouch\b|:\s*>)\s*["']?[^\s;&|"']*(?:\.state|\.applied|\.pending|\.since|\.checked|\.ready|booted|healthy|\.protocol|\.status|\.tsv|\.intent|\.result|READY|HEALTHY|BOOTED|PENDING|MARKER|REPORT|STATUS|SINCE|CHECKED)/;
const REPLACE = /\bmv -f\b/;

function scripts(): { rel: string; lines: string[] }[] {
  const files = [
    "entrypoint.sh",
    ...fs.readdirSync(path.join(IMAGES, "bin")).map((f) => `bin/${f}`),
  ];
  return files.map((rel) => ({
    rel,
    lines: fs
      .readFileSync(path.join(IMAGES, rel), "utf8")
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .map((l) => l.replace(/\s+/g, " ").trim()),
  }));
}

/** The raw state-ish writes a script holds: its lines, minus the redirect to the null device. */
export function rawWrites(
  lines: string[],
): { line: string; why: "replace" | "marker" }[] {
  const out: { line: string; why: "replace" | "marker" }[] = [];
  for (const l of lines) {
    const stripped = l
      .replace(/[0-9&]?>\s*&[0-9]/g, "")
      .replace(/[0-9&]?>\s*\/dev\/null/g, "");
    if (REPLACE.test(stripped)) out.push({ line: l, why: "replace" });
    else if (MARKERS.test(stripped)) out.push({ line: l, why: "marker" });
  }
  return out;
}

describe("the pod's scripts keep state through state.sh; every raw write is listed with a reason", () => {
  const all = scripts();

  it("no raw atomic replace or marker write is unlisted", () => {
    const unlisted: string[] = [];
    for (const s of all)
      for (const w of rawWrites(s.lines))
        if (!ALLOWED.some((a) => a.file === s.rel && w.line.includes(a.line)))
          unlisted.push(`${s.rel} (${w.why}): ${w.line}`);
    assert.deepEqual(unlisted, []);
  });

  it("no allowance is stale: each matches a line that still exists", () => {
    const stale = ALLOWED.filter((a) => {
      const s = all.find((x) => x.rel === a.file);
      return !s || !s.lines.some((l) => l.includes(a.line));
    }).map((a) => `${a.file}: ${a.line}`);
    assert.deepEqual(stale, []);
  });

  it("every allowance carries a real reason", () => {
    for (const a of ALLOWED) assert.ok(a.reason.length > 30);
  });

  it("the scripts that hold lifecycle state use the library", () => {
    for (const [rel, what] of [
      ["entrypoint.sh", "state_move"],
      ["bin/factory-pod-select", "state_intent_begin"],
      ["bin/factory-pod-select", "state_move"],
      ["bin/factory-pod-front", "state_move"],
      ["bin/factory-pod-connections", "state_move"],
      ["bin/factory-sync", "state_move"],
    ] as const) {
      const text = fs.readFileSync(path.join(IMAGES, rel), "utf8");
      assert.deepEqual([rel, what, text.includes(what)], [rel, what, true]);
    }
  });

  it("the guard itself can fail: a fixture with a hand-written marker write is found", () => {
    const fixture = [
      'if [ ! -f "$STATE/job.pending" ]; then',
      '  echo go > "$STATE/job.pending.tmp" && mv -f "$STATE/job.pending.tmp" "$STATE/job.pending"',
      "fi",
      'touch "$STATE/front-door.applied"',
      'echo ok >&2; echo y > "$STATE/ok.txt"',
    ];
    const found = rawWrites(fixture).map((w) => w.why);
    assert.deepEqual(found, ["replace", "marker"]);
  });
});
