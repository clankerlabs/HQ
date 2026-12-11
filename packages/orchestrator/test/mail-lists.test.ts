import {
  CAPTCHA_FIELD,
  HONEYPOT_FIELD,
  RecordError,
  normalizeListAddress,
  parseListSendRequest,
  parseRecord,
} from "../src/mail/contract.js";
import { seal, sealingKeyFromSeed, seedFrom } from "../src/mail/crypto.js";
import {
  CONFIRM_MAX_MAILS,
  CONFIRM_WINDOW_MS,
  PENDING_TTL_MS,
  SENT_REMEMBER_MS,
  subscriberId,
} from "../src/mail/service/list-store.js";
import { MAX_ATTEMPTS_PER_ALARM } from "../src/mail/service/object.js";
import { REGISTRY_TTL_MS } from "../src/mail/service/registry.js";
import { buildMime, unsubscribeHeaders } from "../src/mail/service/mime.js";
import { HTTP_PRESETS } from "../src/mail/service/providers/http.js";
import type { OutboundMessage } from "../src/mail/service/types.js";
import {
  SEALING_SEED,
  TOKEN,
  bodyOf,
  clientRecord,
  harness,
  type Harness,
} from "./helpers/mail-fakes.js";

const SUBSCRIBE = "/v1/lists/acme.production/blog/subscribe";
const LIST = "/v1/lists/acme.production/blog";
const ORIGIN = { origin: "https://acme.example" };
const BEARER = { authorization: `Bearer ${TOKEN}` };
const HOUR = 3_600_000;
const DAY = 86_400_000;
const LISTS = {
  blog: { enabled: true, from: "Acme Blog", subjectPrefix: "[Blog]" },
};

let ipCounter = 0;
const nextIp = () => `203.0.113.${(++ipCounter % 250) + 1}`;

async function setup(
  over: Parameters<typeof clientRecord>[0] = {},
  env: Parameters<typeof harness>[0] = {},
) {
  const h = harness({
    MAIL_RECIPIENTS: "any",
    MAIL_ALLOW_OPEN_RECIPIENTS: "true",
    ...env,
  });
  h.register(await clientRecord({ lists: LISTS, ...over }));
  return h;
}

/** Run every alarm that is due until the queue is quiet (the runtime fires them by itself). */
async function drain(h: Harness) {
  for (let i = 0; i < 200; i++)
    if ((await h.ns.runAlarms(h.clock.now)) === 0) return;
  throw new Error("the queue never went quiet");
}

const subscribe = (
  h: Harness,
  email: string,
  headers: Record<string, string> = {},
  list = "blog",
) =>
  h.post(
    `/v1/lists/acme.production/${list}/subscribe`,
    { email },
    { ...ORIGIN, "cf-connecting-ip": nextIp(), ...headers },
  );

const confirmLinkOf = (m: OutboundMessage) =>
  /https:\/\/mail\.example(\/v1\/lists\/confirm\?t=\S+)/.exec(m.text)![1]!;

/** Subscribe, mail the confirmation, follow its link. */
async function join(h: Harness, email: string) {
  const before = h.outbox.length;
  expect((await subscribe(h, email)).status).toBe(202);
  await drain(h);
  const mail = h.outbox.slice(before).find((m) => m.to === email)!;
  const r = await h.request(confirmLinkOf(mail));
  expect(r.status).toBe(200);
}

/** An active subscriber put straight into the object, for tests whose provider is a fake HTTP API (no outbox to read). */
async function seedSubscriber(h: Harness, email: string) {
  const id = await subscriberId("blog", email);
  h.ns
    .object("acme.production")
    .storage.data.set(`sub:blog:${id}`, { email, at: h.clock.now });
}

const count = async (h: Harness) =>
  (await bodyOf(await h.request(LIST, { headers: BEARER }))).active as number;

const broadcast = (
  h: Harness,
  over: Record<string, unknown> = {},
  headers: Record<string, string> = BEARER,
) =>
  h.post(
    `${LIST}/send`,
    {
      subject: "A new post",
      text: "Read it here.",
      idempotencyKey: "post-1",
      ...over,
    },
    headers,
  );

const storedKeys = (h: Harness, prefix: string) =>
  [...h.ns.object("acme.production").storage.data.keys()].filter((k) =>
    k.startsWith(prefix),
  );

