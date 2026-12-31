import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeSecretName, encodeSecretName } from "../../src/infra/names.ts";

describe("secret-name codec", () => {
  const cases: [string, string][] = [
    ["hetznerToken", "ShetznerToken"],
    ["REDIS_URL", "SREDISQ5fURL"],
    ["GH_TOKEN__alice", "SGHQ5fTOKENQ5fQ5falice"],
    ["Quota", "SQQuota"],
    ["a-b.c", "SaQ2dbQ2ec"],
  ];
  for (const [name, stored] of cases)
    it(`${name} <-> ${stored}`, () => {
      assert.equal(encodeSecretName(name), stored);
      assert.equal(decodeSecretName(stored), name);
    });

  it("stores only names the store accepts", () => {
    for (const [name] of cases)
      assert.match(encodeSecretName(name), /^[A-Z][A-Za-z0-9]*$/);
  });

  it("never maps two names onto one stored name", () => {
    const names = ["A_B", "AQ5fB", "A-B", "AQ2dB", "AB", "Q", "QQ", "_", "q"];
    const stored = names.map(encodeSecretName);
    assert.equal(new Set(stored).size, names.length);
    names.forEach((n, i) => assert.equal(decodeSecretName(stored[i]!), n));
  });

  it("refuses an empty or non-ASCII name and ignores names it did not write", () => {
    assert.throws(() => encodeSecretName(""), { message: /empty/ });
    assert.throws(() => encodeSecretName("naïve"), { message: /ASCII/ });
    assert.equal(decodeSecretName("DemoToken"), undefined);
    assert.equal(decodeSecretName("S"), undefined);
    assert.equal(decodeSecretName("SQzz"), undefined);
  });
});
