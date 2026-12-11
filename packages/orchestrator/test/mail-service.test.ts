import {
  CAPTCHA_FIELD,
  HONEYPOT_FIELD,
  WEBHOOK_HEADERS,
  webhookCanonical,
  type SendResult,
  type WebhookPayload,
} from "../src/mail/contract.js";
import {
  seal,
  sealingKeyFromSeed,
  seedFrom,
  sha256Hex,
  signingKeyFromSeed,
  verify,
} from "../src/mail/crypto.js";
import { KIT_JS } from "../src/mail/service/kit.js";
import { aliasCandidates } from "../src/mail/service/inbound.js";
import { REGISTRY_TTL_MS } from "../src/mail/service/registry.js";
import {
  SEALING_SEED,
  SIGNING_SEED,
  SUBMISSION,
  TOKEN,
  clientRecord,
  bodyOf,
  harness,
  inboundMessage,
} from "./helpers/mail-fakes.js";

const FORM = "/v1/forms/acme.production/demo";
const ORIGIN = { origin: "https://acme.example" };

async function setup(
  over: Parameters<typeof clientRecord>[0] = {},
  env: Parameters<typeof harness>[0] = {},
) {
  const h = harness(env);
  const record = await clientRecord(over);
  h.register(record);
  return { h, record };
}