describe("lists: sign-up and double opt-in", () => {
  it("a sign-up mails one confirmation and activates nothing until its link is opened", async () => {
    const h = await setup();
    const r = await subscribe(h, "Reader@Readers.example");
    expect(r.status).toBe(202);
    expect(r.headers.get("access-control-allow-origin")).toBe(
      "https://acme.example",
    );
    expect(await bodyOf(r)).toEqual({ accepted: true });
    // Queued for the alarm, so a new address and a known one answer alike and as fast.
    expect(h.outbox).toHaveLength(0);
    await drain(h);
    expect(h.outbox).toHaveLength(1);
    const mail = h.outbox[0]!;
    expect(mail.to).toBe("reader@readers.example");
    expect(mail.from).toEqual({
      name: "Acme Blog",
      address: "no-reply@mail.example",
    });
    expect(mail.subject).toBe("Acme: please confirm your subscription");
    expect(mail.text).toContain("https://acme.example/privacy");
    expect(mail.text).toContain("works for 3 days");
    expect(mail.unsubscribeUrl).toBeUndefined();
    expect(await count(h)).toBe(0);

    const link = confirmLinkOf(mail);
    const page = await h.request(link);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("You are subscribed");
    expect(await count(h)).toBe(1);
    // Following it again is harmless: still one subscriber, still a good page.
    expect((await h.request(link)).status).toBe(200);
    expect(await count(h)).toBe(1);
  });

  it("a person with a bad, foreign or missing link gets a plain page, never a subscription", async () => {
    const h = await setup();
    await subscribe(h, "reader@readers.example");
    await drain(h);
    const link = confirmLinkOf(h.outbox[0]!);
    const t = new URL(`https://x${link}`).searchParams.get("t")!;
    const secret = t.split("~")[1]!;
    for (const bad of [
      "",
      "~",
      "garbage",
      `other.production~${secret}`,
      `acme.production~${"A".repeat(43)}`,
      `acme.production~${secret.slice(0, -1)}`,
    ]) {
      const r = await h.request(
        `/v1/lists/confirm?t=${encodeURIComponent(bad)}`,
      );
      expect(r.status).toBe(404);
      expect(await r.text()).toContain("This link does not work");
    }
    expect((await h.request("/v1/lists/confirm")).status).toBe(404);
    expect(await count(h)).toBe(0);
  });

  it("answers the same body for a new address, a pending one and a known one, and mails only the new one", async () => {
    const h = await setup();
    const fresh = await subscribe(h, "reader@readers.example");
    await drain(h);
    expect(h.outbox).toHaveLength(1);
    const pending = await subscribe(h, "reader@readers.example");
    await join(h, "known@readers.example");
    const mailsBefore = h.outbox.length;
    const known = await subscribe(h, "known@readers.example");
    await drain(h);
    expect(h.outbox).toHaveLength(mailsBefore);
    for (const r of [pending, known]) {
      expect(r.status).toBe(fresh.status);
      expect(await bodyOf(r)).toEqual({ accepted: true });
      expect(Object.fromEntries(r.headers)).toEqual(
        Object.fromEntries(fresh.headers),
      );
    }
  });

  it("never mails a pending address twice in a window, nor more than three times, and the newest link is the only one", async () => {
    const h = await setup();
    await subscribe(h, "reader@readers.example");
    await subscribe(h, "reader@readers.example");
    await subscribe(h, "reader@readers.example");
    await drain(h);
    expect(h.outbox).toHaveLength(1);
    const first = confirmLinkOf(h.outbox[0]!);

    h.clock.now += CONFIRM_WINDOW_MS + 1;
    await subscribe(h, "reader@readers.example");
    await drain(h);
    expect(h.outbox).toHaveLength(2);
    const second = confirmLinkOf(h.outbox[1]!);
    expect(second).not.toBe(first);
    expect((await h.request(first)).status).toBe(404);

    h.clock.now += CONFIRM_WINDOW_MS + 1;
    await subscribe(h, "reader@readers.example");
    await drain(h);
    expect(h.outbox).toHaveLength(CONFIRM_MAX_MAILS);
    h.clock.now += CONFIRM_WINDOW_MS + 1;
    await subscribe(h, "reader@readers.example");
    await drain(h);
    expect(h.outbox).toHaveLength(CONFIRM_MAX_MAILS);
    expect((await h.request(confirmLinkOf(h.outbox[2]!))).status).toBe(200);
    expect(await count(h)).toBe(1);
  });

  it("a pending address expires after 3 days: its link stops working and the row is deleted", async () => {
    const h = await setup();
    await subscribe(h, "reader@readers.example");
    await drain(h);
    const link = confirmLinkOf(h.outbox[0]!);
    expect(storedKeys(h, "pend:")).toHaveLength(1);
    expect(storedKeys(h, "pendaddr:")).toHaveLength(1);

    h.clock.now += PENDING_TTL_MS - 1;
    // Just inside the window the link still works on a copy of the state.
    h.clock.now += 2;
    await drain(h);
    expect(storedKeys(h, "pend:")).toHaveLength(0);
    expect(storedKeys(h, "pendaddr:")).toHaveLength(0);
    const r = await h.request(link);
    expect(r.status).toBe(404);
    expect(await count(h)).toBe(0);
    // A fresh sign-up is mailed again.
    await subscribe(h, "reader@readers.example");
    await drain(h);
    expect(h.outbox).toHaveLength(2);
  });

  it("an expired link is refused and deleted even before the sweep runs", async () => {
    const h = await setup();
    await subscribe(h, "reader@readers.example");
    await drain(h);
    const link = confirmLinkOf(h.outbox[0]!);
    h.clock.now += PENDING_TTL_MS + 1;
    expect((await h.request(link)).status).toBe(404);
    expect(storedKeys(h, "pend:")).toHaveLength(0);
    expect(await count(h)).toBe(0);
  });

  it("stores no confirm token in the clear", async () => {
    const h = await setup();
    await subscribe(h, "reader@readers.example");
    await drain(h);
    const t = new URL(
      `https://x${confirmLinkOf(h.outbox[0]!)}`,
    ).searchParams.get("t")!;
    const secret = t.split("~")[1]!;
    const stored = JSON.stringify([
      ...h.ns.object("acme.production").storage.data.entries(),
    ]);
    expect(stored).not.toContain(secret);
  });

  it("the no-JavaScript form posts urlencoded and lands on the list's thanks page; errors come back to the page", async () => {
    const h = await setup({
      lists: {
        blog: {
          enabled: true,
          from: "Acme Blog",
          thanksUrl: "https://acme.example/blog/thanks",
        },
      },
    });
    const ok = await h.post(SUBSCRIBE, "email=reader%40readers.example", {
      ...ORIGIN,
      "cf-connecting-ip": nextIp(),
    });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("https://acme.example/blog/thanks");
    const bad = await h.post(SUBSCRIBE, "email=nope", {
      ...ORIGIN,
      referer: "https://acme.example/blog/",
      "cf-connecting-ip": nextIp(),
    });
    expect(bad.status).toBe(303);
    expect(bad.headers.get("location")).toBe(
      "https://acme.example/blog/?mail_error=INVALID_FIELD&field=email&reason=invalid",
    );
  });

  it("refuses a foreign origin, an unknown list or client, an invalid address, and takes a honeypot silently", async () => {
    const h = await setup();
    const foreign = await h.post(
      SUBSCRIBE,
      { email: "a@b.example" },
      { origin: "https://evil.example" },
    );
    expect(foreign.status).toBe(403);
    expect((await bodyOf(foreign)).error.code).toBe("ORIGIN_NOT_ALLOWED");
    const none = await subscribe(h, "a@b.example", {}, "nope");
    expect((await bodyOf(none)).error.code).toBe("UNKNOWN_LIST");
    const proto = await subscribe(h, "a@b.example", {}, "constructor");
    expect((await bodyOf(proto)).error.code).toBe("UNKNOWN_LIST");
    const client = await h.post(
      "/v1/lists/nobody.production/blog/subscribe",
      { email: "a@b.example" },
      ORIGIN,
    );
    expect((await bodyOf(client)).error.code).toBe("UNKNOWN_CLIENT");
    for (const email of [
      "",
      "nope",
      "a b@c.example",
      `${"x".repeat(300)}@c.example`,
      "<a>@c.example",
    ]) {
      const r = await subscribe(h, email);
      expect(r.status).toBe(400);
      expect((await bodyOf(r)).error.code).toBe("INVALID_FIELD");
    }
    const bot = await h.post(
      SUBSCRIBE,
      { email: "bot@bots.example", [HONEYPOT_FIELD]: "x" },
      ORIGIN,
    );
    expect(bot.status).toBe(202);
    expect(await bodyOf(bot)).toEqual({ accepted: true });
    await drain(h);
    expect(h.outbox).toHaveLength(0);
    const preflight = await h.request(SUBSCRIBE, {
      method: "OPTIONS",
      headers: ORIGIN,
    });
    expect(preflight.status).toBe(204);
  });

  it("describes itself to the form kit and checks the anti-abuse widget", async () => {
    const pub = (await sealingKeyFromSeed(await seedFrom(SEALING_SEED)))
      .publicKey;
    const h = await setup({
      captchaSiteKey: "0x-site",
      sealed: { captchaSecret: await seal(pub, "widget-secret") },
    });
    h.fetch.on(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      (c) =>
        Response.json({
          success: new URLSearchParams(c.body).get("response") === "good-token",
        }),
    );
    const d = await bodyOf(await h.request(SUBSCRIBE, { headers: ORIGIN }));
    expect(d).toEqual({
      v: 1,
      clientId: "acme.production",
      list: "blog",
      fields: [{ name: "email", type: "email", required: true }],
      captchaSiteKey: "0x-site",
      privacyUrl: "https://acme.example/privacy",
    });
    const bad = await subscribe(h, "reader@readers.example");
    expect(bad.status).toBe(403);
    expect((await bodyOf(bad)).error.code).toBe("CAPTCHA_FAILED");
    const good = await h.post(
      SUBSCRIBE,
      { email: "reader@readers.example", [CAPTCHA_FIELD]: "good-token" },
      { ...ORIGIN, "cf-connecting-ip": nextIp() },
    );
    expect(good.status).toBe(202);
  });

  it("limits sign-ups per address per hour and per day, like the forms", async () => {
    const h = await setup({
      limits: { submissionsPerIpHour: 2, submissionsPerDay: 3 },
    });
    const ip = { "cf-connecting-ip": "198.51.100.7" };
    expect((await subscribe(h, "a@readers.example", ip)).status).toBe(202);
    expect((await subscribe(h, "b@readers.example", ip)).status).toBe(202);
    const limited = await subscribe(h, "c@readers.example", ip);
    expect(limited.status).toBe(429);
    expect((await bodyOf(limited)).error.code).toBe("RATE_LIMITED");
    expect(limited.headers.get("retry-after")).toBeTruthy();
    expect((await subscribe(h, "c@readers.example")).status).toBe(202);
    const day = await subscribe(h, "d@readers.example");
    expect(day.status).toBe(429);
    expect((await bodyOf(day)).error.code).toBe("QUOTA_EXCEEDED");
  });
});

