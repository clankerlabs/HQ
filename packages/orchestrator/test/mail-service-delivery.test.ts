import {
  BACKOFF_MS,
  MAX_JOB_AGE_MS,
  backoffFor,
} from "../src/mail/service/object.js";
import {
  buildMime,
  encodedWords,
  mailbox,
  quotedPrintable,
  unstructured,
} from "../src/mail/service/mime.js";
import {
  decodeQuotedPrintable,
  decodeWords,
} from "../src/mail/service/inbound-mime.js";
import { providerFor } from "../src/mail/service/providers/index.js";
import { HTTP_PRESETS } from "../src/mail/service/providers/http.js";
import { signV4 } from "../src/mail/service/sigv4.js";
import type { MailEnv, OutboundMessage } from "../src/mail/service/types.js";
import {
  FakeFetch,
  SUBMISSION,
  T0,
  TOKEN,
  clientRecord,
  harness,
} from "./helpers/mail-fakes.js";

const FORM = "/v1/forms/acme.production/demo";
const ORIGIN = { origin: "https://acme.example" };
const MIN = 60_000;

describe("delivery queue", () => {
  it("backs off 1m, 5m, 30m, 2h, 12h, then daily", () => {
    expect(BACKOFF_MS).toEqual([
      MIN,
      5 * MIN,
      30 * MIN,
      120 * MIN,
      720 * MIN,
      1440 * MIN,
    ]);
    expect(backoffFor(1)).toBe(MIN);
    expect(backoffFor(9)).toBe(1440 * MIN);
  });

  it("a failing webhook is retried on the alarm with backoff, then delivered; the signature is fresh each time", async () => {
    const h = harness();
    h.register(
      await clientRecord({
        webhook: { url: "https://hooks.acme.example/mail" },
      }),
    );
    let up = false;
    h.fetch.on(
      "https://hooks.acme.example/",
      () => new Response(null, { status: up ? 204 : 500 }),
    );
    const r = await h.post(FORM, SUBMISSION, ORIGIN);
    expect(r.status).toBe(202);
    const obj = h.ns.object("acme.production");
    const jobs = () =>
      [...obj.storage.data.entries()].filter(([k]) => k.startsWith("job:"));
    expect(jobs()).toHaveLength(1);
    expect(obj.storage.alarm).toBe(T0 + MIN);
    // The operator mail went out at once; only the webhook waits.
    expect(h.outbox).toHaveLength(1);

    h.clock.now = T0 + MIN - 1;
    expect(await h.ns.runAlarms(h.clock.now)).toBe(0);
    h.clock.now = T0 + MIN;
    await h.ns.runAlarms(h.clock.now);
    expect(obj.storage.alarm).toBe(T0 + MIN + 5 * MIN);
    expect(h.fetch.to("https://hooks.")).toHaveLength(2);

    up = true;
    h.clock.now = T0 + 6 * MIN;
    await h.ns.runAlarms(h.clock.now);
    expect(jobs()).toHaveLength(0);
    const calls = h.fetch.to("https://hooks.");
    expect(calls).toHaveLength(3);
    expect(calls[2]!.headers["x-mail-timestamp"]).toBe(
      String((T0 + 6 * MIN) / 1000),
    );
    expect(calls[0]!.headers["x-mail-delivery"]).toBe(
      calls[2]!.headers["x-mail-delivery"],
    );
    expect(calls[0]!.body).toBe(calls[2]!.body);
    expect(h.logs.map((l) => JSON.parse(l).event)).toContain("mail.deferred");
    // Dedupe records still expire through the alarm.
    expect(obj.storage.alarm).toBe(T0 + 86_400_000);
  });

  it("drops a job after seven days with one log line", async () => {
    const h = harness();
    h.register(
      await clientRecord({
        webhook: { url: "https://hooks.acme.example/mail" },
      }),
    );
    h.fetch.on(
      "https://hooks.acme.example/",
      () => new Response(null, { status: 503 }),
    );
    await h.post(FORM, SUBMISSION, ORIGIN);
    const obj = h.ns.object("acme.production");
    for (let i = 0; i < 50; i++) {
      const jobs = [...obj.storage.data.keys()].filter((k) =>
        k.startsWith("job:"),
      );
      if (!jobs.length) break;
      h.clock.now = obj.storage.alarm!;
      await h.ns.runAlarms(h.clock.now);
    }
    expect(
      [...obj.storage.data.keys()].filter((k) => k.startsWith("job:")),
    ).toEqual([]);
    expect(h.clock.now - T0).toBeLessThanOrEqual(MAX_JOB_AGE_MS);
    // 0, 1m, 6m, 36m, 2h36m, 14h36m, then daily while under seven days.
    expect(h.fetch.to("https://hooks.")).toHaveLength(12);
    const dropped = h.logs
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "mail.dropped");
    expect(dropped).toEqual([
      {
        event: "mail.dropped",
        clientId: "acme.production",
        reason: "webhook:expired",
      },
    ]);
  });

  it("a webhook that answers a redirect is not followed and is retried", async () => {
    const h = harness();
    h.register(
      await clientRecord({
        webhook: { url: "https://hooks.acme.example/mail" },
      }),
    );
    h.fetch.on(
      "https://hooks.acme.example/",
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/" },
        }),
    );
    await h.post(FORM, SUBMISSION, ORIGIN);
    const call = h.fetch.to("https://hooks.")[0]!;
    expect(call.init.redirect).toBe("manual");
    expect(h.fetch.calls.some((c) => c.url.startsWith("http://169."))).toBe(
      false,
    );
  });

  it("a permanent provider refusal drops the mail at once", async () => {
    const h = harness({
      MAIL_PROVIDER: "http",
      MAIL_HTTP_PRESET: "generic",
      MAIL_HTTP_URL: "https://relay.example/send",
      MAIL_HTTP_TOKEN: "t",
    });
    h.register(await clientRecord());
    h.fetch.on(
      "https://relay.example/",
      () => new Response(null, { status: 400 }),
    );
    await h.post(FORM, SUBMISSION, ORIGIN);
    const obj = h.ns.object("acme.production");
    expect(
      [...obj.storage.data.keys()].filter((k) => k.startsWith("job:")),
    ).toEqual([]);
    expect(h.logs.join()).toContain('"reason":"mail:http_http_400"');
  });
});

