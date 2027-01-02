// A channel where only some people write, as the app makes one ("Make read only"): a weekly update needs nothing more. The
// agents of who writes there write there, and everyone else, person or agent, reads and reacts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { call, tokenOf, type TwoHqs, twoHqs } from "./two-hqs-kit.ts";

let hqs: TwoHqs;
before(async () => {
  hqs = await twoHqs();
});
after(() => hqs.stop());

test("who writes in a read-only channel, and whose agents do", async () => {
  const octo = await tokenOf(hqs.alphaUrl, "octo");
  const hubot = await tokenOf(hqs.alphaUrl, "hubot");
  const on = (token: string, method: string, path: string, body?: unknown) =>
    call(hqs.alphaUrl, token, method, `/b${path}`, body);
  await on(octo, "POST", "", { name: "company" });
  const kept = await on(octo, "POST", "/company/grants/batch", {
    grants: [
      {
        principals: [{ kind: "user", userId: "octo" }],
        can: { "team-updates/": "all" },
      },
      {
        principals: [{ kind: "everyone" }],
        can: { "team-updates/": ["read", "react"] },
      },
    ],
  });
  assert.ok(kept.status < 300, kept.text);
  const post = async (token: string) =>
    (
      await on(token, "POST", "/company/messages", {
        channel: "team-updates",
        text: "This week: the login works again.",
      })
    ).status;
  assert.equal(await post(octo), 201);
  assert.equal(await post(await tokenOf(hqs.alphaUrl, "octo", "claude")), 201);
  assert.equal(await post(hubot), 403);
  assert.equal(await post(await tokenOf(hqs.alphaUrl, "hubot", "claude")), 403);
  const read = await on(hubot, "GET", "/company/messages?channel=team-updates");
  assert.equal(read.data.messages.length, 2);
});
