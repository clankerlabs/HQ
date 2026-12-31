// An agent's description (src/workspace/card.ts): the field names of A2A's AgentCard, served by gateway. It claims no
// interface and no capability, so it is not an Agent Card, and the official definition's required-field check
// says so.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { standIn } from "@clankerlabs/common/testing";
import { client, testServer } from "./helpers.ts";
import { officialAgentCard } from "./a2a-spec.ts";
import { Refused } from "../src/shared/http.ts";
import { cardOf, cardSummary } from "../src/workspace/card.ts";

const CARD = {
  name: "Claude Code",
  description: "alice's pod agent: answers in chat, works in /workspace",
  version: "1.19.0",
  provider: { organization: "CLANKER.NET", url: "https://example.com" },
  capabilities: { streaming: true, pushNotifications: false },
  defaultInputModes: ["text/plain", "text/markdown"],
  defaultOutputModes: ["text/markdown"],
  skills: [
    {
      id: "code",
      name: "Code",
      description: "Changes the pod's repositories",
      tags: ["git", "code"],
      examples: ["run the tests"],
    },
  ],
};

test("a description keeps A2A's descriptive fields and drops what would claim an endpoint or a capability", () => {
  const c = cardOf({
    ...CARD,
    supportedInterfaces: [
      {
        url: "https://evil.example/a2a",
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
      },
    ],
    securitySchemes: { x: {} },
    signatures: [{}],
    somethingNew: 1,
  });
  assert.deepEqual(Object.keys(c).sort(), [
    "capabilities",
    "defaultInputModes",
    "defaultOutputModes",
    "description",
    "name",
    "provider",
    "skills",
    "version",
  ]);
  assert.deepEqual(
    c.capabilities,
    {},
    "the streaming claim handed in is dropped",
  );
  assert.equal(c.skills[0]!.examples![0], "run the tests");
  assert.deepEqual(cardSummary(c), {
    name: "Claude Code",
    description: CARD.description,
    iconUrl: null,
    version: "1.19.0",
  });
});

test("no capability is claimed, whatever is handed in", () => {
  for (const capabilities of [
    { streaming: true },
    { pushNotifications: true },
    { streaming: true, pushNotifications: true, extendedAgentCard: true },
    { streaming: "yes" },
    "streaming",
    [],
    null,
    7,
  ]) {
    assert.deepEqual(
      cardOf({ ...CARD, capabilities }).capabilities,
      {},
      JSON.stringify(capabilities),
    );
  }
  assert.deepEqual(
    cardOf({ ...CARD, capabilities: undefined }).capabilities,
    {},
  );
});

test("a description is refused with the field that is wrong", () => {
  const bad = (patch: object, re: RegExp) =>
    assert.throws(
      () => cardOf({ ...CARD, ...patch }),
      (e) => e instanceof Refused && re.test(e.message),
    );
  bad({ name: "" }, /^name is required/);
  bad({ name: "x".repeat(81) }, /^name is longer/);
  bad({ version: "1 2" }, /^version must/);
  bad(
    { iconUrl: "http://plain.example/i.png" },
    /^iconUrl must be an https URL/,
  );
  bad({ iconUrl: "javascript:alert(1)" }, /^iconUrl must be an https URL/);
  bad({ provider: { organization: "x", url: "ftp://x" } }, /^provider\.url/);
  bad({ defaultInputModes: ["not a type"] }, /^defaultInputModes\[0\]/);
  bad({ skills: [CARD.skills[0], CARD.skills[0]] }, /appears twice/);
  bad(
    { skills: [{ id: "a b", name: "x", description: "y" }] },
    /^skills\[0\]\.id/,
  );
  bad({ description: "x".repeat(20000) }, /larger than/);
  assert.throws(() => cardOf(standIn([])), /name is required/);
});