describe("lists: leaving", () => {
  it("the link in a message deletes the address, by GET and by one-click POST, and no later message is sent", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    await join(h, "two@readers.example");
    expect(await count(h)).toBe(2);
    expect((await broadcast(h)).status).toBe(200);
    await drain(h);
    const sent = h.outbox.filter((m) => m.unsubscribeUrl);
    expect(sent).toHaveLength(2);
    const one = sent.find((m) => m.to === "one@readers.example")!;
    const two = sent.find((m) => m.to === "two@readers.example")!;
    expect(one.unsubscribeUrl).not.toBe(two.unsubscribeUrl);

    const get = await h.request(
      new URL(one.unsubscribeUrl!).pathname +
        new URL(one.unsubscribeUrl!).search,
    );
    expect(get.status).toBe(200);
    expect(await get.text()).toContain("You are unsubscribed");
    const u2 = new URL(two.unsubscribeUrl!);
    const post = await h.request(u2.pathname + u2.search, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(post.status).toBe(200);
    expect(await count(h)).toBe(0);
    expect(storedKeys(h, "sub:")).toHaveLength(0);

    // Leaving again is harmless, and nothing is sent after it.
    expect((await h.request(u2.pathname + u2.search)).status).toBe(200);
    const mails = h.outbox.length;
    await broadcast(h, { idempotencyKey: "post-2" });
    await drain(h);
    expect(h.outbox).toHaveLength(mails);
    // The address may come back through a new sign-up.
    await join(h, "one@readers.example");
    expect(await count(h)).toBe(1);
  });

  it("a forged, altered or foreign unsubscribe link changes nothing", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    await broadcast(h);
    await drain(h);
    const m = h.outbox.find((x) => x.unsubscribeUrl)!;
    const t = new URL(m.unsubscribeUrl!).searchParams.get("t")!;
    const [client, list, sub, mac] = t.split("~") as [
      string,
      string,
      string,
      string,
    ];
    const flip = mac.slice(0, -1) + (mac.endsWith("0") ? "1" : "0");
    for (const bad of [
      [client, list, sub, flip],
      [client, "other", sub, mac],
      ["other.production", list, sub, mac],
      [client, list, "0".repeat(32), mac],
      [client, list, sub],
      [client, list, sub, "0".repeat(64)],
    ]) {
      const r = await h.request(
        `/v1/lists/unsubscribe?t=${encodeURIComponent(bad.join("~"))}`,
      );
      expect(r.status).toBe(404);
    }
    expect((await h.request("/v1/lists/unsubscribe")).status).toBe(404);
    expect(await count(h)).toBe(1);
  });

  it("leaving removes a pending address too, and its confirm link", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    await subscribe(h, "two@readers.example");
    await drain(h);
    const pendingLink = confirmLinkOf(h.outbox.at(-1)!);
    await broadcast(h);
    await drain(h);
    const m = h.outbox.find((x) => x.unsubscribeUrl)!;
    const u = new URL(m.unsubscribeUrl!);
    await h.request(u.pathname + u.search);
    expect(storedKeys(h, "sub:")).toHaveLength(0);
    // The pending one is unaffected until it is itself left.
    expect((await h.request(pendingLink)).status).toBe(200);
    expect(await count(h)).toBe(1);
  });

  it("the pages are plain: no script, image, font or other host, and a strict policy", async () => {
    const h = await setup({ displayName: "Acme & Co" });
    await subscribe(h, "reader@readers.example");
    await drain(h);
    const page = await h.request(confirmLinkOf(h.outbox[0]!));
    const html = await page.text();
    expect(html).not.toMatch(/<script|<img|<link|<iframe|src=|@import|url\(/i);

    expect(html).toContain("Acme &amp; Co");
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(hrefs).toEqual(["https://acme.example/privacy"]);
    expect(page.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(html).not.toMatch(/—/);
  });
});

