// Alerts with the app closed (src/push), against a real server and a push service on this machine
// that opens each note as a browser does (RFC 8291, written here from the standard with Node's own crypto).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import http from "node:http";
import type { Server } from "node:http";
import { standIn, listen, waitFor } from "@clankerlabs/common/testing";
import { fakeGithub, testServer } from "./helpers.ts";
import { QUIET_MAX_MS } from "../src/push/routes.ts";
import { parseDevice, pushEndpoint } from "../src/push/device.ts";

const APP = "https://app.example.dev";
const b64 = (b: NonSharedBuffer) => Buffer.from(b).toString("base64url");

/** A browser's side of one subscription. */
function browser(origin: string) {
  const dh = createECDH("prime256v1");
  dh.generateKeys();
  const auth = randomBytes(16);
  const endpoint = `${origin}/send/${b64(randomBytes(12))}`;
  return {
    endpoint,
    body: {
      app: APP,
      subscription: {
        endpoint,
        keys: { p256dh: b64(dh.getPublicKey()), auth: b64(auth) },
      },
    },
    open(sealed: Buffer) {
      const salt = sealed.subarray(0, 16);
      const theirs = sealed.subarray(21, 21 + sealed[20]!);
      const ikm = Buffer.from(
        hkdfSync(
          "sha256",
          dh.computeSecret(theirs),
          auth,
          Buffer.concat([
            Buffer.from("WebPush: info\0"),
            dh.getPublicKey(),
            theirs,
          ]),
          32,
        ),
      );
      const key = Buffer.from(
        hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16),
      );
      const nonce = Buffer.from(
        hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12),
      );
      const rest = sealed.subarray(21 + sealed[20]!);
      const d = createDecipheriv("aes-128-gcm", key, nonce);
      d.setAuthTag(rest.subarray(-16));
      const text = Buffer.concat([d.update(rest.subarray(0, -16)), d.final()]);
      assert.equal(text.at(-1), 2, "the last record ends with its delimiter");
      return JSON.parse(text.subarray(0, -1).toString());
    },
  };
}

let gh: Awaited<ReturnType<typeof fakeGithub>>,
  srv: Awaited<ReturnType<typeof testServer>>,
  service: Server | null,
  origin: string;
const notes: {
  path: string;
  body: Buffer;
  headers?: http.IncomingHttpHeaders;
}[] = [];
let answer = 201;
before(async () => {
  service = http.createServer((req, res) => {
    const parts: unknown[] = [];
    req.on("data", (d) => parts.push(d));
    req.on("end", () => {
      notes.push({
        path: req.url!,
        headers: req.headers,
        body: Buffer.concat(parts),
      });
      res.writeHead(answer).end();
    });
  });
  origin = (await listen(standIn(service))).url;
  gh = await fakeGithub({
    users: {
      ghp_ada: { login: "ada", id: 1 },
      ghp_bob: { login: "bob", id: 2 },
    },
  });
  srv = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "ada,bob",
    },
  });
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
  service?.close();
});