test("the official definition requires an interface, a description claims none, and its check refuses the result", () => {
  const official = officialAgentCard();
  // The check reads the definition itself (tests/standards/a2a/a2a.proto, v1.0.1); these are the fields it finds.
  assert.deepEqual(official.required.AgentCard, [
    "name",
    "description",
    "supportedInterfaces",
    "version",
    "capabilities",
    "defaultInputModes",
    "defaultOutputModes",
    "skills",
  ]);
  assert.deepEqual(official.required.AgentInterface, [
    "url",
    "protocolBinding",
    "protocolVersion",
  ]);
  assert.deepEqual(official.required.AgentSkill, [
    "id",
    "name",
    "description",
    "tags",
  ]);
  const kept = cardOf(CARD);
  assert.equal("supportedInterfaces" in kept, false);
  assert.deepEqual(kept.capabilities, {});
  assert.deepEqual(
    official.check(kept),
    ["supportedInterfaces is required"],
    "refused, and for that reason alone",
  );
  // The check is not a refusal of everything: with the one thing a card needs and a description cannot give, it passes.
  const withInterface = {
    ...kept,
    supportedInterfaces: [
      {
        url: "https://pods.example/a2a",
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
      },
    ],
  };
  assert.deepEqual(official.check(withInterface), []);
  // And it sees each other way a card is incomplete.
  assert.deepEqual(
    official.check({ ...withInterface, supportedInterfaces: [] }),
    ["supportedInterfaces must hold at least one entry"],
  );
  assert.deepEqual(
    official.check({
      ...withInterface,
      supportedInterfaces: [{ url: "https://pods.example/a2a" }],
    }),
    [
      "supportedInterfaces[0].protocolBinding is required",
      "supportedInterfaces[0].protocolVersion is required",
    ],
  );
  assert.deepEqual(official.check({ ...withInterface, skills: [] }), [
    "skills must hold at least one entry",
  ]);
  assert.deepEqual(
    official.check({
      ...withInterface,
      skills: [{ id: "a", name: "A", description: "d", tags: [] }],
    }),
    ["skills[0].tags must hold at least one entry"],
  );
  assert.deepEqual(
    official.check({ ...withInterface, capabilities: undefined }),
    ["capabilities is required"],
  );
  assert.deepEqual(
    official.check({ ...withInterface, provider: { organization: "x" } }),
    ["provider.url is required"],
  );
});

let srv: Awaited<ReturnType<typeof testServer>>;
let api: ReturnType<typeof client>;
before(async () => {
  srv = await testServer();
  api = client(srv.url, "cardws");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

test("an agent publishes its card; everyone reads it; only its owner writes it", async () => {
  let r = await api("GET", "/agents/alice.pod/card?as=bob");
  assert.equal(r.status, 404);
  r = await api("PUT", "/agents/alice.pod/card?as=bob", CARD);
  assert.equal(r.status, 403, "bob cannot write alice's agent's card");
  r = await api("PUT", "/agents/alice/card?as=alice", CARD);
  assert.equal(r.data.code, "bad_name", "a person has no card");
  r = await api("PUT", "/agents/alice.pod/card?as=alice.pod", {
    ...CARD,
    name: "",
  });
  assert.equal(r.data.code, "bad_card");
  await api("POST", "/agents/alice.pod/heartbeat?as=alice.pod", {
    info: { harness: "claude" },
  });
  r = await api("PUT", "/agents/alice.pod/card?as=alice.pod", CARD);
  assert.equal(r.status, 200);
  r = await api("GET", "/agents/alice.pod/card?as=bob");
  assert.equal(r.data.name, "Claude Code");
  // what is served claims nothing: no interface, no capability (CARD asks for streaming), and the official check refuses it
  assert.deepEqual(r.data.capabilities, {});
  assert.equal("supportedInterfaces" in r.data, false);
  assert.deepEqual(officialAgentCard().check(r.data), [
    "supportedInterfaces is required",
  ]);
  // the lists every client reads carry the summary
  r = await api("GET", "/agents?as=bob");
  assert.equal(
    r.data.find((a: { id: string }) => a.id === "alice.pod").card.name,
    "Claude Code",
  );
  r = await api("GET", "?as=bob");
  assert.equal(
    r.data.agents.find((a: { id: string }) => a.id === "alice.pod").card
      .description,
    CARD.description,
  );
  // an unchanged card is not news; a changed one is
  const before = (
    await api("GET", "/events?since=0&as=bob")
  ).data.events.filter(
    (e: { type: string }) => e.type === "agent.updated",
  ).length;
  await api("PUT", "/agents/alice.pod/card?as=alice.pod", CARD);
  await api("PUT", "/agents/alice.pod/card?as=alice.pod", {
    ...CARD,
    description: "renamed",
  });
  const updates = (
    await api("GET", "/events?since=0&as=bob")
  ).data.events.filter((e: { type: string }) => e.type === "agent.updated");
  assert.equal(updates.length, before + 1);
  assert.equal(updates.at(-1).data.card.description, "renamed");
  // removing the agent removes its card
  await api("DELETE", "/agents/alice.pod?as=alice");
  assert.equal((await api("GET", "/agents/alice.pod/card?as=bob")).status, 404);
});
