import * as fs from "node:fs";
import * as path from "node:path";
import {
  CLIENT_ID,
  DEFAULT_LIMITS,
  RecordError,
  defaultAlias,
  effectiveLimits,
  parseRecord,
  parseSendRequest,
  validateSubmission,
  webhookCanonical,
  type ClientRecord,
  type FormDefinition,
} from "../src/mail/contract.js";
import {
  open,
  seal,
  sealingKeyFromSeed,
  seedFrom,
  sha256Hex,
  sign,
  signingKeyFromSeed,
  verify,
} from "../src/mail/crypto.js";

const VECTORS = path.join(__dirname, "..", "src", "mail", "vectors.json");

const record = (over: Partial<ClientRecord> = {}): ClientRecord => ({
  v: 1,
  clientId: "acme.production",
  displayName: "Acme",
  tokenSha256: ["a".repeat(64)],
  origins: ["https://acme.example"],
  thanksUrl: "https://acme.example/thanks",
  privacyUrl: "https://acme.example/privacy",
  notify: ["Team@Acme.example"],
  recipients: "notify",
  confirmations: false,
  forms: {
    demo: {
      fields: [
        { name: "name", type: "text", required: true },
        { name: "email", type: "email", required: true },
        { name: "size", type: "select", options: ["1-10", "11-50"] },
        { name: "message", type: "textarea" },
      ],
      workEmail: true,
    },
  },
  ...over,
});

describe("parseRecord", () => {
  it("accepts a well-formed record and normalises addresses", () => {
    const r = parseRecord(record());
    expect(r.notify).toEqual(["team@acme.example"]);
    expect(r.forms.demo!.workEmail).toBe(true);
  });

  it.each([
    ["clientId", { clientId: "Acme" }],
    ["tokenSha256", { tokenSha256: [] }],
    [
      "tokenSha256",
      { tokenSha256: ["a".repeat(64), "b".repeat(64), "c".repeat(64)] },
    ],
    ["origins[0]", { origins: ["http://acme.example"] }],
    ["origins[0]", { origins: ["https://acme.example/path"] }],
    ["notify", { notify: [] }],
    ["recipients", { recipients: "all" as never }],
    ["displayName", { displayName: 'A"b' }],
    ["webhook.url", { webhook: { url: "http://hooks.example/x" } }],
    ["inboundAlias", { inboundAlias: "Bad Alias" }],
  ])("refuses a bad %s", (where, over) => {
    expect(() => parseRecord(record(over as Partial<ClientRecord>))).toThrow(
      new RegExp(`^${where.replace(/[[\]]/g, "\\$&")}`),
    );
  });

  it("refuses a form the service could not validate", () => {
    const bad = (f: unknown) => () =>
      parseRecord(record({ forms: { demo: f as FormDefinition } }));
    expect(bad({ fields: [] })).toThrow(RecordError);
    expect(bad({ fields: [{ name: "_hp", type: "text" }] })).toThrow(
      /name must/,
    );
    expect(bad({ fields: [{ name: "a", type: "select" }] })).toThrow(/options/);
    expect(
      bad({ fields: [{ name: "a", type: "text" }], workEmail: true }),
    ).toThrow(/workEmail/);
  });

  it("clamps a client's limits to the service maxima", () => {
    const max = { ...DEFAULT_LIMITS, sendsPerDay: 50 };
    expect(
      effectiveLimits({ limits: { sendsPerDay: 1000 } }, max).sendsPerDay,
    ).toBe(50);
    expect(
      effectiveLimits({ limits: { sendsPerDay: 10 } }, max).sendsPerDay,
    ).toBe(10);
  });
});

describe("validateSubmission", () => {
  const form = record().forms.demo!;
  it("keeps declared fields only and lower-cases the email", () => {
    const r = validateSubmission(form, {
      name: " Ada ",
      email: "Ada@Corp.example",
      extra: "dropped",
      message: "hi\r\nthere",
    });
    expect(r).toEqual({
      ok: true,
      fields: { name: "Ada", email: "ada@corp.example", message: "hi\nthere" },
      email: "ada@corp.example",
    });
  });
  it.each([
    [{ email: "a@corp.example" }, "name", "required"],
    [{ name: "A", email: "a@gmail.com" }, "email", "work_email"],
    [{ name: "A", email: "not-an-email" }, "email", "invalid"],
    [{ name: "A\nB", email: "a@corp.example" }, "name", "invalid"],
    [{ name: "A", email: "a@corp.example", size: "999" }, "size", "invalid"],
    [{ name: "x".repeat(201), email: "a@corp.example" }, "name", "too_long"],
  ])("refuses %j at %s (%s)", (input, field, reason) => {
    expect(validateSubmission(form, input)).toEqual({
      ok: false,
      field,
      reason,
    });
  });
});