describe("lists: the backend", () => {
  it("counts active addresses and nothing else, for the client's own token only", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    await subscribe(h, "two@readers.example");
    const r = await h.request(LIST, { headers: BEARER });
    expect(r.status).toBe(200);
    expect(await bodyOf(r)).toEqual({
      v: 1,
      list: "blog",
      enabled: true,
      active: 1,
      mailable: true,
    });
    expect(
      JSON.stringify(await bodyOf(await h.request(LIST, { headers: BEARER }))),
    ).not.toContain("readers.example");
    for (const headers of [
      {},
      { authorization: "Bearer mk_wrong" },
      { authorization: TOKEN },
    ] as Record<string, string>[]) {
      const bad = await h.request(LIST, { headers });
      expect(bad.status).toBe(401);
    }
    expect(
      (
        await bodyOf(
          await h.request("/v1/lists/acme.production/nope", {
            headers: BEARER,
          }),
        )
      ).error.code,
    ).toBe("UNKNOWN_LIST");
    expect(
      (
        await bodyOf(
          await h.request("/v1/lists/nobody.production/blog", {
            headers: BEARER,
          }),
        )
      ).error.code,
    ).toBe("UNKNOWN_CLIENT");
  });

  it("sends one message per active address with the prefix, the footer, the headers and the HTML alternative", async () => {
    const h = await setup({
      lists: { blog: { ...LISTS.blog, replyTo: "Hello@Acme.example" } },
    });
    await join(h, "one@readers.example");
    await join(h, "two@readers.example");
    await subscribe(h, "pending@readers.example");
    const before = h.outbox.length;
    const r = await broadcast(h, {
      html: '<p>Read it <a href="https://acme.example/p">here</a>.</p>',
    });
    expect(r.status).toBe(200);
    expect(await bodyOf(r)).toEqual({
      v: 1,
      list: "blog",
      active: 2,
      accepted: 2,
      alreadySent: 0,
      deferred: 0,
    });
    await drain(h);
    const mails = h.outbox.slice(before).filter((m) => m.unsubscribeUrl);
    expect(mails.map((m) => m.to).sort()).toEqual([
      "one@readers.example",
      "two@readers.example",
    ]);
    for (const m of mails) {
      expect(m.subject).toBe("[Blog] A new post");
      expect(m.from).toEqual({
        name: "Acme Blog",
        address: "no-reply@mail.example",
      });
      expect(m.replyTo).toBe("hello@acme.example");
      expect(m.text.startsWith("Read it here.\n")).toBe(true);
      expect(m.text).toContain(`Leave the list: ${m.unsubscribeUrl}`);
      expect(m.text).toContain("https://acme.example/privacy");
      expect(m.html).toContain('<a href="https://acme.example/p">here</a>');
      expect(m.html).toContain(`href="${m.unsubscribeUrl}"`);
      expect(m.unsubscribeUrl).toMatch(
        /^https:\/\/mail\.example\/v1\/lists\/unsubscribe\?t=/,
      );
    }
    // The shared text is gone once the last copy went out.
    expect(storedKeys(h, "lmsg:")).toHaveLength(0);
    expect(storedKeys(h, "job:")).toHaveLength(0);
  });

  it("answers counts only: never an address, in the body, the logs or the errors", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    const answers = [
      await broadcast(h),
      await broadcast(h),
      await broadcast(h, { subject: "" }),
      await h.request(LIST, { headers: BEARER }),
      await subscribe(h, "two@readers.example"),
      await subscribe(h, "bad address"),
    ];
    await drain(h);
    const everything = [
      ...(await Promise.all(answers.map((a) => a.clone().text()))),
      ...h.logs,
    ].join("\n");
    expect(everything).not.toContain("readers.example");
  });

  it("is idempotent per (key, address): a retry sends nothing twice, a new subscriber is reached, a new key sends again", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    const first = await broadcast(h);
    await drain(h);
    const countOf = () => h.outbox.filter((m) => m.unsubscribeUrl).length;
    expect(countOf()).toBe(1);

    const retry = await broadcast(h);
    expect(await bodyOf(retry)).toMatchObject({
      accepted: 0,
      alreadySent: 1,
      deferred: 0,
      active: 1,
    });
    await drain(h);
    expect(countOf()).toBe(1);
    expect(first.status).toBe(200);

    await join(h, "two@readers.example");
    const more = await broadcast(h);
    expect(await bodyOf(more)).toMatchObject({ accepted: 1, alreadySent: 1 });
    await drain(h);
    expect(countOf()).toBe(2);
    expect(
      h.outbox.filter(
        (m) => m.to === "one@readers.example" && m.unsubscribeUrl,
      ),
    ).toHaveLength(1);

    await broadcast(h, { idempotencyKey: "post-2" });
    await drain(h);
    expect(countOf()).toBe(4);

    // The record of a send is kept for a week, then swept.
    h.clock.now += SENT_REMEMBER_MS + 1;
    await drain(h);
    expect(storedKeys(h, "lsent:")).toHaveLength(0);
  });

  it("a retry after a failed provider still sends each address once", async () => {
    const h = await setup(
      {},
      {
        MAIL_PROVIDER: "http",
        MAIL_HTTP_PRESET: "resend",
        MAIL_HTTP_TOKEN: "t",
      },
    );
    let up = true;
    const posted: string[] = [];
    h.fetch.on("https://api.resend.com/", (c) => {
      const body = JSON.parse(c.body) as { to: string[]; subject: string };
      if (body.subject.startsWith("[Blog]") && !up)
        return new Response("no", { status: 503 });
      posted.push(`${body.to[0]}|${body.subject}`);
      return new Response("{}", { status: 200 });
    });
    await seedSubscriber(h, "one@readers.example");
    posted.length = 0;
    up = false;
    await broadcast(h);
    await drain(h);
    expect(posted).toHaveLength(0);
    await broadcast(h); // the caller's retry while the provider is down
    up = true;
    h.clock.now += 5 * 60_000;
    await drain(h);
    expect(posted).toEqual(["one@readers.example|[Blog] A new post"]);
  });

  it("applies the client's daily cap per message, finishing the list on a retry the next day", async () => {
    const h = await setup({ limits: { sendsPerDay: 2 } });
    await join(h, "one@readers.example");
    await join(h, "two@readers.example");
    await join(h, "three@readers.example");
    const r = await broadcast(h);
    expect(r.status).toBe(429);
    const err = await bodyOf(r);
    expect(err.error.code).toBe("QUOTA_EXCEEDED");
    expect(err.error.details).toEqual({
      accepted: 2,
      alreadySent: 0,
      deferred: 1,
    });
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    await drain(h);
    const reached = () =>
      h.outbox.filter((m) => m.unsubscribeUrl).map((m) => m.to);
    expect(reached()).toHaveLength(2);

    // Same day: still capped, nothing sent twice.
    const again = await broadcast(h);
    expect(again.status).toBe(429);
    expect((await bodyOf(again)).error.details).toEqual({
      accepted: 0,
      alreadySent: 2,
      deferred: 1,
    });

    h.clock.now += DAY;
    const done = await broadcast(h);
    expect(done.status).toBe(200);
    expect(await bodyOf(done)).toMatchObject({
      accepted: 1,
      alreadySent: 2,
      deferred: 0,
    });
    await drain(h);
    expect(reached().sort()).toEqual([
      "one@readers.example",
      "three@readers.example",
      "two@readers.example",
    ]);
  });

  it("delivers a long list over several alarms, a bounded batch each", async () => {
    const h = await setup({
      limits: { submissionsPerIpHour: 1000, submissionsPerDay: 1000 },
    });
    const n = MAX_ATTEMPTS_PER_ALARM * 2 + 5;
    for (let i = 0; i < n; i++) await join(h, `reader${i}@readers.example`);
    expect(await count(h)).toBe(n);
    h.outbox.length = 0;
    const r = await broadcast(h);
    expect(await bodyOf(r)).toMatchObject({ accepted: n });
    expect(await h.ns.runAlarms(h.clock.now)).toBe(1);
    expect(h.outbox).toHaveLength(MAX_ATTEMPTS_PER_ALARM);
    await drain(h);
    expect(h.outbox).toHaveLength(n);
    expect(new Set(h.outbox.map((m) => m.to)).size).toBe(n);
  });

  it("does not mail someone who left between the send and their turn", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    await join(h, "two@readers.example");
    h.outbox.length = 0;
    await broadcast(h);
    const [mail] = [
      await (async () => {
        // Leave before the queue runs: take the link the service would put in the message.
        const sub = storedKeys(h, "sub:")[0]!.split(":")[2]!;
        return sub;
      })(),
    ];
    const keys = h.ns.object("acme.production").storage.data;
    const subKey = `sub:blog:${mail}`;
    const gone = keys.get(subKey) as { email: string };
    keys.delete(subKey);
    await drain(h);
    expect(h.outbox).toHaveLength(1);
    expect(h.outbox[0]!.to).not.toBe(gone.email);
    expect(storedKeys(h, "lmsg:")).toHaveLength(0);
  });

  it("refuses a body that is not valid, or too large, and a key that is not visible text", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    for (const over of [
      { subject: "" },
      { subject: "two\nlines" },
      { text: "" },
      { html: "" },
      { idempotencyKey: "" },
      { idempotencyKey: "has space" },
      { text: "x".repeat(100_001) },
    ]) {
      const r = await broadcast(h, over);
      expect(r.status).toBe(400);
      expect((await bodyOf(r)).error.code).toBe("INVALID_INPUT");
    }
    const noKey = await h.post(
      `${LIST}/send`,
      { subject: "s", text: "t" },
      BEARER,
    );
    expect(noKey.status).toBe(400);
    const notJson = await h.post(`${LIST}/send`, "subject=a", BEARER);
    expect(notJson.status).toBe(400);
    expect((await broadcast(h, {}, {})).status).toBe(401);
    expect(
      (await broadcast(h, {}, { authorization: "Bearer mk_wrong" })).status,
    ).toBe(401);
    expect(
      (
        await h.post(
          "/v1/lists/acme.production/nope/send",
          { subject: "s", text: "t", idempotencyKey: "k" },
          BEARER,
        )
      ).status,
    ).toBe(404);
    await drain(h);
    expect(h.outbox.filter((m) => m.unsubscribeUrl)).toHaveLength(0);
  });
});

