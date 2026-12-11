import { decodeSecretName, encodeSecretName } from "../../src/infra/names.js";

describe("secret-name codec", () => {
  const cases: [string, string][] = [
    ["hetznerToken", "ShetznerToken"],
    ["REDIS_URL", "SREDISQ5fURL"],
    ["GH_TOKEN__alice", "SGHQ5fTOKENQ5fQ5falice"],
    ["Quota", "SQQuota"],
    ["a-b.c", "SaQ2dbQ2ec"],
  ];
  it.each(cases)("%s <-> %s", (name, stored) => {
    expect(encodeSecretName(name)).toBe(stored);
    expect(decodeSecretName(stored)).toBe(name);
  });

  it("stores only names the store accepts", () => {
    for (const [name] of cases)
      expect(encodeSecretName(name)).toMatch(/^[A-Z][A-Za-z0-9]*$/);
  });

  it("never maps two names onto one stored name", () => {
    const names = ["A_B", "AQ5fB", "A-B", "AQ2dB", "AB", "Q", "QQ", "_", "q"];
    const stored = names.map(encodeSecretName);
    expect(new Set(stored).size).toBe(names.length);
    names.forEach((n, i) => expect(decodeSecretName(stored[i]!)).toBe(n));
  });

  it("refuses an empty or non-ASCII name and ignores names it did not write", () => {
    expect(() => encodeSecretName("")).toThrow(/empty/);
    expect(() => encodeSecretName("naïve")).toThrow(/ASCII/);
    expect(decodeSecretName("DemoToken")).toBeUndefined();
    expect(decodeSecretName("S")).toBeUndefined();
    expect(decodeSecretName("SQzz")).toBeUndefined();
  });
});
