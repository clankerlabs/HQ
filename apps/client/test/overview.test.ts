import test from "node:test";
import assert from "node:assert/strict";

import {
  agentName,
  attentionLine,
  tzOffset,
  type AttentionLine,
} from "../src/team/overview.ts";

/** The line that must be there (an attention item of a kind this app knows). */
function said(line: AttentionLine | null): AttentionLine {
  assert.ok(line, "a line");
  return line;
}

test("whose agent: 'Your' for the reader, the owner's name for anyone else", () => {
  const name = () => "Claude Code";
  assert.equal(agentName("bob.pod", { name, me: "bob" }), "Your Claude Code");
  assert.equal(agentName("ada.pod", { name, me: "bob" }), "ada's Claude Code");
});

test("attention lines are plain sentences with a reason and a place to go", () => {
  const opts = { name: () => "Codex", me: "bob" };
  const failed = said(
    attentionLine(
      {
        kind: "failed",
        agent: "bob.pod",
        where: "#api",
        error: "the agent stopped: refusal",
        conversation: "c1",
        at: 5,
      },
      opts,
    ),
  );
  assert.equal(failed.title, "Your Codex couldn't finish in #api");
  assert.equal(failed.detail, "Reason: the agent stopped: refusal");
  assert.equal(
    Reflect.get(failed, "conversation"),
    undefined,
    "a line links nowhere: what was said stays on the board",
  );
  const behind = said(
    attentionLine(
      {
        kind: "behind",
        agent: "ada.pod",
        repo: "api",
        behind: 4,
        ahead: 0,
        at: 4,
      },
      opts,
    ),
  );
  assert.equal(behind.title, "api is out of date for ada's Codex");
  assert.equal(behind.detail, "It is 4 changes behind.");
  assert.equal(
    behind.next,
    "ada can ask it to bring the project up to date.",
    "someone else's agent: the owner's step",
  );
  assert.equal(
    said(
      attentionLine(
        { kind: "behind", agent: "bob.pod", repo: "api", behind: 1, at: 4 },
        opts,
      ),
    ).next,
    "Ask it to bring the project up to date.",
  );
  const diverged = said(
    attentionLine(
      {
        kind: "diverged",
        agent: "ada.pod",
        repo: "web",
        behind: 3,
        ahead: 2,
        at: 3,
      },
      opts,
    ),
  );
  assert.equal(diverged.title, "web is out of step with the team's copy");
  assert.match(diverged.detail ?? "", /Ask an agent to bring them together/);
  // a kind a newer gateway invents is skipped, never mis-worded
  assert.equal(
    attentionLine({ kind: "on-fire", agent: "ada.pod", at: 1 }, opts),
    null,
  );
});

test("the reader's offset is minutes east of UTC", () => {
  assert.equal(typeof tzOffset(), "number");
});
