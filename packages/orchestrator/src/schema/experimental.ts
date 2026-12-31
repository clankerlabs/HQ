/**
 * The label the schema's descriptions carry for a key that has never run on real infrastructure.
 *
 * Experimental means built and tested under mocks only. The list of keys that carry it is the
 * README's table ("What has run on real infrastructure"); a label comes off with the live run that
 * proves the key. `orchestrator validate` prints a note for each one a spec uses (`src/validate/experimental.ts`),
 * and `docs/known-limits.md` says what the label means.
 */
export const EXPERIMENTAL_BASIS =
  "built and tested under mocks only, not yet run on real infrastructure";

/**
 * A description with the label appended: about the whole key, or, given `subject`, about one value of it
 * (`` `existing` is experimental: ... ``).
 */
export function experimental(description: string, subject?: string): string {
  return `${description} ${
    subject
      ? `${subject} is experimental: ${EXPERIMENTAL_BASIS}.`
      : `Experimental: ${EXPERIMENTAL_BASIS}.`
  }`;
}

/**
 * The provider values of each capability that carry the label, as data: the schema's descriptions say the
 * same words, and `orchestrator validate` tests membership here instead of comparing a provider with a name.
 */
export const EXPERIMENTAL_PROVIDERS = {
  machine: new Set<string>(["existing", "exec"]),
  transport: new Set<string>(["local"]),
  access: new Set<string>([]),
  ingress: new Set<string>(["caddy-direct", "tailnet"]),
  secrets: new Set<string>(["aws-secrets-manager"]),
} as const;