const token = async (github_token: string, agent?: string) => {
  const r = await fetch(`${srv.url}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ github_token, ...(agent ? { agent } : {}) }),
  });
  const data = await r.text().then(JSON.parse);
  assert.equal(r.status, 201, JSON.stringify(data));
  return data.token;
};
const call = async (
  tok: unknown,
  method: string,
  path: string,
  body?: unknown,
) => {
  const r = await fetch(`${srv.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${tok}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    status: r.status,
    data: await r
      .text()
      .then(JSON.parse)
      .catch(() => null),
  };
};
const quiet = () => new Promise((r) => setTimeout(r, 400));

test("a question of my agent reaches my phone, sealed for it and signed by this gateway; a device that is gone is forgotten", async () => {
  const ada = await token("ghp_ada");
  const pod = await token("ghp_ada", "pod");
  assert.equal((await call(ada, "POST", "/b", { name: "crew" })).status, 201);
  const { key } = (await call(ada, "GET", "/w/crew/push")).data;
  assert.equal(
    (await call(ada, "GET", "/w/crew/push")).data.key,
    key,
    "one key, kept",
  );
  const phone = browser(origin);
  assert.equal(
    (await call(pod, "POST", "/w/crew/push", phone.body)).status,
    403,
    "an agent has no phone",
  );
  assert.equal(
    (await call(ada, "POST", "/w/crew/push", phone.body)).status,
    201,
  );

  const asked = await call(pod, "POST", "/b/crew/messages", {
    channel: "agents/ada/pod",
    text: "May I run the deploy?",
    labels: { ask: "permission" },
  });
  assert.equal(asked.status, 201, JSON.stringify(asked.data));
  const got = await waitFor(
    () => notes.find((n) => phone.endpoint.endsWith(n.path)),
    { timeoutMs: 5_000, what: "the alert" },
  );
  assert.equal(got.headers!["content-encoding"], "aes128gcm");
  assert.ok(
    !got.body.toString("latin1").includes("agent"),
    "the push service reads nothing",
  );
  const note = phone.open(got.body);
  assert.equal(note.web_push, 8030);
  assert.equal(note.notification.title, "Your agent needs your OK");
  assert.equal(
    note.notification.navigate,
    `${APP}/boards/crew/c/agents/ada/pod?thread=${asked.data.message.id}`,
  );

  const [, jwt = "", k] = /^vapid t=([^,]+), k=(.+)$/.exec(
    got.headers!.authorization!,
  )!;
  assert.equal(k, key);
  const [head, claims, signature] = jwt.split(".");
  const raw = Buffer.from(key, "base64url");
  const pub = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64(raw.subarray(1, 33)),
      y: b64(raw.subarray(33)),
    },
  });
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${head}.${claims}`),
      { key: pub, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    ),
  );
  assert.equal(JSON.parse(Buffer.from(claims, "base64url")).aud, origin);

  // The app was removed from the phone: the service says so once, and nothing is sent there again.
  answer = 410;
  notes.length = 0;
  await call(pod, "POST", "/b/crew/messages", {
    channel: "agents/ada/pod",
    text: "And now?",
    labels: { ask: "permission" },
  });
  await waitFor(() => notes.length === 1, {
    timeoutMs: 5_000,
    what: "the refused alert",
  });
  await quiet();
  answer = 201;
  await call(pod, "POST", "/b/crew/messages", {
    channel: "agents/ada/pod",
    text: "Hello?",
    labels: { ask: "permission" },
  });
  await quiet();
  assert.equal(notes.length, 1);
});

test("a mention reaches a person who can read the channel, and says nothing to one who cannot", async () => {
  const ada = await token("ghp_ada");
  const bob = await token("ghp_bob");
  assert.equal((await call(ada, "POST", "/b", { name: "den" })).status, 201);
  const phone = browser(origin);
  assert.equal(
    (await call(bob, "POST", "/w/den/push", phone.body)).status,
    201,
  );
  notes.length = 0;
  await call(ada, "POST", "/b/den/messages", {
    channel: "team",
    text: "@bob the plan is ready",
  });
  await waitFor(() => notes.length === 1, {
    timeoutMs: 5_000,
    what: "bob's alert",
  });
  assert.deepEqual(
    [
      phone.open(notes[0]!.body).notification.title,
      phone.open(notes[0]!.body).notification.body,
    ],
    ["ada in #team", "@bob the plan is ready"],
  );

  // Everyone's grant no longer covers `secret`: bob cannot read it, so his phone does not tell him of it.
  const changed = await call(ada, "POST", "/b/den/grants/g1/update", {
    can: { team: ["read", "post"] },
    lockMeOut: true,
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  notes.length = 0;
  assert.equal(
    (
      await call(ada, "POST", "/b/den/messages", {
        channel: "secret",
        text: "@bob must not see this",
      })
    ).status,
    201,
  );
  await quiet();
  assert.equal(notes.length, 0);

  assert.equal(
    (await call(bob, "DELETE", "/w/den/push", { endpoint: phone.endpoint }))
      .status,
    200,
  );
  await call(ada, "POST", "/b/den/messages", {
    channel: "team",
    text: "@bob are you there?",
  });
  await quiet();
  assert.equal(notes.length, 0, "a device that was turned off hears nothing");
});

test("quiet holds every alert until its time, then one note says how many came in; ended by hand it says nothing", async () => {
  const ada = await token("ghp_ada");
  const pod = await token("ghp_ada", "pod");
  assert.equal((await call(ada, "POST", "/b", { name: "calm" })).status, 201);
  const phone = browser(origin);
  assert.equal(
    (await call(ada, "POST", "/w/calm/push", phone.body)).status,
    201,
  );
  const ask = () =>
    call(pod, "POST", "/b/calm/messages", {
      channel: "agents/ada/pod",
      text: "May I push?",
      labels: { ask: "permission" },
    });
  const mine = () =>
    notes
      .filter((n) => phone.endpoint.endsWith(n.path))
      .map((n) => phone.open(n.body).notification);
  notes.length = 0;

  for (const bad of [
    Date.now() - 1,
    Date.now() + QUIET_MAX_MS + 60_000,
    "tomorrow",
    undefined,
  ])
    assert.equal(
      (await call(ada, "PUT", "/w/calm/push", { quiet_until: bad })).status,
      400,
      String(bad),
    );
  assert.equal(
    (
      await call(pod, "PUT", "/w/calm/push", {
        quiet_until: Date.now() + 60_000,
      })
    ).status,
    403,
    "an agent quiets nobody",
  );

  // Ended by hand: what comes next arrives again, and nothing is said of what was held.
  assert.equal(
    (
      await call(ada, "PUT", "/w/calm/push", {
        quiet_until: Date.now() + 60_000,
      })
    ).status,
    200,
  );
  assert.equal((await ask()).status, 201);
  await quiet();
  assert.equal(mine().length, 0);
  assert.equal(
    (await call(ada, "PUT", "/w/calm/push", { quiet_until: null })).data
      .quiet_until,
    null,
  );
  await quiet();
  assert.equal(mine().length, 0);
  await ask();
  await waitFor(() => mine().length === 1, {
    timeoutMs: 5_000,
    what: "an alert after the quiet was ended",
  });

  // Its time comes: one note, with the count.
  notes.length = 0;
  const till = Date.now() + 1500;
  await call(ada, "PUT", "/w/calm/push", { quiet_until: till });
  assert.equal((await call(ada, "GET", "/w/calm/push")).data.quiet_until, till);
  await ask();
  await ask();
  await waitFor(() => mine().length > 0, {
    timeoutMs: 5_000,
    what: "the note at the end",
  });
  assert.ok(Date.now() >= till);
  await quiet();
  assert.deepEqual(
    mine().map((n) => [n.title, n.body, n.navigate]),
    [
      [
        "Your quiet time is over",
        "2 alerts came in. Tap to see what needs you.",
        `${APP}/`,
      ],
    ],
  );
  assert.equal((await call(ada, "GET", "/w/calm/push")).data.quiet_until, null);
});

test("only a push service's own address is ever dialled", () => {
  for (const ok of [
    "https://web.push.apple.com/QGx",
    "https://fcm.googleapis.com/fcm/send/x",
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://db5.notify.windows.com/w/?t=x",
  ])
    assert.ok(pushEndpoint(ok), ok);
  const named = new URL("https://fcm.googleapis.com/x");
  named.username = "a";
  for (const no of [
    "http://web.push.apple.com/x",
    "https://push.apple.com.evil.example/x",
    "https://evilpush.apple.com.example/x",
    "https://fcm.googleapis.com:8443/x",
    named.href,
    "https://169.254.169.254/x",
    "http://127.0.0.1:1/x",
    "nonsense",
    null,
  ])
    assert.equal(pushEndpoint(no), null, String(no));
  assert.equal(
    pushEndpoint("http://127.0.0.1:1/x", { local: true }),
    "http://127.0.0.1:1/x",
  );
  const good = browser("https://web.push.apple.com").body;
  assert.ok(parseDevice(good));
  assert.equal(parseDevice({ ...good, app: "javascript:alert(1)" }), null);
  assert.equal(
    parseDevice({
      ...good,
      subscription: {
        ...good.subscription,
        keys: { p256dh: "AA", auth: "AA" },
      },
    }),
    null,
  );
  assert.equal(parseDevice(null), null);
});
