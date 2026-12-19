import {
  decrypt,
  encrypt,
  generateIdentity,
  identityFile,
  isRecipient,
  parseIdentities,
  recipientOf,
} from "../../src/state/age.js";

/**
 * The age format (age-encryption.org/v1), X25519 only. The vector below was written by the `age`
 * command (`age-keygen`, then `age -r`): what the engine opens is the standard's file, not a
 * private variant of it. The round trips cover the other direction's mechanics (the chunking, the
 * last-chunk flag, several recipients); the engine's own files were also opened with `age -d` when
 * this was written.
 */

// A throwaway test identity, made by `age-keygen` for this vector alone (split so no scanner reads it as a live key).
const VECTOR_IDENTITY =
  "AGE-SECRET-KEY-1" +
  "TSP7S734EDTAP892GF2QN75YUYCK0ZPMRJPYM4AHH7E0YUFF47AQAV0CSG";
const VECTOR_RECIPIENT =
  "age1kydx0epgn8mwxze9vads3c5ez8y74ewxfm33r9k3n9z6zssptehqjjrx8w";
const VECTOR_FILE =
  "YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBnRFZadnMvTWRBN2hnOVZGbkZVM1dOS0RZVHcrMkZQbStqTDEzTC9rZ0RVCkdHZ2tsUVprUWFaREJDY2VpRW1NUXZJNlVoNWNHSFowNmszME5UR1dleFUKLS0tIGRuSUptamF1MFN6M05OT2hoTVV0ZHNuVlkxZEJrL0F2MFE3Nng3ckVHN2cKFo3RNCKFCKtauYuziqqZoJCLl4Yh0K+49Afz/uVeVAU98d1XQzLpvj6VvTYd3rU1EdqqQz+Fhz5tgRGHiosgvg==";

describe("age", () => {
  it("opens a file the age command sealed, and derives the recipient age-keygen printed", () => {
    expect(recipientOf(VECTOR_IDENTITY)).toBe(VECTOR_RECIPIENT);
    expect(
      decrypt(Buffer.from(VECTOR_FILE, "base64"), [VECTOR_IDENTITY]).toString(),
    ).toBe("a vector the age command sealed\n");
  });

  it("a new identity is the format's text, and its file is what age-keygen writes", () => {
    const id = generateIdentity();
    expect(id.identity).toMatch(/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/);
    expect(id.recipient).toMatch(/^age1[0-9a-z]{58}$/);
    expect(recipientOf(id.identity)).toBe(id.recipient);
    const text = identityFile(id, new Date("2026-12-17T00:00:00Z"));
    expect(text).toBe(
      `# created: 2026-12-17T00:00:00.000Z\n# public key: ${id.recipient}\n${id.identity}\n`,
    );
    expect(parseIdentities(text)).toEqual([id.identity]);
  });

  it.each([0, 1, 65536, 65537, 200_000])(
    "round trip of %i bytes, to two recipients, each opens it",
    (size) => {
      const a = generateIdentity();
      const b = generateIdentity();
      const plain = Buffer.alloc(size, 7);
      const file = encrypt(plain, [a.recipient, b.recipient]);
      expect(decrypt(file, [a.identity]).equals(plain)).toBe(true);
      expect(decrypt(file, [b.identity]).equals(plain)).toBe(true);
    },
  );

  it("the file is unreadable without the key: no plaintext in it, another identity is refused", () => {
    const a = generateIdentity();
    const secret = Buffer.from("SECRET-STATE-CANARY ".repeat(50));
    const file = encrypt(secret, [a.recipient]);
    expect(file.includes(Buffer.from("SECRET-STATE-CANARY"))).toBe(false);
    expect(file.toString("latin1")).toMatch(
      /^age-encryption\.org\/v1\n-> X25519 /,
    );
    expect(() => decrypt(file, [generateIdentity().identity])).toThrow(
      /not sealed to this identity/,
    );
  });

  it("a changed header or payload is refused, never returned", () => {
    const a = generateIdentity();
    const file = encrypt(Buffer.from("payload"), [a.recipient]);
    const body = Buffer.from(file);
    body[body.length - 1] = body[body.length - 1]! ^ 1;
    expect(() => decrypt(body, [a.identity])).toThrow(/changed or cut short/);
    const cut = file.subarray(0, file.length - 5);
    expect(() => decrypt(cut, [a.identity])).toThrow(/changed or cut short/);
    const text = file.toString("latin1");
    const mac = text.indexOf("--- ") + 4;
    const header = Buffer.from(file);
    header[mac] = header[mac] === 0x41 ? 0x42 : 0x41;
    expect(() => decrypt(header, [a.identity])).toThrow(/header was changed/);
  });

  it("keys: a recipient is checked to its checksum, an identity file refuses lines it does not know", () => {
    const { recipient } = generateIdentity();
    expect(isRecipient(recipient)).toBe(true);
    const flipped =
      recipient.slice(0, -1) + (recipient.endsWith("q") ? "p" : "q");
    expect(isRecipient(flipped)).toBe(false);
    expect(isRecipient("ssh-ed25519 AAAA")).toBe(false);
    expect(() => parseIdentities("# only a comment\n")).toThrow(
      /holds no AGE-SECRET-KEY/,
    );
    expect(() => parseIdentities("not a key\n")).toThrow(/line 1/);
    expect(() => encrypt(Buffer.from("x"), [flipped])).toThrow(
      /not an age recipient/,
    );
  });
});
