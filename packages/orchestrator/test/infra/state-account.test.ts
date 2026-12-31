import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertStateAccount, tokenAccounts } from "../../src/infra/state.ts";

const A = "1234567890abcdef1234567890abcdef";
const B = "11111111111111111111111111111111";

describe("assertStateAccount (the account is the trust boundary)", () => {
  it("takes the declared account, the runner's, or both when they agree", () => {
    assert.equal(assertStateAccount("app", A, undefined), A);
    assert.equal(assertStateAccount("app", undefined, A), A);
    assert.equal(assertStateAccount("app", A, A), A);
  });

  it("refuses a config pointing at another account, naming both and the reason", () => {
    let message = "";
    try {
      assertStateAccount("app", A, B);
    } catch (e) {
      message = (e as Error).message;
    }
    assert.ok(message.includes(A), message);
    assert.ok(message.includes(B), message);
    assert.match(message, /trust boundary/);
  });

  it("refuses an unknown account and a malformed id", () => {
    assert.throws(() => assertStateAccount("app", undefined, undefined), {
      message: /not known/,
    });
    assert.throws(() => assertStateAccount("app", "nope", A), {
      message: /state\.accountId.*not a Cloudflare account id/,
    });
    assert.throws(() => assertStateAccount("app", A, "nope"), {
      message: /ORCHESTRATOR_STATE_ACCOUNT/,
    });
  });
});

describe("the token's own accounts", () => {
  const answer = (status: number, ids: string[]): typeof fetch =>
    (async () =>
      new Response(JSON.stringify({ result: ids.map((id) => ({ id })) }), {
        status,
      })) as unknown as typeof fetch;

  it("lists them, and refuses a token Cloudflare refuses", async () => {
    assert.deepEqual(await tokenAccounts("t", answer(200, [A])), [A]);
    await assert.rejects(tokenAccounts("t", answer(403, [])), {
      message: /403/,
    });
  });

  it("reads every page: a token that opens 120 accounts lists all 120", async () => {
    const all = Array.from({ length: 120 }, (_, i) => `acct${i}`);
    const pages: number[] = [];
    const paged = (async (url: string) => {
      const page = Number(new URL(url).searchParams.get("page"));
      pages.push(page);
      const slice = all.slice((page - 1) * 50, page * 50);
      return new Response(
        JSON.stringify({ result: slice.map((id) => ({ id })) }),
      );
    }) as unknown as typeof fetch;
    assert.deepEqual(await tokenAccounts("t", paged), all);
    assert.deepEqual(pages, [1, 2, 3]);
  });
});