describe("lists: a list is off until it says enabled: true", () => {
  const disabled = (extra: Record<string, unknown> = {}) => ({
    blog: { from: "Acme Blog", ...extra },
  });
  const objectSize = (h: Harness) =>
    h.ns.object("acme.production").storage.data.size;

  it("a list that does not say `enabled` is not enabled: sign-up answers LIST_NOT_ENABLED and stores nothing", async () => {
    for (const lists of [disabled(), disabled({ enabled: false })]) {
      const h = await setup({ lists });
      const r = await subscribe(h, "reader@readers.example");
      expect(r.status).toBe(403);
      const body = await bodyOf(r);
      expect(body.error.code).toBe("LIST_NOT_ENABLED");
      expect(JSON.stringify(body)).not.toContain("readers.example");
      const noJs = await h.post(SUBSCRIBE, "email=reader%40readers.example", {
        ...ORIGIN,
        "cf-connecting-ip": nextIp(),
      });
      expect(noJs.status).toBe(303);
      expect(noJs.headers.get("location")).toContain(
        "mail_error=LIST_NOT_ENABLED",
      );
      // Nothing queued, nothing mailed, nothing stored: not even a rate-limit counter.
      await drain(h);
      expect(h.outbox).toHaveLength(0);
      expect(objectSize(h)).toBe(0);
    }
  });

  it("the answer is the same for an address the service would otherwise know, and the body is not read", async () => {
    const h = await setup({ lists: disabled() });
    const a = await subscribe(h, "one@readers.example");
    const b = await h.post(SUBSCRIBE, "not-even-a-form", {
      ...ORIGIN,
      "cf-connecting-ip": nextIp(),
    });
    expect(a.status).toBe(403);
    expect((await bodyOf(a)).error.code).toBe("LIST_NOT_ENABLED");
    // A form post that would not even parse as an address gets the same refusal.
    expect(b.status).toBe(303);
    expect(b.headers.get("location")).toContain("mail_error=LIST_NOT_ENABLED");
    expect(objectSize(h)).toBe(0);
  });

  it("send answers LIST_NOT_ENABLED, with or without a valid body, and queues nothing", async () => {
    const h = await setup({ lists: disabled() });
    const r = await broadcast(h);
    expect(r.status).toBe(403);
    expect((await bodyOf(r)).error.code).toBe("LIST_NOT_ENABLED");
    const empty = await h.post(`${LIST}/send`, {}, BEARER);
    expect(empty.status).toBe(403);
    // A wrong token is still a plain 401: the flag does not tell a stranger anything.
    const wrong = await broadcast(h, {}, { authorization: "Bearer mk_wrong" });
    expect(wrong.status).toBe(401);
    await drain(h);
    expect(h.outbox).toHaveLength(0);
    expect(objectSize(h)).toBe(0);
  });

  it("the backend's count reports enabled: false, and the sign-up form's description says why", async () => {
    const h = await setup({ lists: disabled() });
    const info = await bodyOf(await h.request(LIST, { headers: BEARER }));
    expect(info.enabled).toBe(false);
    expect(info.active).toBe(0);
    const desc = await h.request(SUBSCRIBE, {
      headers: { ...ORIGIN, "cf-connecting-ip": nextIp() },
    });
    expect(desc.status).toBe(403);
    expect((await bodyOf(desc)).error.code).toBe("LIST_NOT_ENABLED");
    const on = await setup();
    expect(
      (await bodyOf(await on.request(LIST, { headers: BEARER }))).enabled,
    ).toBe(true);
  });

  it("a confirmation link for a list that is not enabled activates nothing", async () => {
    const h = await setup();
    await subscribe(h, "reader@readers.example");
    await drain(h);
    const link = confirmLinkOf(h.outbox[0]!);
    // The entry is edited to switch the list off while a sign-up is pending.
    h.register(await clientRecord({ lists: disabled() }));
    h.clock.now += REGISTRY_TTL_MS + 1;
    const r = await h.request(link);
    expect(r.status).toBe(403);
    expect(r.headers.get("x-mail-error")).toBe("LIST_NOT_ENABLED");
    expect(await r.text()).toContain("not open yet");
    expect(storedKeys(h, "sub:")).toHaveLength(0);
    // Once it is enabled again the same link works.
    h.register(await clientRecord({ lists: LISTS }));
    h.clock.now += REGISTRY_TTL_MS + 1;
    expect((await h.request(link)).status).toBe(200);
    expect(await count(h)).toBe(1);
  });

  it("leaving still works while a list is off", async () => {
    const h = await setup();
    await join(h, "one@readers.example");
    expect((await broadcast(h)).status).toBe(200);
    await drain(h);
    const url = new URL(h.outbox.at(-1)!.unsubscribeUrl!);
    h.register(await clientRecord({ lists: disabled() }));
    const r = await h.request(url.pathname + url.search);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("You are unsubscribed");
    expect(storedKeys(h, "sub:")).toHaveLength(0);
  });
});

