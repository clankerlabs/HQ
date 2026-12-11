import {
  assertStateAccount,
  tokenAccounts,
  verifyTokenAccount,
} from "../../src/infra/state.js";

const A = "1234567890abcdef1234567890abcdef";
const B = "11111111111111111111111111111111";

describe("assertStateAccount (the account is the trust boundary)", () => {
  it("takes the declared account, the runner's, or both when they agree", () => {
    expect(assertStateAccount("app", A, undefined)).toBe(A);
    expect(assertStateAccount("app", undefined, A)).toBe(A);
    expect(assertStateAccount("app", A, A)).toBe(A);
  });

  it("refuses a config pointing at another account, naming both and the reason", () => {
    let message = "";
    try {
      assertStateAccount("app", A, B);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(A);
    expect(message).toContain(B);
    expect(message).toMatch(/trust boundary/);
  });

  it("refuses an unknown account and a malformed id", () => {
    expect(() => assertStateAccount("app", undefined, undefined)).toThrow(
      /not known/,
    );
    expect(() => assertStateAccount("app", "nope", A)).toThrow(
      /state\.accountId.*not a Cloudflare account id/,
    );
    expect(() => assertStateAccount("app", A, "nope")).toThrow(
      /ORCHESTRATOR_STATE_ACCOUNT/,
    );
  });
});

describe("the token's own accounts", () => {
  const answer = (status: number, ids: string[]): typeof fetch =>
    (async () =>
      new Response(JSON.stringify({ result: ids.map((id) => ({ id })) }), {
        status,
      })) as unknown as typeof fetch;

  it("lists them, and refuses an account the token cannot open", async () => {
    expect(await tokenAccounts("t", answer(200, [A]))).toEqual([A]);
    await expect(verifyTokenAccount("t", A, answer(200, [A]))).resolves.toBe(
      undefined,
    );
    await expect(verifyTokenAccount("t", B, answer(200, [A]))).rejects.toThrow(
      new RegExp(`${B}.*${A}`),
    );
    await expect(tokenAccounts("t", answer(403, []))).rejects.toThrow(/403/);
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
    expect(await tokenAccounts("t", paged)).toEqual(all);
    expect(pages).toEqual([1, 2, 3]);
  });
});
