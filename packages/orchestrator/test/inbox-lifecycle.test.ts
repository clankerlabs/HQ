import { INBOX_BATCH_MARK, inboxOpen, readSealed } from "../src/host/inbox.js";
import { inboxKey } from "../src/host/inbox-lifecycle.js";
import { seal } from "../src/mail/crypto.js";
import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import { fakeDeps } from "./helpers/fake-engine.js";
import { fakeSecretStore } from "./helpers/fake-infra.js";
import { exampleHostSpec, TEST_SECRETS } from "./helpers/specs.js";

const no = { refused: "no-transition" } as const;
const none = {
  observe_none: no,
  observe_key: no,
  make_key: no,
  unseal: no,
  refuse: no,
  burn: no,
} as const;
const store = { to: "open", effects: ["store-key"] } as const;

describe("the inbox key lifecycle", () => {
  it("decides every pair", () => {
    const decided = expectTable(inboxKey, {
      unobserved: {
        ...none,
        observe_none: { to: "closed" },
        observe_key: { to: "open" },
        make_key: store,
      },
      // No key was ever made: only a new link opens the inbox.
      closed: { ...none, make_key: store },
      open: {
        ...none,
        // A new link replaces the earlier key.
        make_key: store,
        unseal: { to: "unsealed" },
        // Text sealed to another key, damaged or used is refused and the key stays.
        refuse: { to: "open", effects: ["keep-key"] },
      },
      unsealed: {
        ...none,
        // A value that is not accepted stores nothing and keeps the key.
        refuse: { to: "unsealed", effects: ["keep-key"] },
        burn: { to: "burned", effects: ["replace-key"] },
      },
      // A burned key opens nothing, and burns no second time.
      burned: { ...none, make_key: store },
    });
    expect(decided).toBe(5 * 6);
  });

  it("a key is spent only by a text that was opened with it", () => {
    const into = inboxKey.stateNames.filter((s) =>
      Object.values(inboxKey.spec.states[s].on ?? {}).some((t) =>
        (Array.isArray(t) ? t : [t]).some((x) => x.to === "burned"),
      ),
    );
    expect(into).toEqual(["unsealed"]);
  });
});

function host() {
  const secrets: Record<string, string> = { ...TEST_SECRETS };
  const fake = fakeSecretStore(secrets);
  const deps = { ...fakeDeps(), infra: fake.io, log: () => {} };
  return { secrets, deps, spec: exampleHostSpec() };
}

const sealedBatch = (key: string, values: Record<string, string>) =>
  seal(key, `${INBOX_BATCH_MARK}${JSON.stringify(values)}`);

describe("the inbox key through readSealed", () => {
  it("burns once: the text then opens nothing, and a second burn is refused", async () => {
    const h = host();
    const { publicKey } = await inboxOpen(h.spec, h.deps, ["npmToken"]);
    const text = await sealedBatch(publicKey, { npmToken: "tok" });
    const read = await readSealed(h.spec, "accept", text, h.deps, {
      kind: "names",
    });
    const seedBefore = h.secrets["secretInboxSeed"];
    await read.burn();
    expect(h.secrets["secretInboxSeed"]).not.toBe(seedBefore);
    await expect(read.burn()).rejects.toThrow(/inbox_key: burn is not legal/);
    await expect(
      readSealed(h.spec, "accept", text, h.deps, { kind: "names" }),
    ).rejects.toThrow(/not sealed to this host's open inbox/);
  });

  it("a text read and not burned leaves the key, so the same text opens again", async () => {
    const h = host();
    const { publicKey } = await inboxOpen(h.spec, h.deps, ["npmToken"]);
    const text = await sealedBatch(publicKey, { npmToken: "tok" });
    const seed = h.secrets["secretInboxSeed"];
    await readSealed(h.spec, "accept", text, h.deps, { kind: "names" });
    expect(h.secrets["secretInboxSeed"]).toBe(seed);
    await expect(
      readSealed(h.spec, "accept", text, h.deps, { kind: "names" }),
    ).resolves.toBeDefined();
  });
});
