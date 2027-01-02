// test/trial.test.ts -- trying a change, read off my agent's news and the board: what each moment offers.
import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import { momentOf, posted } from "./messages.ts";
import type { AgentTrial } from "../src/api/answers.ts";
import { nowTrying, trialOf, tryAsk } from "../src/review/trial.ts";

const REVIEW = { id: "rv_1", repo: "shop", revision: 2, head: "new" };
type Now = AgentTrial["now"];
const now = (state: string, over: Partial<NonNullable<Now>> = {}): Now => ({
  review: "rv_1",
  head: "new",
  state,
  step: "",
  ...over,
});

/** What ada sees of the review: what her computer tries, what bob's does, and the line she sent with its answer. */
function seen({
  hers = null,
  his = null,
  online = true,
  asked,
  run = "running",
}: {
  hers?: Now;
  his?: Now;
  online?: boolean;
  asked?: ReturnType<typeof tryAsk>;
  run?: string;
}) {
  const agent = (id: string, tried: Now) => ({
    id,
    online,
    info: {
      trial: { repos: ["shop"], hostname: `dev-${id}.test`, now: tried },
    },
  });
  let s = S.reduce(
    { ...S.initial(null), me: S.meOf("ada") },
    { type: "agents", list: [agent("ada.pod", hers), agent("bob.pod", his)] },
  );
  if (asked)
    s = S.reduce(s, {
      type: "thread",
      message: posted(1, "ada", asked),
      replies: [
        posted(2, "ada.pod", { re: "1", labels: { run, "run.of": "1" } }),
      ],
    });
  return trialOf(
    s,
    REVIEW,
    Object.values(s.agents).filter((g) => g.id === "ada.pod"),
    momentOf(3),
  );
}
const off = (instead: boolean) => ({ at: "off", agent: "ada.pod", instead });

test("a change can be tried where a computer of mine has the project, and it says what it takes the place of", () => {
  assert.deepEqual(seen({}), off(false));
  assert.deepEqual(
    seen({ hers: now("RUNNING", { review: "rv_2" }) }),
    off(true),
  );
  assert.equal(seen({ online: false }), null);
});

test("from my tap to the address", () => {
  const asked = tryAsk(REVIEW);
  assert.equal(asked.text, "/try rv_1");
  const going = (step: string) => ({ at: "going", agent: "ada.pod", step });
  assert.deepEqual(seen({ asked }), going(""));
  assert.deepEqual(
    seen({ asked, hers: now("STARTING", { step: "data" }) }),
    going("data"),
  );
  const runs = {
    at: "runs",
    agent: "ada.pod",
    url: "https://dev-ada.pod.test",
    old: false,
    mine: true,
  };
  assert.deepEqual(seen({ asked, run: "done", hers: now("RUNNING") }), runs);
  assert.deepEqual(seen({ hers: now("RUNNING", { head: "older" }) }), {
    ...runs,
    old: true,
  });
});

test("one that does not start leads to why, until there is a newer version", () => {
  const asked = tryAsk(REVIEW);
  assert.deepEqual(seen({ asked, run: "failed", hers: now("FAILED") }), {
    at: "failed",
    agent: "ada.pod",
    why: { channel: "agents/ada/pod", root: "1" },
  });
  assert.deepEqual(
    seen({ hers: now("FAILED", { head: "older" }) }),
    off(false),
  );
});

test("stopping shows at once, and then it can be tried again", () => {
  const asked = tryAsk(null);
  assert.equal(asked.text, "/try stop");
  assert.deepEqual(seen({ asked, hers: now("RUNNING") }), {
    at: "stopping",
    agent: "ada.pod",
  });
  assert.deepEqual(seen({ asked, run: "done" }), off(false));
});

test("a teammate's trial gives me the address, and nothing to stop", () => {
  assert.deepEqual(seen({ his: now("RUNNING") }), {
    at: "runs",
    agent: "bob.pod",
    url: "https://dev-bob.pod.test",
    old: false,
    mine: false,
  });
  assert.deepEqual(seen({ his: now("STARTING") }), off(false));
});

test("what a computer tries, for the page of its agent", () => {
  const row = (tried: Now) =>
    Object.values(
      S.reduce(S.initial(null), {
        type: "agents",
        list: [
          {
            id: "ada.pod",
            online: true,
            info: { trial: { repos: [], hostname: "dev.test", now: tried } },
          },
        ],
      }).agents,
    );
  assert.equal(nowTrying(row(now("RUNNING")))?.review, "rv_1");
  assert.equal(nowTrying(row(now("FAILED"))), null);
  assert.equal(nowTrying(row(null)), null);
});