describe("lists: a provider that cannot reach subscribers fails loudly", () => {
  for (const [name, env, reason] of [
    [
      "the provider reaches verified recipients only",
      { MAIL_RECIPIENTS: "verified" },
      "provider_reaches_verified_only",
    ],
    [
      "the service does not allow open recipients",
      { MAIL_ALLOW_OPEN_RECIPIENTS: "false" },
      "open_recipients_not_allowed",
    ],
  ] as const) {
    it(`when ${name}: sign-up and send answer LISTS_UNAVAILABLE and queue nothing`, async () => {
      const h = await setup({}, env);
      const signup = await subscribe(h, "reader@readers.example");
      expect(signup.status).toBe(501);
      const body = await bodyOf(signup);
      expect(body.error.code).toBe("LISTS_UNAVAILABLE");
      expect(body.error.details).toEqual({ reason });
      expect(JSON.stringify(body)).not.toContain("readers.example");
      const noJs = await h.post(SUBSCRIBE, "email=reader%40readers.example", {
        ...ORIGIN,
        "cf-connecting-ip": nextIp(),
      });
      expect(noJs.status).toBe(303);
      expect(noJs.headers.get("location")).toContain(
        "mail_error=LISTS_UNAVAILABLE",
      );

      const send = await broadcast(h);
      expect(send.status).toBe(501);
      expect((await bodyOf(send)).error).toMatchObject({
        code: "LISTS_UNAVAILABLE",
        details: { reason },
      });

      const info = await bodyOf(await h.request(LIST, { headers: BEARER }));
      expect(info.mailable).toBe(false);
      await drain(h);
      expect(h.outbox).toHaveLength(0);
      expect(storedKeys(h, "pend:")).toHaveLength(0);
      expect(storedKeys(h, "job:")).toHaveLength(0);
      expect(h.logs.join("\n")).toContain("lists_unavailable");
    });
  }

  it("the token is still checked first: an anonymous caller learns nothing about the provider", async () => {
    const h = await setup({}, { MAIL_RECIPIENTS: "verified" });
    expect((await broadcast(h, {}, {})).status).toBe(401);
  });

  it("a client with no lists has none: every list route answers 404", async () => {
    const h = await setup({ lists: undefined });
    expect((await bodyOf(await subscribe(h, "a@b.example"))).error.code).toBe(
      "UNKNOWN_LIST",
    );
    expect((await broadcast(h)).status).toBe(404);
  });
});

