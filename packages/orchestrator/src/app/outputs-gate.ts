import { OUTPUT_ALLOW_LIST } from "../host/program.ts";

/**
 * The `no-secret-outputs` GATE, as a pure check over a stack's outputs
 * document. Two readers share it so they cannot
 * disagree on what "clean" means:
 *
 *   - the host engine, right after `stack.up()` (`assertOutputKeys` in
 *     host/stack.ts) — the engine refusing its own result;
 *   - the reusable workflow, which reads the state itself AFTER the verb
 *     (`scripts/no-secret-outputs.ts`) — an independent reader of the same
 *     state, so an engine that quietly grew an output could not pass its own
 *     check and slip through.
 *
 * The state read without decrypting renders every secret
 * value as the literal string `[secret]`, which is the second thing this
 * refuses: a key on the allow-list whose value became a secret is the
 * outputs-as-vault pattern one edit away.
 */
export const SECRET_PLACEHOLDER = "[secret]";

export interface OutputsVerdict {
  ok: boolean;
  /** Keys outside `OUTPUT_ALLOW_LIST`. */
  extra: string[];
  /** Keys whose value is (or contains) a secret placeholder. */
  secret: string[];
}

function holdsPlaceholder(value: unknown): boolean {
  if (typeof value === "string") return value === SECRET_PLACEHOLDER;
  if (Array.isArray(value)) return value.some(holdsPlaceholder);
  if (value && typeof value === "object")
    return Object.values(value as Record<string, unknown>).some(
      holdsPlaceholder,
    );
  return false;
}

export function checkStackOutputs(
  outputs: Record<string, unknown>,
): OutputsVerdict {
  const extra = Object.keys(outputs).filter(
    (k) => !(OUTPUT_ALLOW_LIST as readonly string[]).includes(k),
  );
  const secret = Object.entries(outputs)
    .filter(([, v]) => holdsPlaceholder(v))
    .map(([k]) => k);
  return { ok: extra.length === 0 && secret.length === 0, extra, secret };
}

/** One line naming the refusal, or `undefined` when the verdict is clean. */
export function describeVerdict(v: OutputsVerdict): string | undefined {
  if (v.ok) return undefined;
  const parts: string[] = [];
  if (v.extra.length)
    parts.push(
      `outputs outside the allow-list: ${v.extra.join(", ")} (allowed: ${OUTPUT_ALLOW_LIST.join(", ")})`,
    );
  if (v.secret.length)
    parts.push(
      `secret outputs (rendered as ${SECRET_PLACEHOLDER}): ${v.secret.join(", ")}`,
    );
  return parts.join("; ");
}
