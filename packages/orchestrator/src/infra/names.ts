/**
 * The orchestrator secret store accepts only names that start with a capital
 * letter and hold letters and digits (`[A-Z][A-Za-z0-9]*`), while the engine's
 * names are whatever a host spec or a dev-container file declares:
 * `hetznerToken`, `REDIS_URL`, the per-developer `NAME__<login>`
 * (egress.ts `perDeveloperSecretName`). This codec maps one onto the other
 * REVERSIBLY, so `orchestrator secrets list` shows the engine's own names and
 * two engine names can never land on one stored name:
 *
 *   - every stored name starts with `S` (the capital the store wants);
 *   - letters and digits are kept, except `Q`, written `QQ`;
 *   - any other character is `Q` + its two lowercase hex digits
 *     (`_` → `Q5f`, `-` → `Q2d`, `.` → `Q2e`).
 *
 * `hetznerToken` → `ShetznerToken`; `REDIS_URL` → `SREDISQ5fURL`;
 * `GH_TOKEN__alice` → `SGHQ5fTOKENQ5fQ5falice`.
 */
const STORE_NAME = /^S[A-Za-z0-9]*$/;

export function encodeSecretName(name: string): string {
  if (!name) throw new Error("a secret name cannot be empty");
  let out = "S";
  for (const ch of name) {
    const code = ch.codePointAt(0)!;
    if (code > 0x7f)
      throw new Error(
        `secret name \`${name}\` holds a non-ASCII character; names are ASCII`,
      );
    if (ch === "Q") out += "QQ";
    else if (/[A-Za-z0-9]/.test(ch)) out += ch;
    else out += `Q${code.toString(16).padStart(2, "0")}`;
  }
  return out;
}

/** The engine name behind a stored name, or undefined for a name this codec did not write. */
export function decodeSecretName(stored: string): string | undefined {
  if (!STORE_NAME.test(stored)) return undefined;
  let out = "";
  for (let i = 1; i < stored.length; i++) {
    const ch = stored[i]!;
    if (ch !== "Q") {
      out += ch;
      continue;
    }
    const next = stored[i + 1];
    if (next === "Q") {
      out += "Q";
      i += 1;
      continue;
    }
    const hex = stored.slice(i + 1, i + 3);
    if (!/^[0-9a-f]{2}$/.test(hex)) return undefined;
    out += String.fromCharCode(parseInt(hex, 16));
    i += 2;
  }
  return out === "" ? undefined : out;
}
