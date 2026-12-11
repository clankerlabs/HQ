import {
  MissingSecretsError,
  type SecretsProvider,
} from "../providers/secrets/types.js";
import type { InfraDriver } from "./driver.js";
import { decodeSecretName, encodeSecretName } from "./names.js";

/**
 * The store prints a stage's secrets as `NAME=value` lines, so a value that
 * itself holds a newline (an SSH key, a PEM) could not be read back. Such a
 * value — and one that merely LOOKS wrapped — is stored as `b64:<base64>`;
 * every other value is stored as it is.
 */
const WRAPPED = "b64:";

export function wrapValue(value: string): string {
  return /[\r\n]/.test(value) || value.startsWith(WRAPPED)
    ? WRAPPED + Buffer.from(value, "utf8").toString("base64")
    : value;
}

export function unwrapValue(stored: string): string {
  return stored.startsWith(WRAPPED)
    ? Buffer.from(stored.slice(WRAPPED.length), "base64").toString("utf8")
    : stored;
}

/**
 * `secrets.provider: orchestrator` — the host's secrets in the encrypted store
 * kept beside its state (one map per stage). The engine's names are mapped to
 * the store's name rules reversibly (infra/names.ts), so `secrets list` shows
 * the names the spec and the dev-container files use.
 */
export class OrchestratorSecrets implements SecretsProvider {
  readonly kind = "orchestrator" as const;

  constructor(
    private readonly driver: InfraDriver,
    private readonly where: string,
  ) {}

  private async all(): Promise<Record<string, string>> {
    const stored = await this.driver.listSecrets();
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(stored)) {
      const name = decodeSecretName(k);
      if (name !== undefined) out[name] = unwrapValue(v);
    }
    return out;
  }

  async resolve(names: readonly string[]): Promise<Record<string, string>> {
    const held = await this.all();
    const out: Record<string, string> = {};
    const missing: string[] = [];
    for (const n of new Set(names)) {
      const v = held[n];
      if (v === undefined || v === "") missing.push(n);
      else out[n] = v;
    }
    if (missing.length)
      throw new MissingSecretsError(missing.sort(), this.where);
    return out;
  }

  async set(name: string, value: string): Promise<void> {
    await this.driver.setSecret(encodeSecretName(name), wrapValue(value));
  }

  async list(): Promise<string[]> {
    return Object.keys(await this.all()).sort();
  }

  describe(): string {
    return this.where;
  }
}
