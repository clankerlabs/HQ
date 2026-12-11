import { pickResolved, type SecretsProvider } from "./types.js";

/** The environment variable the reusable workflow forwards its ONE secret into. */
const FACTORY_SECRETS_ENV = "FACTORY_SECRETS";

/**
 * `secrets.provider: factory-secrets` — a JSON `name → value` map in the
 * `FACTORY_SECRETS` environment variable. A `workflow_call` has no
 * open-ended secrets map, so a caller repo passes ONE secret holding all
 * the names the host and manifest ask for.
 *
 * No `set`: the map is a GitHub Actions secret and the owner edits it in
 * the repository settings; the engine writing back to it would need a
 * token that can write repo secrets, which no factory run holds.
 */
export class FactorySecrets implements SecretsProvider {
  readonly kind = "factory-secrets" as const;
  private readonly map: Record<string, unknown>;

  constructor(env: NodeJS.ProcessEnv) {
    const raw = env[FACTORY_SECRETS_ENV];
    if (!raw)
      throw new Error(
        `secrets.provider is factory-secrets but ${FACTORY_SECRETS_ENV} is not set (pass the caller's JSON secret map)`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(
        `${FACTORY_SECRETS_ENV} is not valid JSON (${(e as Error).message})`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error(
        `${FACTORY_SECRETS_ENV} must be a JSON object of name → value`,
      );
    this.map = parsed as Record<string, unknown>;
  }

  async resolve(names: readonly string[]): Promise<Record<string, string>> {
    return pickResolved(this.map, names, `the ${FACTORY_SECRETS_ENV} map`);
  }

  async list(): Promise<string[]> {
    return Object.keys(this.map).sort();
  }

  describe(): string {
    return `the ${FACTORY_SECRETS_ENV} JSON map (${Object.keys(this.map).length} names)`;
  }
}