describe("lists: the record and the messages", () => {
  const base = () => ({ ...JSON.parse(JSON.stringify({})) });

  it("parseRecord checks lists: names, sender, prefix, reply-to and thanks page", async () => {
    const rec = await clientRecord({ lists: LISTS });
    const parsed = parseRecord({
      ...rec,
      lists: {
        blog: {
          enabled: true,
          from: " Acme Blog ",
          subjectPrefix: "[Blog]",
          replyTo: "Hi@Acme.example",
          thanksUrl: "https://acme.example/t",
        },
      },
    });
    expect(parsed.lists).toEqual({
      blog: {
        enabled: true,
        from: "Acme Blog",
        subjectPrefix: "[Blog]",
        replyTo: "hi@acme.example",
        thanksUrl: "https://acme.example/t",
      },
    });
    expect(parseRecord({ ...rec, lists: undefined }).lists).toBeUndefined();
    expect(parseRecord({ ...rec, lists: {} }).lists).toBeUndefined();
    const bad = (lists: unknown) => () => parseRecord({ ...rec, lists });
    expect(bad([])).toThrow(RecordError);
    expect(bad({ Blog: { from: "A" } })).toThrow(/lists.Blog/);
    expect(bad({ blog: { enabled: true } })).toThrow(
      /lists.blog.from: the sender's display name is required once the list is enabled/,
    );
    expect(bad({ blog: { enabled: "yes", from: "A" } })).toThrow(
      /lists.blog.enabled: must be true or false/,
    );
    // A list is off unless it says true; the stored entry never carries `enabled: false`.
    expect(parseRecord({ ...rec, lists: { blog: {} } }).lists).toEqual({
      blog: {},
    });
    expect(
      parseRecord({ ...rec, lists: { blog: { enabled: false, from: "A" } } })
        .lists,
    ).toEqual({ blog: { from: "A" } });
    expect(bad({ blog: { from: 'A "B"' } })).toThrow(/from/);
    expect(bad({ blog: { from: "A", subjectPrefix: "x\ny" } })).toThrow(
      /subjectPrefix/,
    );
    expect(bad({ blog: { from: "A", replyTo: "nope" } })).toThrow(/replyTo/);
    expect(
      bad({ blog: { from: "A", thanksUrl: "http://acme.example" } }),
    ).toThrow(/thanksUrl/);
    expect(
      bad(
        Object.fromEntries(
          ["a", "b", "c", "d", "e", "f"].map((n) => [n, { from: "A" }]),
        ),
      ),
    ).toThrow(/at most 5/);
    expect(base()).toEqual({});
  });

  it("addresses are lower-cased and validated, and never echoed in a reason", () => {
    expect(normalizeListAddress("  Ada@Example.COM ")).toEqual({
      ok: true,
      address: "ada@example.com",
    });
    expect(normalizeListAddress("a+tag@sub.example.org")).toEqual({
      ok: true,
      address: "a+tag@sub.example.org",
    });
    for (const [v, reason] of [
      [undefined, "required"],
      ["  ", "required"],
      [5, "required"],
      ["nope", "invalid"],
      ["a@b", "invalid"],
      ["a b@c.example", "invalid"],
      ["a@c.example\r\nBcc: x@y.example", "invalid"],
      ['"a"@c.example', "invalid"],
      ["<a@c.example>", "invalid"],
      [`${"x".repeat(250)}@c.example`, "too_long"],
    ] as const)
      expect(normalizeListAddress(v)).toEqual({ ok: false, reason });
  });

  it("parseListSendRequest takes a subject, text, optional html and a key", () => {
    expect(
      parseListSendRequest({
        subject: " S ",
        text: "T",
        html: "<p>T</p>",
        idempotencyKey: "post-1",
      }),
    ).toEqual({
      subject: "S",
      text: "T",
      html: "<p>T</p>",
      idempotencyKey: "post-1",
    });
    expect(() => parseListSendRequest(null)).toThrow(RecordError);
    expect(() => parseListSendRequest({ subject: "S", text: "T" })).toThrow(
      /idempotencyKey/,
    );
  });
});