const MESSAGE: OutboundMessage = {
  from: { name: "Acme", address: "no-reply@mail.example" },
  to: "team@acme.example",
  replyTo: "ada@analytical.example",
  subject: "New demo request",
  text: "Hello\nLine two",
  messageId: "abc-123@mail.example",
  date: new Date(T0),
};

describe("MIME", () => {
  it("builds headers and a quoted-printable UTF-8 body with CRLF", () => {
    const raw = buildMime(MESSAGE);
    expect(raw).toBe(
      [
        'From: "Acme" <no-reply@mail.example>',
        "To: team@acme.example",
        "Reply-To: ada@analytical.example",
        "Subject: New demo request",
        "Date: Sat, 21 Nov 2026 10:00:00 +0000",
        "Message-ID: <abc-123@mail.example>",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "Hello",
        "Line two",
        "",
      ].join("\r\n"),
    );
  });

  it("header injection is impossible: names and subjects lose their line breaks, addresses are refused", () => {
    const raw = buildMime({
      ...MESSAGE,
      from: {
        name: 'Acme"\r\nBcc: victim@x.example',
        address: "no-reply@mail.example",
      },
      subject: "Hi\r\nBcc: victim@x.example\nX-Evil: 1",
    });
    const head = raw.split("\r\n\r\n")[0]!;
    const names = head
      .split("\r\n")
      .filter((l) => !l.startsWith(" "))
      .map((l) => l.split(":")[0]);
    expect(names).toEqual([
      "From",
      "To",
      "Reply-To",
      "Subject",
      "Date",
      "Message-ID",
      "MIME-Version",
      "Content-Type",
      "Content-Transfer-Encoding",
    ]);
    expect(head).not.toMatch(/^Bcc:/m);
    expect(head).toContain(
      'From: "Acme\\" Bcc: victim@x.example" <no-reply@mail.example>',
    );
    for (const bad of [
      "a@b.example\r\nBcc: c@d.example",
      "a b@c.example",
      "<a@b.example>",
      "a@b.example,c@d.example",
    ]) {
      expect(() => buildMime({ ...MESSAGE, to: bad })).toThrow();
      expect(() => buildMime({ ...MESSAGE, replyTo: bad })).toThrow();
    }
    expect(() =>
      buildMime({ ...MESSAGE, messageId: "x\r\nBcc: y@z.example" }),
    ).toThrow();
  });

  it("non-ASCII names and subjects are RFC 2047 words of at most 75 characters that round-trip", () => {
    const subject = "Grüße aus Köln: " + "äöü ".repeat(30);
    const header = unstructured(subject);
    for (const w of header.split("\r\n ")) {
      expect(w.length).toBeLessThanOrEqual(75);
      expect(w).toMatch(/^=\?utf-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    }
    expect(decodeWords(header.replace(/\r\n /g, " "))).toBe(
      subject.trim().replace(/\s+/g, " "),
    );
    expect(mailbox("Zoë", "a@b.example")).toBe(
      `${encodedWords("Zoë")[0]} <a@b.example>`,
    );
    // Emoji are never split across words.
    expect(
      encodedWords("😀".repeat(30)).every(
        (w) => decodeWords(w) === decodeWords(w).replace(/�/g, ""),
      ),
    ).toBe(true);
  });

  it("quoted-printable keeps lines at 76 and round-trips", () => {
    const text = "é".repeat(100) + " trailing \nnext=line\t";
    const qp = quotedPrintable(text);
    for (const l of qp.split("\r\n")) expect(l.length).toBeLessThanOrEqual(76);
    const back = new TextDecoder().decode(decodeQuotedPrintable(qp));
    expect(back).toBe(text.replace(/\n/g, "\r\n"));
  });
});

describe("SigV4 (AWS's published test-suite vectors)", () => {
  // aws-sig-v4-test-suite (as shipped in botocore tests/unit/auth/aws4_testsuite).
  const creds = {
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    service: "service",
    date: new Date("2015-08-30T12:36:00Z"),
  };

  it("get-vanilla", async () => {
    const s = await signV4({
      ...creds,
      method: "GET",
      url: "https://example.amazonaws.com/",
      headers: {},
      body: "",
    });
    expect(s.canonicalRequest).toBe(
      "GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(s.stringToSign).toBe(
      "AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nbb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63",
    );
    expect(s.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  it("post-vanilla", async () => {
    const s = await signV4({
      ...creds,
      method: "POST",
      url: "https://example.amazonaws.com/",
      headers: {},
      body: "",
    });
    expect(s.signature).toBe(
      "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b",
    );
  });

  it("post-x-www-form-urlencoded", async () => {
    const s = await signV4({
      ...creds,
      method: "POST",
      url: "https://example.amazonaws.com/",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "Param1=value1",
    });
    expect(s.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
    );
  });
});

describe("providers", () => {
  const baseEnv = {
    MAIL_FROM: "no-reply@mail.example",
    MAIL_SIGNING_SEED: "a",
    MAIL_SEALING_SEED: "b",
  } as MailEnv;

  it("cloudflare: a raw MIME message through the send_email binding", async () => {
    const sent: { from: string; to: string; raw: string }[] = [];
    class FakeEmailMessage {
      constructor(
        readonly from: string,
        readonly to: string,
        readonly raw: string,
      ) {}
    }
    const env = {
      ...baseEnv,
      MAIL_PROVIDER: "cloudflare",
      SEND_EMAIL: {
        send: async (m: unknown) => void sent.push(m as FakeEmailMessage),
      },
    } as MailEnv;
    await providerFor(env, { EmailMessage: FakeEmailMessage }).send(MESSAGE);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.from).toBe("no-reply@mail.example");
    expect(sent[0]!.to).toBe("team@acme.example");
    expect(sent[0]!.raw).toBe(buildMime(MESSAGE));
    await expect(
      providerFor(
        { ...env, SEND_EMAIL: undefined },
        { EmailMessage: FakeEmailMessage },
      ).send(MESSAGE),
    ).rejects.toMatchObject({
      reason: "binding_missing",
      permanent: true,
    });
    const failing = {
      ...env,
      SEND_EMAIL: { send: async () => Promise.reject(new Error("x")) },
    };
    await expect(
      providerFor(failing, { EmailMessage: FakeEmailMessage }).send(MESSAGE),
    ).rejects.toMatchObject({ permanent: false });
  });

  it("aws-ses: SESv2 Content.Simple, signed for the region", async () => {
    const f = new FakeFetch().on(
      () => true,
      () => Response.json({ MessageId: "m" }),
    );
    const env = {
      ...baseEnv,
      MAIL_PROVIDER: "aws-ses",
      MAIL_SES_REGION: "eu-west-1",
      MAIL_SES_ACCESS_KEY_ID: "AKIDTEST",
      MAIL_SES_SECRET_ACCESS_KEY: "secret-key",
    } as MailEnv;
    await providerFor(env, { fetch: f.fn }).send({
      ...MESSAGE,
      from: { name: "Zoë & Co", address: "no-reply@mail.example" },
    });
    const [c] = f.calls;
    expect(c!.url).toBe(
      "https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails",
    );
    expect(JSON.parse(c!.body)).toEqual({
      FromEmailAddress: `${encodedWords("Zoë & Co").join(" ")} <no-reply@mail.example>`,
      Destination: { ToAddresses: ["team@acme.example"] },
      ReplyToAddresses: ["ada@analytical.example"],
      Content: {
        Simple: {
          Subject: { Data: "New demo request", Charset: "UTF-8" },
          Body: { Text: { Data: "Hello\nLine two", Charset: "UTF-8" } },
        },
      },
    });
    expect(c!.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/20261121\/eu-west-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    const expected = await signV4({
      method: "POST",
      url: c!.url,
      headers: { "content-type": "application/json" },
      body: c!.body,
      accessKeyId: "AKIDTEST",
      secretAccessKey: "secret-key",
      region: "eu-west-1",
      service: "ses",
      date: MESSAGE.date,
    });
    expect(c!.headers.authorization).toBe(expected.headers.authorization);
    expect(c!.headers["x-amz-date"]).toBe("20261121T100000Z");
    expect(c!.body).not.toContain("secret-key");
    await expect(
      providerFor({ ...env, MAIL_SES_REGION: undefined }, { fetch: f.fn }).send(
        MESSAGE,
      ),
    ).rejects.toMatchObject({ permanent: true });
    const throttled = new FakeFetch().on(
      () => true,
      () => new Response(null, { status: 429 }),
    );
    await expect(
      providerFor(env, { fetch: throttled.fn }).send(MESSAGE),
    ).rejects.toMatchObject({ reason: "ses_http_429", permanent: false });
  });

  it.each([
    [
      "resend",
      "https://api.resend.com/emails",
      { authorization: "Bearer tok" },
      {
        from: '"Acme" <no-reply@mail.example>',
        to: ["team@acme.example"],
        subject: "New demo request",
        text: "Hello\nLine two",
        reply_to: "ada@analytical.example",
      },
    ],
    [
      "postmark",
      "https://api.postmarkapp.com/email",
      { "x-postmark-server-token": "tok" },
      {
        From: '"Acme" <no-reply@mail.example>',
        To: "team@acme.example",
        Subject: "New demo request",
        TextBody: "Hello\nLine two",
        ReplyTo: "ada@analytical.example",
      },
    ],
    [
      "generic",
      "https://relay.example/v1/mail",
      { authorization: "Bearer tok" },
      {
        from: '"Acme" <no-reply@mail.example>',
        to: ["team@acme.example"],
        subject: "New demo request",
        text: "Hello\nLine two",
        replyTo: "ada@analytical.example",
      },
    ],
  ])("http preset %s", async (preset, url, headers, body) => {
    const f = new FakeFetch().on(
      () => true,
      () => new Response("{}", { status: 200 }),
    );
    const env = {
      ...baseEnv,
      MAIL_PROVIDER: "http",
      MAIL_HTTP_PRESET: preset,
      MAIL_HTTP_TOKEN: "tok",
      ...(preset === "generic" ? { MAIL_HTTP_URL: url } : {}),
    } as MailEnv;
    await providerFor(env, { fetch: f.fn }).send(MESSAGE);
    expect(f.calls[0]!.url).toBe(url);
    expect(f.calls[0]!.headers).toMatchObject(headers);
    expect(JSON.parse(f.calls[0]!.body)).toEqual(body);
  });

  it("http: settings missing, an unknown preset or provider are permanent failures", async () => {
    const f = new FakeFetch();
    for (const env of [
      {
        ...baseEnv,
        MAIL_PROVIDER: "http",
        MAIL_HTTP_PRESET: "generic",
        MAIL_HTTP_TOKEN: "t",
      },
      { ...baseEnv, MAIL_PROVIDER: "http", MAIL_HTTP_PRESET: "resend" },
      {
        ...baseEnv,
        MAIL_PROVIDER: "http",
        MAIL_HTTP_PRESET: "nope",
        MAIL_HTTP_TOKEN: "t",
      },
      { ...baseEnv, MAIL_PROVIDER: "carrier-pigeon" },
    ] as MailEnv[])
      await expect(
        providerFor(env, { fetch: f.fn }).send(MESSAGE),
      ).rejects.toMatchObject({ permanent: true });
    expect(f.calls).toHaveLength(0);
    expect(Object.keys(HTTP_PRESETS).sort()).toEqual([
      "generic",
      "postmark",
      "resend",
    ]);
  });

  it("log: records the message and nothing else", async () => {
    const outbox: OutboundMessage[] = [];
    await providerFor({ ...baseEnv, MAIL_PROVIDER: "log" }, { outbox }).send(
      MESSAGE,
    );
    expect(outbox).toEqual([MESSAGE]);
  });
});

describe("end to end on the cloudflare provider", () => {
  it("a form submission reaches the binding as raw MIME with the client's display name", async () => {
    const sent: { from: string; to: string; raw: string }[] = [];
    const h = harness({ MAIL_PROVIDER: "cloudflare" });
    (h.env as { SEND_EMAIL?: unknown }).SEND_EMAIL = {
      send: async (m: unknown) => void sent.push(m as never),
    };
    h.deps.EmailMessage = class {
      constructor(
        readonly from: string,
        readonly to: string,
        readonly raw: string,
      ) {}
    };
    h.register(await clientRecord({ displayName: "Acme Labs" }));
    await h.post(FORM, SUBMISSION, ORIGIN);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.raw).toContain('From: "Acme Labs" <no-reply@mail.example>');
    expect(sent[0]!.raw).toContain("Reply-To: ada@analytical.example");
    expect(sent[0]!.raw).toMatch(/Message-ID: <id-\d+@mail\.example>/);
    await h.post(
      "/v1/send/acme.production",
      { to: ["team@acme.example"], subject: "s", text: "t" },
      { authorization: `Bearer ${TOKEN}` },
    );
    expect(sent).toHaveLength(2);
  });
});