describe("routes", () => {
  it("health, kit and anything else", async () => {
    const h = harness();
    const health = await h.request("/v1/health");
    expect(health.status).toBe(200);
    expect(await bodyOf(health)).toEqual({ ok: true, v: 1 });

    const kit = await h.request("/v1/kit.js");
    expect(kit.status).toBe(200);
    expect(kit.headers.get("content-type")).toMatch(/^application\/javascript/);
    expect(kit.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await kit.text()).toBe(KIT_JS);

    for (const [path, method] of [
      ["/", "GET"],
      ["/v1/send/acme.production", "GET"],
      ["/v1/forms/acme.production/demo", "DELETE"],
      ["/v1/forms/a/b/c", "POST"],
    ]) {
      const r = await h.request(path!, { method });
      expect(r.status).toBe(404);
      expect((await bodyOf(r)).error.code).toBe("NOT_FOUND");
    }
  });

  it("the kit enhances data-mail-form, fills error slots, unhides the thanks and reads the form's description", () => {
    expect(KIT_JS).toContain("form[data-mail-form]");
    expect(KIT_JS).toContain("data-mail-error");
    expect(KIT_JS).toContain('"_form"');
    expect(KIT_JS).toContain("[data-mail-thanks]");
    expect(KIT_JS).toContain("captchaSiteKey");
    expect(KIT_JS).toContain("data-captcha-sitekey");
    expect(KIT_JS).toContain("details.field");
    expect(KIT_JS).not.toMatch(/innerHTML|eval\(|new Function/);
    // It parses as a script.
    expect(() => new Function(KIT_JS)).not.toThrow();
  });
});

describe("GET /v1/forms: the public description", () => {
  it("answers fields, the widget's site key and the privacy link, and nothing secret", async () => {
    const sealPub = (await sealingKeyFromSeed(await seedFrom(SEALING_SEED)))
      .publicKey;
    const { h, record } = await setup({
      webhook: { url: "https://hooks.acme.example/mail" },
      captchaSiteKey: "0x-site-key",
      sealed: { captchaSecret: await seal(sealPub, "widget-secret") },
    });
    const r = await h.request(FORM, { headers: ORIGIN });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe(
      "https://acme.example",
    );
    expect(r.headers.get("cache-control")).toBe("public, max-age=60");
    const body = await bodyOf(r);
    expect(body).toEqual({
      v: 1,
      clientId: "acme.production",
      form: "demo",
      fields: record.forms.demo!.fields,
      captchaSiteKey: "0x-site-key",
      privacyUrl: "https://acme.example/privacy",
    });
    const text = JSON.stringify(body);
    for (const secret of [
      record.tokenSha256[0]!,
      "team@acme.example",
      "hooks.acme.example",
      record.sealed!.captchaSecret!,
      "widget-secret",
    ])
      expect(text).not.toContain(secret);
  });

  it("a foreign origin gets no CORS; unknown client or form is a 404", async () => {
    const { h } = await setup();
    const r = await h.request(FORM, {
      headers: { origin: "https://evil.example" },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    const c = await h.request("/v1/forms/nobody.production/demo");
    expect((await bodyOf(c)).error.code).toBe("UNKNOWN_CLIENT");
    const f = await h.request("/v1/forms/acme.production/nope");
    expect(f.status).toBe(404);
    expect((await bodyOf(f)).error.code).toBe("UNKNOWN_FORM");
  });
});

describe("POST /v1/forms", () => {
  it("the happy path: operator mail with Reply-To, a signed webhook, 202 JSON", async () => {
    const { h } = await setup({
      webhook: { url: "https://hooks.acme.example/mail" },
    });
    const r = await h.post(FORM, SUBMISSION, ORIGIN);
    expect(r.status).toBe(202);
    expect(r.headers.get("access-control-allow-origin")).toBe(
      "https://acme.example",
    );
    const { accepted, id } = await bodyOf(r);
    expect(accepted).toBe(true);

    expect(h.outbox).toHaveLength(1);
    const mail = h.outbox[0]!;
    expect(mail.to).toBe("team@acme.example");
    expect(mail.replyTo).toBe("ada@analytical.example");
    expect(mail.from).toEqual({
      name: "Acme",
      address: "no-reply@mail.example",
    });
    expect(mail.subject).toBe("New demo request");
    expect(mail.text).toContain("Name: Ada Lovelace");
    expect(mail.text).toContain("Work email: ada@analytical.example");
    expect(mail.text).toContain(
      "Message:\n  We would like a demo.\n  Thank you.",
    );

    const [hook] = h.fetch.to("https://hooks.acme.example/mail");
    expect(hook).toBeDefined();
    const payload = JSON.parse(hook!.body) as WebhookPayload;
    expect(payload).toMatchObject({
      v: 1,
      deliveryId: id,
      clientId: "acme.production",
      kind: "submission",
      form: "demo",
      fields: { ...SUBMISSION, email: "ada@analytical.example" },
    });
    const pub = (await signingKeyFromSeed(await seedFrom(SIGNING_SEED)))
      .publicKey;
    const ts = hook!.headers[WEBHOOK_HEADERS.timestamp]!;
    expect(Number(ts)).toBe(Math.floor(h.clock.now / 1000));
    expect(hook!.headers[WEBHOOK_HEADERS.delivery]).toBe(id);
    const canonical = webhookCanonical(ts, id, await sha256Hex(hook!.body));
    expect(
      await verify(pub, canonical, hook!.headers[WEBHOOK_HEADERS.signature]!),
    ).toBe(true);
    expect(
      await verify(
        pub,
        canonical + "x",
        hook!.headers[WEBHOOK_HEADERS.signature]!,
      ),
    ).toBe(false);

    // Nothing is left queued and no alarm remains for deliveries.
    const obj = h.ns.object("acme.production");
    expect(
      [...obj.storage.data.keys()].filter((k) => k.startsWith("job:")),
    ).toEqual([]);
  });

  it("logs carry no token, address, field value or body", async () => {
    const { h } = await setup({
      webhook: { url: "https://hooks.acme.example/mail" },
    });
    await h.post(FORM, SUBMISSION, ORIGIN);
    await h.post(FORM, { ...SUBMISSION, email: "x@gmail.com" }, ORIGIN);
    await h.post(
      "/v1/send/acme.production",
      { to: ["team@acme.example"], subject: "s", text: "body text" },
      {
        authorization: `Bearer ${TOKEN}`,
      },
    );
    expect(h.logs.length).toBeGreaterThan(3);
    const all = h.logs.join("\n");
    for (const s of [
      TOKEN,
      "ada@",
      "team@acme",
      "Ada Lovelace",
      "Engines",
      "demo.\n",
      "body text",
      "gmail",
    ])
      expect(all).not.toContain(s);
    for (const l of h.logs) {
      const e = JSON.parse(l);
      expect(Object.keys(e).sort()).toEqual(["clientId", "event", "reason"]);
      expect(e.event).toMatch(/^mail\.(refused|delivered|deferred|dropped)$/);
    }
  });

  it("a confirmation goes to the requester only with confirmations on AND a provider that reaches any address, and echoes nothing typed", async () => {
    const verified = await setup({ confirmations: true });
    await verified.h.post(FORM, SUBMISSION, ORIGIN);
    expect(verified.h.outbox.map((m) => m.to)).toEqual(["team@acme.example"]);

    const any = await setup(
      { confirmations: true },
      { MAIL_RECIPIENTS: "any" },
    );
    await any.h.post(FORM, SUBMISSION, ORIGIN);
    expect(any.h.outbox.map((m) => m.to)).toEqual([
      "team@acme.example",
      "ada@analytical.example",
    ]);
    const c = any.h.outbox[1]!;
    expect(c.replyTo).toBe("team@acme.example");
    expect(c.text).toContain("Acme");
    expect(c.text).toContain("https://acme.example/privacy");
    for (const v of ["Ada", "Engines", "demo", "11-50"])
      expect(c.text).not.toContain(v);

    const off = await setup(
      { confirmations: false },
      { MAIL_RECIPIENTS: "any" },
    );
    await off.h.post(FORM, SUBMISSION, ORIGIN);
    expect(off.h.outbox).toHaveLength(1);
  });

  it("an address typed into a form is mailed a confirmation once a day, from whichever source it is typed", async () => {
    const any = await setup(
      { confirmations: true },
      { MAIL_RECIPIENTS: "any" },
    );
    for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
      const r = await any.h.post(FORM, SUBMISSION, {
        ...ORIGIN,
        "cf-connecting-ip": ip,
      });
      expect(r.status).toBe(202);
    }
    expect(
      any.h.outbox.filter((m) => m.to === "ada@analytical.example"),
    ).toHaveLength(1);
  });

  it("refuses a foreign or missing origin", async () => {
    const { h } = await setup();
    for (const headers of [
      { origin: "https://evil.example" },
      {} as Record<string, string>,
    ]) {
      const r = await h.post(FORM, SUBMISSION, headers);
      expect(r.status).toBe(403);
      expect((await bodyOf(r)).error.code).toBe("ORIGIN_NOT_ALLOWED");
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(h.outbox).toHaveLength(0);
  });

  it("CORS preflight answers allowed origins only", async () => {
    const { h } = await setup();
    const ok = await h.request(FORM, { method: "OPTIONS", headers: ORIGIN });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(
      "https://acme.example",
    );
    expect(ok.headers.get("access-control-allow-methods")).toContain("POST");
    const bad = await h.request(FORM, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(bad.status).toBe(403);
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    const unknown = await h.request("/v1/forms/zzz.production/demo", {
      method: "OPTIONS",
      headers: ORIGIN,
    });
    expect(unknown.status).toBe(404);
  });

  it("unknown client and unknown form", async () => {
    const { h } = await setup();
    const c = await h.post(
      "/v1/forms/nobody.production/demo",
      SUBMISSION,
      ORIGIN,
    );
    expect(c.status).toBe(404);
    expect((await bodyOf(c)).error.code).toBe("UNKNOWN_CLIENT");
    const f = await h.post(
      "/v1/forms/acme.production/other",
      SUBMISSION,
      ORIGIN,
    );
    expect(f.status).toBe(404);
    expect((await bodyOf(f)).error.code).toBe("UNKNOWN_FORM");
  });

  it("a filled honeypot looks accepted and does nothing", async () => {
    const { h } = await setup({
      webhook: { url: "https://hooks.acme.example/mail" },
    });
    const r = await h.post(
      FORM,
      { ...SUBMISSION, [HONEYPOT_FIELD]: "http://spam" },
      ORIGIN,
    );
    expect(r.status).toBe(202);
    expect((await bodyOf(r)).accepted).toBe(true);
    const noJs = await h.post(
      FORM,
      new URLSearchParams({ ...SUBMISSION, [HONEYPOT_FIELD]: "x" }).toString(),
      ORIGIN,
    );
    expect(noJs.status).toBe(303);
    expect(noJs.headers.get("location")).toBe("https://acme.example/thanks");
    expect(h.outbox).toHaveLength(0);
    expect(h.fetch.calls).toHaveLength(0);
    expect(h.ns.objects.size).toBe(0);
  });

  it("an invalid field is a 400 naming the field and the reason", async () => {
    const { h } = await setup();
    const cases: [Record<string, string>, string, string][] = [
      [{ ...SUBMISSION, name: "" }, "name", "required"],
      [{ ...SUBMISSION, email: "ada@gmail.com" }, "email", "work_email"],
      [{ ...SUBMISSION, size: "1000" }, "size", "invalid"],
      [{ ...SUBMISSION, name: "x".repeat(201) }, "name", "too_long"],
    ];
    for (const [body, field, reason] of cases) {
      const r = await h.post(FORM, body, ORIGIN);
      expect(r.status).toBe(400);
      expect(await bodyOf(r)).toEqual({
        error: {
          code: "INVALID_FIELD",
          message: expect.any(String),
          details: { field, reason },
        },
      });
    }
    const junk = await h.post(FORM, "[1,2]", {
      ...ORIGIN,
      "content-type": "application/json",
    });
    expect(junk.status).toBe(400);
    expect((await bodyOf(junk)).error.code).toBe("INVALID_INPUT");
    const xml = await h.post(FORM, "<a/>", {
      ...ORIGIN,
      "content-type": "text/xml",
      accept: "application/json",
    });
    expect((await bodyOf(xml)).error.code).toBe("INVALID_INPUT");
    expect(h.outbox).toHaveLength(0);
  });

  it("unknown fields are dropped, never mailed or sent to the webhook", async () => {
    const { h } = await setup({
      webhook: { url: "https://hooks.acme.example/mail" },
    });
    await h.post(FORM, { ...SUBMISSION, injected: "EXTRA-VALUE" }, ORIGIN);
    expect(h.outbox[0]!.text).not.toContain("EXTRA-VALUE");
    expect(h.fetch.calls[0]!.body).not.toContain("EXTRA-VALUE");
  });

  it("accepts a multipart body too", async () => {
    const { h } = await setup();
    const fd = new FormData();
    for (const [k, v] of Object.entries(SUBMISSION)) fd.append(k, v);
    const r = await h.request(FORM, {
      method: "POST",
      headers: ORIGIN,
      body: fd,
    });
    expect(r.status).toBe(303);
    expect(h.outbox).toHaveLength(1);
  });

  describe("the anti-abuse check", () => {
    async function captchaSetup() {
      const pub = (await sealingKeyFromSeed(await seedFrom(SEALING_SEED)))
        .publicKey;
      const s = await setup({
        captchaSiteKey: "0x-site",
        sealed: { captchaSecret: await seal(pub, "widget-secret") },
      });
      s.h.fetch.on(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        (c) => {
          const p = new URLSearchParams(c.body);
          const ok =
            p.get("secret") === "widget-secret" &&
            p.get("response") === "good-token";
          return Response.json({ success: ok });
        },
      );
      return s;
    }

    it("passes with a good token: the opened secret and the client's address reach the verifier", async () => {
      const { h } = await captchaSetup();
      const r = await h.post(
        FORM,
        { ...SUBMISSION, [CAPTCHA_FIELD]: "good-token" },
        {
          ...ORIGIN,
          "cf-connecting-ip": "203.0.113.9",
        },
      );
      expect(r.status).toBe(202);
      const [call] = h.fetch.to("https://challenges.cloudflare.com/");
      expect(new URLSearchParams(call!.body).get("remoteip")).toBe(
        "203.0.113.9",
      );
      expect(h.outbox).toHaveLength(1);
    });

    it("fails with a bad or missing token, or a verifier that cannot be reached", async () => {
      const { h } = await captchaSetup();
      for (const extra of [{ [CAPTCHA_FIELD]: "bad" }, {}]) {
        const r = await h.post(FORM, { ...SUBMISSION, ...extra }, ORIGIN);
        expect(r.status).toBe(403);
        expect((await bodyOf(r)).error.code).toBe("CAPTCHA_FAILED");
      }
      h.fetch.on("https://challenges.cloudflare.com/", () => {
        throw new Error("down");
      });
      const r = await h.post(
        FORM,
        { ...SUBMISSION, [CAPTCHA_FIELD]: "good-token" },
        ORIGIN,
      );
      expect((await bodyOf(r)).error.code).toBe("CAPTCHA_FAILED");
      expect(h.outbox).toHaveLength(0);
    });

    it("a no-JS post to a protected client is refused through the 303 error path", async () => {
      const { h } = await captchaSetup();
      const r = await h.post(FORM, new URLSearchParams(SUBMISSION).toString(), {
        ...ORIGIN,
        referer: "https://acme.example/demo",
      });
      expect(r.status).toBe(303);
      expect(r.headers.get("location")).toBe(
        "https://acme.example/demo?mail_error=CAPTCHA_FAILED",
      );
    });

    it("a secret sealed to another key fails closed", async () => {
      const other = (await sealingKeyFromSeed(await seedFrom("other")))
        .publicKey;
      const { h } = await setup({
        sealed: { captchaSecret: await seal(other, "x") },
      });
      const r = await h.post(
        FORM,
        { ...SUBMISSION, [CAPTCHA_FIELD]: "t" },
        ORIGIN,
      );
      expect((await bodyOf(r)).error.code).toBe("CAPTCHA_FAILED");
      expect(h.logs.join()).toContain("captcha_unsealable");
    });
  });

  it("rate limits per hashed address per hour, then the next hour is open again", async () => {
    const { h } = await setup({ limits: { submissionsPerIpHour: 2 } });
    const ip = { ...ORIGIN, "cf-connecting-ip": "198.51.100.7" };
    const send = (n: number, headers = ip) =>
      h.post(
        FORM,
        { ...SUBMISSION, email: `p${n}@analytical.example` },
        headers,
      );
    expect((await send(1)).status).toBe(202);
    expect((await send(2)).status).toBe(202);
    const r = await send(3);
    expect(r.status).toBe(429);
    expect((await bodyOf(r)).error.code).toBe("RATE_LIMITED");
    expect(Number(r.headers.get("retry-after"))).toBe(3600);
    // Another address is not limited by this one.
    expect(
      (await send(4, { ...ORIGIN, "cf-connecting-ip": "198.51.100.8" })).status,
    ).toBe(202);
    // The raw address is never stored.
    const storage = h.ns.object("acme.production").storage;
    expect(JSON.stringify([...storage.data])).not.toContain("198.51.100");
    h.clock.now += 3600_000;
    expect((await send(5)).status).toBe(202);
  });

  it("caps submissions per UTC day", async () => {
    const { h } = await setup({
      limits: { submissionsPerDay: 2, submissionsPerIpHour: 100 },
    });
    for (const n of [1, 2])
      expect(
        (
          await h.post(
            FORM,
            { ...SUBMISSION, email: `q${n}@a.example` },
            ORIGIN,
          )
        ).status,
      ).toBe(202);
    const r = await h.post(
      FORM,
      { ...SUBMISSION, email: "q3@a.example" },
      ORIGIN,
    );
    expect(r.status).toBe(429);
    expect((await bodyOf(r)).error.code).toBe("QUOTA_EXCEEDED");
    expect(Number(r.headers.get("retry-after"))).toBe(14 * 3600);
    h.clock.now += 14 * 3600_000;
    expect(
      (await h.post(FORM, { ...SUBMISSION, email: "q3@a.example" }, ORIGIN))
        .status,
    ).toBe(202);
  });

  it("a client cannot raise its limits past the service's maxima", async () => {
    const { h } = await setup(
      { limits: { submissionsPerIpHour: 50 } },
      {
        MAIL_MAXIMA: JSON.stringify({
          submissionsPerIpHour: 1,
          submissionsPerDay: 10,
          sendsPerDay: 10,
        }),
      },
    );
    expect((await h.post(FORM, SUBMISSION, ORIGIN)).status).toBe(202);
    expect(
      (await h.post(FORM, { ...SUBMISSION, email: "b@c.example" }, ORIGIN))
        .status,
    ).toBe(429);
  });

  it("dedupes the same email on the same form within a day: accepted, same id, no second mail or webhook", async () => {
    const { h } = await setup({
      webhook: { url: "https://hooks.acme.example/mail" },
    });
    const a = await bodyOf(await h.post(FORM, SUBMISSION, ORIGIN));
    const b = await h.post(
      FORM,
      { ...SUBMISSION, email: "ADA@analytical.example", message: "again" },
      ORIGIN,
    );
    expect(b.status).toBe(202);
    expect((await bodyOf(b)).id).toBe(a.id);
    expect(h.outbox).toHaveLength(1);
    expect(h.fetch.to("https://hooks.")).toHaveLength(1);
    h.clock.now += 86_400_000 + 1;
    await h.post(FORM, SUBMISSION, ORIGIN);
    expect(h.outbox).toHaveLength(2);
  });

  describe("no-JS posts", () => {
    const form = new URLSearchParams(SUBMISSION).toString();
    it("success is a 303 to the thanks page", async () => {
      const { h } = await setup();
      const r = await h.post(FORM, form, ORIGIN);
      expect(r.status).toBe(303);
      expect(r.headers.get("location")).toBe("https://acme.example/thanks");
      expect(h.outbox).toHaveLength(1);
    });

    it("an error goes back to the referring page when it is the client's, with the code and the field", async () => {
      const { h } = await setup();
      const bad = new URLSearchParams({
        ...SUBMISSION,
        email: "nope",
      }).toString();
      const r = await h.post(FORM, bad, {
        ...ORIGIN,
        referer: "https://acme.example/demo?mail_error=OLD&x=1#top",
      });
      expect(r.status).toBe(303);
      const loc = new URL(r.headers.get("location")!);
      expect(loc.origin + loc.pathname).toBe("https://acme.example/demo");
      expect(loc.searchParams.get("x")).toBe("1");
      expect(loc.searchParams.get("mail_error")).toBe("INVALID_FIELD");
      expect(loc.searchParams.get("field")).toBe("email");
      expect(loc.searchParams.get("reason")).toBe("invalid");
      expect(loc.hash).toBe("");
    });

    it("a referer on another origin falls back to the thanks page", async () => {
      const { h } = await setup();
      const r = await h.post(
        FORM,
        new URLSearchParams({ ...SUBMISSION, name: "" }).toString(),
        {
          ...ORIGIN,
          referer: "https://evil.example/x",
        },
      );
      expect(r.headers.get("location")).toBe(
        "https://acme.example/thanks?mail_error=INVALID_FIELD&field=name&reason=required",
      );
    });

    it("an Accept: application/json post gets JSON even when form-encoded", async () => {
      const { h } = await setup();
      const r = await h.post(FORM, form, {
        ...ORIGIN,
        accept: "application/json",
      });
      expect(r.status).toBe(202);
    });
  });

  it("a record is read from KV once per 30 seconds per isolate, an absent one too", async () => {
    const { h } = await setup();
    await h.post(FORM, SUBMISSION, ORIGIN);
    await h.post(FORM, { ...SUBMISSION, email: "z@y.example" }, ORIGIN);
    expect(h.kv.reads).toBe(1);
    await h.post("/v1/forms/ghost.production/demo", SUBMISSION, ORIGIN);
    await h.post("/v1/forms/ghost.production/demo", SUBMISSION, ORIGIN);
    expect(h.kv.reads).toBe(2);
    h.clock.now += REGISTRY_TTL_MS;
    await h.post(FORM, { ...SUBMISSION, email: "w@y.example" }, ORIGIN);
    expect(h.kv.reads).toBe(3);
  });

  it("a registry entry that does not parse, or names another client, is unknown", async () => {
    const h = harness();
    h.kv.data.set("client:bad.production", "{not json");
    const other = await clientRecord({ clientId: "other.production" });
    h.kv.data.set("client:acme.production", JSON.stringify(other));
    for (const path of ["/v1/forms/bad.production/demo", FORM]) {
      const r = await h.post(path, SUBMISSION, ORIGIN);
      expect((await bodyOf(r)).error.code).toBe("UNKNOWN_CLIENT");
    }
  });
});

describe("POST /v1/send", () => {
  const SEND = "/v1/send/acme.production";
  const auth = { authorization: `Bearer ${TOKEN}` };
  const body = (to: string[]) => ({
    to,
    subject: "You have access",
    text: "Welcome.",
  });

  it("delivers to the notify list with a valid token", async () => {
    const { h } = await setup();
    const r = await h.post(
      SEND,
      { ...body(["team@acme.example"]), replyTo: "lab@acme.example" },
      auth,
    );
    expect(r.status).toBe(200);
    const result = (await bodyOf(r)) as SendResult;
    expect(result.results).toEqual([
      { to: "team@acme.example", status: "delivered" },
    ]);
    expect(h.outbox[0]).toMatchObject({
      to: "team@acme.example",
      replyTo: "lab@acme.example",
      subject: "You have access",
      text: "Welcome.",
    });
  });

  it("refuses a missing, wrong, unprefixed or other client's token", async () => {
    const { h } = await setup();
    const other = await clientRecord(
      { clientId: "other.production" },
      "mk_other-token",
    );
    h.register(other);
    for (const authorization of [
      undefined,
      "Bearer mk_wrong",
      `Basic ${TOKEN}`,
      "Bearer not-a-token",
      "Bearer mk_other-token",
    ]) {
      const r = await h.post(
        SEND,
        body(["team@acme.example"]),
        authorization ? { authorization } : {},
      );
      expect(r.status).toBe(401);
      expect((await bodyOf(r)).error.code).toBe("UNAUTHORIZED");
    }
    expect(h.outbox).toHaveLength(0);
  });

  it("accepts either token during a rotation", async () => {
    const h = harness();
    const rec = await clientRecord();
    rec.tokenSha256.push(await sha256Hex("mk_next"));
    h.register(rec);
    for (const t of [TOKEN, "mk_next"]) {
      const r = await h.post(SEND, body(["team@acme.example"]), {
        authorization: `Bearer ${t}`,
      });
      expect(r.status).toBe(200);
    }
  });

  it("an invalid body is INVALID_INPUT naming the field", async () => {
    const { h } = await setup();
    const r = await h.post(SEND, { to: [], subject: "s", text: "t" }, auth);
    expect(r.status).toBe(400);
    expect(await bodyOf(r)).toMatchObject({
      error: { code: "INVALID_INPUT", details: { field: "to" } },
    });
    const j = await h.post(SEND, "{", {
      ...auth,
      "content-type": "application/json",
    });
    expect((await bodyOf(j)).error.code).toBe("INVALID_INPUT");
    const s = await h.post(
      SEND,
      { to: ["team@acme.example"], subject: "a\r\nBcc: x@y.z", text: "t" },
      auth,
    );
    expect((await bodyOf(s)).error.details.field).toBe("subject");
  });

  it("a recipient outside the rules is skipped, not a failure", async () => {
    const { h } = await setup();
    const r = await h.post(
      SEND,
      body(["team@acme.example", "stranger@else.example"]),
      auth,
    );
    expect(r.status).toBe(200);
    expect((await bodyOf(r)).results).toEqual([
      { to: "team@acme.example", status: "delivered" },
      {
        to: "stranger@else.example",
        status: "skipped",
        code: "RECIPIENT_NOT_ALLOWED",
      },
    ]);
    expect(h.outbox.map((m) => m.to)).toEqual(["team@acme.example"]);
  });

  it("open recipients need the record's `any`, the service's consent AND a provider that reaches anyone", async () => {
    const statusOf = async (over: object, env: object) => {
      const { h } = await setup(over, env);
      const r = await h.post(SEND, body(["stranger@else.example"]), auth);
      return (await bodyOf(r)).results[0].status;
    };
    const any = { recipients: "any" as const };
    expect(
      await statusOf(any, {
        MAIL_ALLOW_OPEN_RECIPIENTS: "true",
        MAIL_RECIPIENTS: "any",
      }),
    ).toBe("delivered");
    expect(
      await statusOf(any, {
        MAIL_ALLOW_OPEN_RECIPIENTS: "true",
        MAIL_RECIPIENTS: "verified",
      }),
    ).toBe("skipped");
    expect(
      await statusOf(any, {
        MAIL_ALLOW_OPEN_RECIPIENTS: "false",
        MAIL_RECIPIENTS: "any",
      }),
    ).toBe("skipped");
    expect(
      await statusOf(
        {},
        { MAIL_ALLOW_OPEN_RECIPIENTS: "true", MAIL_RECIPIENTS: "any" },
      ),
    ).toBe("skipped");
  });

  it("caps calls per day", async () => {
    const { h } = await setup({ limits: { sendsPerDay: 2 } });
    for (let i = 0; i < 2; i++)
      expect(
        (await h.post(SEND, body(["team@acme.example"]), auth)).status,
      ).toBe(200);
    const r = await h.post(SEND, body(["team@acme.example"]), auth);
    expect(r.status).toBe(429);
    expect((await bodyOf(r)).error.code).toBe("QUOTA_EXCEEDED");
    expect(h.outbox).toHaveLength(2);
  });

  it("an Idempotency-Key answers the first result again for a day and sends once", async () => {
    const { h } = await setup();
    const headers = { ...auth, "idempotency-key": "grant-42" };
    const a = await bodyOf(
      await h.post(SEND, body(["team@acme.example"]), headers),
    );
    const b = await bodyOf(
      await h.post(SEND, body(["team@acme.example"]), headers),
    );
    expect(b).toEqual(a);
    expect(h.outbox).toHaveLength(1);
    await h.post(SEND, body(["team@acme.example"]), {
      ...auth,
      "idempotency-key": "grant-43",
    });
    expect(h.outbox).toHaveLength(2);
    h.clock.now += 86_400_000 + 1;
    await h.post(SEND, body(["team@acme.example"]), headers);
    expect(h.outbox).toHaveLength(3);
    const bad = await h.post(SEND, body(["team@acme.example"]), {
      ...auth,
      "idempotency-key": "a b",
    });
    expect(bad.status).toBe(400);
  });

  it("a provider failure answers queued, a permanent one skipped", async () => {
    const { h } = await setup(
      {},
      {
        MAIL_PROVIDER: "http",
        MAIL_HTTP_PRESET: "resend",
        MAIL_HTTP_TOKEN: "re_x",
      },
    );
    h.fetch.on(
      "https://api.resend.com/",
      () => new Response("busy", { status: 503 }),
    );
    const q = await bodyOf(
      await h.post(SEND, body(["team@acme.example"]), auth),
    );
    expect(q.results[0]).toEqual({ to: "team@acme.example", status: "queued" });
    h.fetch.on(
      "https://api.resend.com/",
      () => new Response("no", { status: 422 }),
    );
    const s = await bodyOf(
      await h.post(SEND, body(["team@acme.example"]), auth),
    );
    expect(s.results[0]).toEqual({
      to: "team@acme.example",
      status: "skipped",
      code: "PROVIDER_FAILED",
    });
  });
});

describe("inbound mail", () => {
  const RAW = [
    "From: =?utf-8?B?SsO8cmdlbg==?= <j@outside.example>",
    "Subject: =?utf-8?Q?Gr=C3=BC=C3=9Fe?= from",
    " outside",
    'Content-Type: multipart/mixed; boundary="outer"',
    "",
    "--outer",
    'Content-Type: multipart/alternative; boundary="inner"',
    "",
    "--inner",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Hallo, sch=C3=B6ne Gr=",
    "=C3=BC=C3=9Fe.",
    "--inner",
    "Content-Type: text/html",
    "",
    "<p>ignored</p>",
    "--inner--",
    "--outer--",
    "",
  ].join("\r\n");

  async function inboundSetup() {
    const s = await setup({
      webhook: { url: "https://hooks.acme.example/mail" },
    });
    return s;
  }

  it("routes the shared domain's subaddress, forwards to notify and sends a signed inbound webhook", async () => {
    const { h } = await inboundSetup();
    const m = inboundMessage("requests+acme@in.mail.example", RAW);
    await h.service.email(m.message, h.env);
    expect(m.rejected()).toBeNull();
    expect(m.forwarded).toEqual(["team@acme.example"]);
    const [hook] = h.fetch.to("https://hooks.acme.example/mail");
    const p = JSON.parse(hook!.body) as WebhookPayload;
    expect(p).toMatchObject({
      kind: "inbound",
      clientId: "acme.production",
      from: "Jürgen <j@outside.example>",
      subject: "Grüße from outside",
      text: "Hallo, schöne Grüße.",
    });
    expect(hook!.headers[WEBHOOK_HEADERS.delivery]).toBe(p.deliveryId);
  });

  it("a branded address routes by its local part with any +tag stripped", async () => {
    const { h } = await inboundSetup();
    for (const to of [
      "acme@brand.example",
      "acme+news@brand.example",
      "acme+nobody@in.mail.example",
    ]) {
      const m = inboundMessage(to, RAW);
      await h.service.email(m.message, h.env);
      expect(m.rejected()).toBeNull();
      expect(m.forwarded).toEqual(["team@acme.example"]);
    }
    expect(
      aliasCandidates("requests+acme@in.mail.example", "in.mail.example"),
    ).toEqual(["acme", "requests"]);
    expect(aliasCandidates("acme+x@brand.example", "in.mail.example")).toEqual([
      "acme",
    ]);
  });

  it("rejects an unknown alias, and an alias whose record disagrees", async () => {
    const { h } = await inboundSetup();
    const m = inboundMessage("requests+ghost@in.mail.example", RAW);
    await h.service.email(m.message, h.env);
    expect(m.rejected()).toBe("Unknown address");
    expect(m.forwarded).toEqual([]);
    h.kv.data.set("alias:stale", "acme.production");
    const s = inboundMessage("stale@in.mail.example", RAW);
    await h.service.email(s.message, h.env);
    expect(s.rejected()).toBe("Unknown address");
  });

  it("base64 bodies, html-only mail and a 4000-character cap", async () => {
    const { h } = await inboundSetup();
    const long = "x".repeat(6000);
    const raw = [
      "Subject: plain",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      btoa(long).replace(/.{76}/g, "$&\r\n"),
    ].join("\r\n");
    await h.service.email(
      inboundMessage("acme@in.mail.example", raw).message,
      h.env,
    );
    const html = [
      "Subject: h",
      "Content-Type: text/html",
      "",
      "<p>Hi <b>there</b></p><script>x()</script>",
    ].join("\r\n");
    await h.service.email(
      inboundMessage("acme@in.mail.example", html).message,
      h.env,
    );
    const [a, b] = h.fetch.to("https://hooks.").map((c) => JSON.parse(c.body));
    expect(a.text).toBe("x".repeat(4000));
    expect(b.text).toBe("Hi there");
  });

  it("without a webhook it only forwards", async () => {
    const { h } = await setup();
    const m = inboundMessage("acme@in.mail.example", RAW);
    await h.service.email(m.message, h.env);
    expect(m.forwarded).toEqual(["team@acme.example"]);
    expect(h.fetch.calls).toHaveLength(0);
  });
});

describe("CORS stays per record", () => {
  it("never reflects an origin another client allows", async () => {
    const h = harness();
    h.register(await clientRecord());
    h.register(
      await clientRecord({ clientId: "beta.production", inboundAlias: "beta" }),
    );
    const r = await h.post(FORM, SUBMISSION, {
      origin: "https://beta.example",
    });
    expect(r.status).toBe(403);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });
});

it("TTL is 30 seconds", () => expect(REGISTRY_TTL_MS).toBe(30_000));
