/**
 * The S3 credential for R2, derived from the Cloudflare token this host already has.
 *
 * WHAT IS NOT TESTED HERE, because it is not built: minting a bucket-scoped API
 * token. No workflow here touches `/user/tokens`, and it would need a Cloudflare
 * scope the host's token is not documented to carry. The derivation below is an
 * existing pattern: the retired `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` pair
 * was built exactly this way by hand.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as crypto from "node:crypto";
import {
  r2CredentialFromToken,
  secretFromTokenValue,
} from "../src/providers/resources/r2-credentials.ts";

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** A fake Cloudflare, recording what it was asked. */
function cloudflare(script: { status?: number; body: unknown }[]): {
  fetch: typeof globalThis.fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  let i = 0;
  const fetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const step = script[Math.min(i, script.length - 1)]!;
    i += 1;
    return {
      ok: (step.status ?? 200) < 400,
      status: step.status ?? 200,
      text: async () => JSON.stringify(step.body),
    };
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("what an R2 S3 credential is", () => {
  it("derives the secret as Cloudflare does: SHA-256 of the token value", () => {
    const value = "v1.0-abcdef";
    assert.equal(
      secretFromTokenValue(value),
      crypto.createHash("sha256").update(value, "utf8").digest("hex"),
    );
    assert.match(secretFromTokenValue(value), /^[0-9a-f]{64}$/);
  });
});

describe("deriving the pair from this deployment's token", () => {
  it("is the token's own id and the SHA-256 of its value", async () => {
    const { fetch, calls } = cloudflare([
      { body: { success: true, result: { id: "the-tokens-own-id" } } },
    ]);
    const cred = await r2CredentialFromToken({
      apiToken: "cf-token",
      accountId: "acc",
      fetch: fetch as never,
    });
    assert.deepEqual(cred, {
      accessKeyId: "the-tokens-own-id",
      secretAccessKey: secretFromTokenValue("cf-token"),
      // The honest half. A working credential with the wrong blast radius looks
      // exactly like a right one, so the caller is handed the fact rather than
      // left to discover it.
      scoped: false,
    });
    assert.ok(calls[0]!.url.includes("/user/tokens/verify"));
    assert.equal(calls[0]!.headers.authorization, "Bearer cf-token");
  });

  it("never puts the token in a URL", async () => {
    // It is a bearer credential; a URL is logged, proxied and kept.
    const { fetch, calls } = cloudflare([
      { body: { success: true, result: { id: "id" } } },
    ]);
    await r2CredentialFromToken({
      apiToken: "cf-token",
      accountId: "acc",
      fetch: fetch as never,
    });
    assert.ok(!calls[0]!.url.includes("cf-token"));
  });

  it("retries the read, since it changes nothing", async () => {
    // A blip here would otherwise strand a converge on a credential it could have
    // had — and the call is idempotent, so retrying costs nothing.
    let n = 0;
    const fetch = (async () => {
      n += 1;
      if (n < 3) throw new Error("transient");
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ success: true, result: { id: "late" } }),
      };
    }) as unknown as typeof globalThis.fetch;
    const cred = await r2CredentialFromToken({
      apiToken: "cf-token",
      accountId: "acc",
      fetch: fetch as never,
    });
    assert.equal(cred.accessKeyId, "late");
    assert.equal(n, 3);
  });

  it("asks at the account too: an account-owned token is refused at the person's address", async () => {
    const { fetch, calls } = cloudflare([
      { status: 401, body: { success: false, errors: [] } },
      { body: { success: true, result: { id: "account-token-id" } } },
    ]);
    const cred = await r2CredentialFromToken({
      apiToken: "cf-token",
      accountId: "acc",
      fetch: fetch as never,
    });
    assert.equal(cred.accessKeyId, "account-token-id");
    assert.deepEqual(
      calls.map((c) => c.url.split("/v4/")[1]),
      ["user/tokens/verify", "accounts/acc/tokens/verify"],
    );
  });

  it("names what to check when neither address knows the token", async () => {
    const { fetch } = cloudflare([
      {
        status: 403,
        body: {
          success: false,
          errors: [{ code: 9109, message: "Unauthorized" }],
        },
      },
    ]);
    await assert.rejects(
      r2CredentialFromToken({
        apiToken: "cf-token",
        accountId: "acc",
        fetch: fetch as never,
      }),
      { message: /9109: Unauthorized.*active and belongs to the account acc/s },
    );
  });

  it("turns a non-JSON body into a named failure carrying the status", async () => {
    const { fetch } = cloudflare([
      { status: 502, body: "<html>bad gateway</html>" },
    ]);
    await assert.rejects(
      r2CredentialFromToken({
        apiToken: "cf-token",
        accountId: "acc",
        fetch: fetch as never,
      }),
      { message: /502/ },
    );
  });
});