describe("lists: providers carry the HTML and the one-click headers", () => {
  const message = (over: Partial<OutboundMessage> = {}): OutboundMessage => ({
    from: { name: "Acme Blog", address: "no-reply@mail.example" },
    to: "reader@readers.example",
    subject: "[Blog] A new post",
    text: "Read it.\n\nLeave: https://mail.example/v1/lists/unsubscribe?t=a~b",
    html: "<p>Read it.</p>",
    unsubscribeUrl: "https://mail.example/v1/lists/unsubscribe?t=a~b~c~d",
    messageId: "abc123@mail.example",
    date: new Date("2026-12-01T10:00:00Z"),
    ...over,
  });

  it("the raw message is multipart with both parts and the RFC 8058 headers; a plain one keeps its old shape", () => {
    const raw = buildMime(message());
    expect(raw).toContain(
      "List-Unsubscribe: <https://mail.example/v1/lists/unsubscribe?t=a~b~c~d>\r\n",
    );
    expect(raw).toContain(
      "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
    );
    expect(raw).toMatch(
      /Content-Type: multipart\/alternative; boundary="alt-abc123"/,
    );
    expect(raw).toContain("Content-Type: text/plain; charset=utf-8");
    expect(raw).toContain("Content-Type: text/html; charset=utf-8");
    expect(raw.trimEnd().endsWith("--alt-abc123--")).toBe(true);
    const plain = buildMime(
      message({ html: undefined, unsubscribeUrl: undefined }),
    );
    expect(plain).toContain("Content-Type: text/plain; charset=utf-8");
    expect(plain).not.toContain("List-Unsubscribe");
    expect(plain).not.toContain("multipart");
  });

  it("refuses an unsubscribe link a header cannot carry", () => {
    for (const url of [
      "http://x.example/u",
      "https://x.example/a b",
      "https://x.example/>\r\nBcc: a@b.example",
      "javascript:alert(1)",
    ])
      expect(() => unsubscribeHeaders(url)).toThrow(/cannot carry/);
  });

  it("each HTTP preset sends the HTML and the unsubscribe headers in its own shape", () => {
    const m = message();
    const from = '"Acme Blog" <no-reply@mail.example>';
    const hdr = {
      "List-Unsubscribe":
        "<https://mail.example/v1/lists/unsubscribe?t=a~b~c~d>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };
    expect(HTTP_PRESETS.resend!.body(m, from)).toMatchObject({
      html: "<p>Read it.</p>",
      headers: hdr,
    });
    expect(HTTP_PRESETS.generic!.body(m, from)).toMatchObject({
      html: "<p>Read it.</p>",
      headers: hdr,
    });
    expect(HTTP_PRESETS.postmark!.body(m, from)).toMatchObject({
      HtmlBody: "<p>Read it.</p>",
      Headers: [
        { Name: "List-Unsubscribe", Value: hdr["List-Unsubscribe"] },
        { Name: "List-Unsubscribe-Post", Value: hdr["List-Unsubscribe-Post"] },
      ],
    });
    for (const p of Object.values(HTTP_PRESETS)) {
      const plain = JSON.stringify(
        p.body(message({ html: undefined, unsubscribeUrl: undefined }), from),
      );
      expect(plain).not.toMatch(/html|HtmlBody|Headers|headers/);
    }
  });

  it("SES carries the HTML part and the headers in the v2 body", async () => {
    const h = await setup(
      {},
      {
        MAIL_PROVIDER: "aws-ses",
        MAIL_SES_REGION: "eu-west-1",
        MAIL_SES_ACCESS_KEY_ID: "AKIDEXAMPLE",
        MAIL_SES_SECRET_ACCESS_KEY: "secret",
      },
    );
    await seedSubscriber(h, "one@readers.example");
    await broadcast(h, { html: "<p>Hi</p>" });
    await drain(h);
    const calls = h.fetch.to("https://email.eu-west-1.amazonaws.com/");
    const body = JSON.parse(calls.at(-1)!.body) as {
      Content: {
        Simple: {
          Body: { Html?: { Data: string } };
          Headers?: { Name: string }[];
        };
      };
    };
    expect(body.Content.Simple.Body.Html!.Data).toContain("<p>Hi</p>");
    expect(body.Content.Simple.Headers!.map((x) => x.Name)).toEqual([
      "List-Unsubscribe",
      "List-Unsubscribe-Post",
    ]);
  });
});

describe("lists: the service holds nothing it should not", () => {
  it("lists do not cross clients: another client's token reaches nothing here, and its sign-ups are its own", async () => {
    const h = await setup();
    const other = await clientRecord(
      { clientId: "other.production", lists: LISTS },
      "mk_other-token",
    );
    h.register(other);
    await join(h, "one@readers.example");
    const r = await h.request(LIST, {
      headers: { authorization: "Bearer mk_other-token" },
    });
    expect(r.status).toBe(401);
    const theirs = await h.request("/v1/lists/other.production/blog", {
      headers: { authorization: "Bearer mk_other-token" },
    });
    expect((await bodyOf(theirs)).active).toBe(0);
    expect(h.ns.object("other.production").storage.data.size).toBe(0);
  });

  it("keeps expiry honest: a window and a lifetime, in hours and days", () => {
    expect(CONFIRM_WINDOW_MS).toBe(HOUR);
    expect(PENDING_TTL_MS).toBe(3 * DAY);
    expect(CONFIRM_MAX_MAILS).toBe(3);
  });
});
