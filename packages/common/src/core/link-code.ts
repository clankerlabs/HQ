/**
 * Short human-typable codes, `XXXX-XXXX`: ONE alphabet and ONE parser for every flow that
 * mints one (pairing, invitations, device authorization) and the field that reads them.
 * A code leaves the system through a person (read aloud, pasted with a newline,
 * autocorrected to an em dash) and must come back the same, so every normaliser agrees.
 *
 * Generation needs a CSPRNG and lives server-side; this module owns the alphabet and the
 * parsing, which are the parts that have to match. Zero imports.
 */

/** No I, O, 0 or 1: the characters people confuse never appear. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const CODE_LENGTH = 8;

/** Upper-case, separator-free, capped at CODE_LENGTH: every non-alphanumeric is dropped. */
export function normalizeCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, CODE_LENGTH);
}

/** The dash inserted, for display; never a lookup key. */
export function formatCode(normalized: string): string {
  return normalized.length > 4
    ? `${normalized.slice(0, 4)}-${normalized.slice(4)}`
    : normalized;
}

/** Exactly CODE_LENGTH characters once normalised. */
export function isCompleteCode(raw: string): boolean {
  return normalizeCode(raw).length === CODE_LENGTH;
}

/** A fresh code from `CODE_LENGTH` random bytes (a CSPRNG's: `crypto.getRandomValues`). */
export function codeFromBytes(bytes: ArrayLike<number>): string {
  if (bytes.length < CODE_LENGTH)
    throw new Error(`a code needs ${CODE_LENGTH} random bytes`);
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++)
    out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return out;
}