describe("send requests and ids", () => {
  it("refuses a header-injecting subject", () => {
    expect(() =>
      parseSendRequest({
        to: ["a@b.example"],
        subject: "x\nBcc: y",
        text: "t",
      }),
    ).toThrow(/subject/);
  });
  it("names clients `{app}.{stage}` and aliases by stage", () => {
    expect(CLIENT_ID.test("storefront.production")).toBe(true);
    expect(CLIENT_ID.test("storefront")).toBe(false);
    expect(defaultAlias("acme", "production")).toBe("acme");
    expect(defaultAlias("acme", "staging")).toBe("acme");
    expect(defaultAlias("acme", "pr-12")).toBe("acme-pr-12");
  });
});

describe("crypto", () => {
  it("signs with the service key and verifies with the public half only", async () => {
    const k = await signingKeyFromSeed(await seedFrom("service-signing-seed"));
    const msg = webhookCanonical("1700000000", "d1", await sha256Hex("{}"));
    const sig = await sign(k.privateKey, msg);
    expect(await verify(k.publicKey, msg, sig)).toBe(true);
    expect(await verify(k.publicKey, msg + "x", sig)).toBe(false);
    expect(await verify(k.publicKey, msg, "garbage")).toBe(false);
  });

  it("seals to the service and only the service opens it", async () => {
    const svc = await sealingKeyFromSeed(
      await seedFrom("service-sealing-seed"),
    );
    const other = await sealingKeyFromSeed(await seedFrom("someone-else"));
    const sealed = await seal(svc.publicKey, "widget-secret");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(await open(svc.privateKey, svc.publicKey, sealed)).toBe(
      "widget-secret",
    );
    await expect(
      open(other.privateKey, other.publicKey, sealed),
    ).rejects.toThrow();
  });
});

/**
 * THE SHARED VECTORS. Every implementation of the wire (this service, a client
 * backend in another repository) checks itself against `src/mail/vectors.json`.
 * The file is generated here; `UPDATE_VECTORS=1` rewrites it, deliberately.
 */
describe("vectors.json", () => {
  async function build() {
    const seed = await seedFrom("vector-signing-seed");
    const k = await signingKeyFromSeed(seed);
    const body = JSON.stringify({
      v: 1,
      deliveryId: "dlv_vector_1",
      clientId: "acme.production",
      kind: "submission",
      form: "demo",
      fields: { name: "Ada", email: "ada@corp.example" },
      receivedAt: "2026-11-21T00:00:00.000Z",
    });
    const bodySha = await sha256Hex(body);
    const ts = "1763683200";
    const canonical = webhookCanonical(ts, "dlv_vector_1", bodySha);
    return {
      description:
        "Mail wire v1 test vectors (docs/mail.md). Generated by packages/orchestrator/test/mail-contract.test.ts; never hand-edited.",
      token: {
        value: "mk_vector_token",
        sha256: await sha256Hex("mk_vector_token"),
      },
      webhook: {
        publicKey: k.publicKey,
        timestamp: ts,
        deliveryId: "dlv_vector_1",
        body,
        bodySha256: bodySha,
        canonical,
        signature: await sign(k.privateKey, canonical),
      },
    };
  }

  it("matches what this implementation produces", async () => {
    const want = JSON.stringify(await build(), null, 2) + "\n";
    if (process.env.UPDATE_VECTORS) fs.writeFileSync(VECTORS, want);
    expect(fs.readFileSync(VECTORS, "utf8")).toBe(want);
    const v = JSON.parse(want);
    expect(
      await verify(
        v.webhook.publicKey,
        v.webhook.canonical,
        v.webhook.signature,
      ),
    ).toBe(true);
  });
});
