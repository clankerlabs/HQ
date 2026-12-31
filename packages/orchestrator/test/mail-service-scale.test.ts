/**
 * The scale bar (20+ apps): 25 synthetic clients registered as DATA in one
 * service, no code per client. Routing, limits, quotas and webhooks stay per
 * client: one client exhausting its quota, flooding its queue or failing its
 * webhook leaves the other 24 untouched.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { WEBHOOK_HEADERS, webhookCanonical } from "../src/mail/contract.ts";
import {
  seedFrom,
  sha256Hex,
  signingKeyFromSeed,
  verify,
} from "../src/mail/crypto.ts";
import {
  SIGNING_SEED,
  clientRecord,
  bodyOf,
  harness,
  inboundMessage,
} from "./helpers/mail-fakes.ts";

const N = 25;
const apps = Array.from(
  { length: N },
  (_, i) => `app${String(i).padStart(2, "0")}`,
);
const token = (app: string) => `mk_token-${app}`;

const MAXIMA = JSON.stringify({
  submissionsPerIpHour: 100,
  submissionsPerDay: 1000,
  sendsPerDay: 1000,
});

async function fleet() {
  const h = harness({ MAIL_MAXIMA: MAXIMA });
  for (const app of apps)
    h.register(
      await clientRecord(
        {
          clientId: `${app}.production`,
          displayName: `App ${app}`,
          webhook: { url: `https://hooks.${app}.example/mail` },
          limits: {
            submissionsPerDay: 3,
            submissionsPerIpHour: 100,
            sendsPerDay: 2,
          },
        },
        token(app),
      ),
    );
  const submit = (app: string, n: number, ip = "192.0.2.1") =>
    h.post(
      `/v1/forms/${app}.production/demo`,
      { name: "N", email: `p${n}@${app}-co.example` },
      { origin: `https://${app}.example`, "cf-connecting-ip": ip },
    );
  return { h, submit };
}

describe(`${N} clients in one service`, () => {
  it("each client's form, mail and signed webhook land with that client only", async () => {
    const { h, submit } = await fleet();
    for (const app of apps) assert.equal((await submit(app, 1)).status, 202);
    assert.equal(h.outbox.length, N);
    const pub = (await signingKeyFromSeed(await seedFrom(SIGNING_SEED)))
      .publicKey;
    for (const app of apps) {
      const mails = h.outbox.filter((m) => m.to === `team@${app}.example`);
      assert.equal(mails.length, 1);
      assert.equal(mails[0]!.from.name, `App ${app}`);
      assert.equal(mails[0]!.replyTo, `p1@${app}-co.example`);
      const hooks = h.fetch.to(`https://hooks.${app}.example/`);
      assert.equal(hooks.length, 1);
      const body = JSON.parse(hooks[0]!.body);
      assert.equal(body.clientId, `${app}.production`);
      assert.doesNotMatch(
        hooks[0]!.body,
        new RegExp(apps.filter((a) => a !== app).join("|")),
      );
      const ok = await verify(
        pub,
        webhookCanonical(
          hooks[0]!.headers[WEBHOOK_HEADERS.timestamp]!,
          body.deliveryId,
          await sha256Hex(hooks[0]!.body),
        ),
        hooks[0]!.headers[WEBHOOK_HEADERS.signature]!,
      );
      assert.equal(ok, true);
    }
    // One Durable Object per client: no shared counter anywhere.
    assert.deepEqual(
      [...h.ns.objects.keys()].sort(),
      apps.map((a) => `${a}.production`),
    );
  });

  it("one client exhausting its daily quota and its per-address limit leaves every other client open", async () => {
    const { submit } = await fleet();
    const noisy = apps[7]!;
    for (let n = 1; n <= 3; n++)
      assert.equal((await submit(noisy, n)).status, 202);
    for (let n = 4; n <= 10; n++) {
      const r = await submit(noisy, n);
      assert.equal(r.status, 429);
      assert.equal((await bodyOf(r)).error.code, "QUOTA_EXCEEDED");
    }
    // The same address, at every other client: accepted.
    for (const app of apps.filter((a) => a !== noisy))
      assert.equal((await submit(app, 1)).status, 202);

    // A client's own per-address limit does not follow the address elsewhere.
    const strict = harness();
    for (const app of apps)
      strict.register(
        await clientRecord(
          {
            clientId: `${app}.production`,
            limits: { submissionsPerIpHour: 1 },
          },
          token(app),
        ),
      );
    const post = (app: string, n: number) =>
      strict.post(
        `/v1/forms/${app}.production/demo`,
        { name: "N", email: `x${n}@co.example` },
        {
          origin: `https://${app}.example`,
          "cf-connecting-ip": "192.0.2.99",
        },
      );
    assert.equal((await post(apps[0]!, 1)).status, 202);
    assert.equal((await post(apps[0]!, 2)).status, 429);
    for (const app of apps.slice(1))
      assert.equal((await post(app, 1)).status, 202);
  });

  it("send quotas and tokens are per client: a token works for its own client only", async () => {
    const { h } = await fleet();
    const send = (app: string, as: string) =>
      h.post(
        `/v1/send/${app}.production`,
        { to: [`team@${app}.example`], subject: "s", text: "t" },
        {
          authorization: `Bearer ${token(as)}`,
        },
      );
    for (const app of apps) {
      assert.equal((await send(app, app)).status, 200);
      assert.equal(
        (await send(app, apps[(apps.indexOf(app) + 1) % N]!)).status,
        401,
      );
    }
    assert.equal((await send(apps[0]!, apps[0]!)).status, 200);
    assert.equal((await send(apps[0]!, apps[0]!)).status, 429);
    for (const app of apps.slice(1))
      assert.equal((await send(app, app)).status, 200);
  });

  it("one client's failing webhook queues retries in its own object only", async () => {
    const { h, submit } = await fleet();
    const broken = apps[3]!;
    h.fetch.on(
      `https://hooks.${broken}.example/`,
      () => new Response(null, { status: 500 }),
    );
    for (const app of apps) await submit(app, 1);
    for (const app of apps) {
      const { storage } = h.ns.object(`${app}.production`);
      const jobs = [...storage.data.keys()].filter((k) => k.startsWith("job:"));
      assert.equal(jobs.length, app === broken ? 1 : 0);
    }
  });

  it("inbound mail routes to each client's own notify list and webhook by its alias", async () => {
    const { h } = await fleet();
    for (const app of apps) {
      const m = inboundMessage(
        `requests+${app}@in.mail.example`,
        "Subject: hi\r\n\r\nhello",
      );
      await h.service.email(m.message, h.env);
      assert.deepEqual(m.forwarded, [`team@${app}.example`]);
    }
    for (const app of apps) {
      const hooks = h.fetch.to(`https://hooks.${app}.example/`);
      assert.equal(hooks.length, 1);
      assertParts(JSON.parse(hooks[0]!.body), {
        kind: "inbound",
        clientId: `${app}.production`,
        text: "hello",
      });
    }
  });

  it("registry reads stay one per client per 30 seconds however many requests", async () => {
    const { h, submit } = await fleet();
    for (let round = 0; round < 3; round++)
      for (const app of apps) await submit(app, round + 1);
    assert.equal(h.kv.reads, N);
  });
});
