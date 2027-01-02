import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentModels, Message } from "../src/api/answers.ts";
import {
  choiceIn,
  choiceLabels,
  effortName,
  modelName,
  modelNote,
  modelOf,
  rememberedChoice,
  withChoice,
} from "../src/chat/models.ts";

const levels = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
const models: AgentModels = {
  current: "default",
  offered: [
    {
      id: "default",
      name: "Default (recommended)",
      note: "Opus 9",
      efforts: levels("low", "high"),
      effort: "low",
    },
    {
      id: "mini",
      name: "Mini 9",
      note: "Mini 9 · Quick answers · $1/$2 per Mtok",
      efforts: [],
      effort: null,
    },
  ],
};

test("a choice is kept for each agent, and only what the agent still offers is used", () => {
  const saved = withChoice(
    withChoice("", "ada.pod", { model: "default", effort: "high" }),
    "ada.pod-codex",
    { model: "gone", effort: null },
  );
  assert.deepEqual(rememberedChoice(saved, { id: "ada.pod", models }), {
    model: "default",
    effort: "high",
  });
  for (const agent of [
    { id: "ada.pod-codex", models },
    { id: "ada.pod", models: null },
    { id: "bob.pod", models },
  ])
    assert.equal(rememberedChoice(saved, agent), null);
  for (const broken of [undefined, "", "{", "null", "1"])
    assert.equal(rememberedChoice(broken, { id: "ada.pod", models }), null);
  const other = withChoice(saved, "ada.pod", { model: "mini", effort: "high" });
  assert.deepEqual(
    rememberedChoice(other, { id: "ada.pod", models }),
    { model: "mini", effort: null },
    "a level the model does not have is left out",
  );
});

test("a choice goes as labels, and a conversation is on the last one of mine", () => {
  assert.deepEqual(choiceLabels(null), {});
  assert.deepEqual(choiceLabels({ model: "mini", effort: null }), {
    model: "mini",
  });
  const said = (by: string, labels = {}) =>
    ({ labels, by: { actor: by } }) as unknown as Message;
  const mine = (m: Message) => m.by?.actor === "ada";
  const thread = [
    said("ada", { model: "default", effort: "high" }),
    said("ada"),
    said("bob", { model: "mini" }),
  ];
  assert.deepEqual(choiceIn(thread, mine), {
    model: "default",
    effort: "high",
  });
  assert.equal(choiceIn(thread.slice(1), mine), null);
});

test("what is shown: the agent's own model until one is chosen, in words that fit a plan", () => {
  assert.equal(modelOf(models, null)?.id, "default");
  assert.equal(modelOf(null, null), null);
  const [first, mini] = models.offered;
  assert.ok(first && mini);
  assert.equal(modelName(first), "Default");
  assert.equal(modelNote(mini), "Quick answers");
  assert.equal(effortName({ id: "xhigh", name: "Xhigh" }), "Extra high");
});
