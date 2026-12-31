import { generateKeyPairSync, randomBytes } from "node:crypto";
import { ActionNeededError } from "../shared/action-needed.ts";
import { FLEET_FILE } from "../fleet/fleet-file.ts";
import { sharedMasker } from "../providers/secrets/mask.ts";
import {
  MissingSecretsError,
  type SecretMeta,
  type SecretsProvider,
} from "../providers/secrets/types.ts";
import {
  gatewayFieldValue,
  gatewayRefEntriesFor,
} from "../schema/gateway-config.ts";
import type { HostSpec } from "../schema/host.ts";
import { requiredSecrets } from "../schema/preflight.ts";
import { secretName } from "../schema/refs.ts";
import {
  brokerRotationEffects,
  type BrokerRotationEvent,
  brokerRotationRefusal,
  brokerRotationStateOf,
} from "./broker-rotation-lifecycle.ts";
import type { HostEngineDeps } from "./deps.ts";
import { openState } from "./state.ts";
import { secretsProvider } from "./secrets.ts";

export async function secretsSet(
  spec: HostSpec,
  name: string,
  value: string,
  deps: HostEngineDeps,
  /** The verb that stores it, for the record of when and by what (`infra/secret-meta.ts`). */
  source = "secrets set",
): Promise<void> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    throw new Error(`secret name \`${name}\` is not an identifier`);
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  if (!provider.set)
    throw new Error(
      `secrets.provider ${provider.kind} has no write path: ${provider.describe()} is edited where it lives`,
    );
  await provider.set(name, value, source);
  deps.log(`secret ${name} set in ${provider.describe()}`);
}

/**
 * `orchestrator secrets remove NAME --host <id>`: one stored secret deleted for good. Refused while the
 * host spec names it (the next `host up` would stop for it), and until the caller typed `remove <NAME>`.
 */
export async function secretsRemove(
  spec: HostSpec,
  name: string,
  confirm: string | undefined,
  deps: HostEngineDeps,
): Promise<void> {
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  if (!provider.remove)
    throw new Error(
      `secrets.provider ${provider.kind} has no write path: ${provider.describe()} is edited where it lives`,
    );
  if (!(await provider.list()).includes(name))
    throw new ActionNeededError(
      `secret ${name} is not in ${provider.describe()}; \`hq secrets list --host ${spec.id}\` prints the names`,
    );
  const reader = requiredSecrets(spec).find((s) => s.name === name);
  if (reader)
    throw new ActionNeededError(
      `secret ${name} is still named by the host spec (${reader.why}); take it out of .hq/hosts/${spec.id}.yml first`,
    );
  if (confirm?.trim() !== `remove ${name}`)
    throw new ActionNeededError(
      `nothing removed: ${name} would be deleted from ${provider.describe()} for good. A repository's dev-container file may still name it under env.secrets, and its pods then stop at the next provision. To delete it, add --confirm "remove ${name}"`,
    );
  await provider.remove(name);
  if ((await provider.list()).includes(name))
    throw new Error(`secret ${name} is still in ${provider.describe()}`);
  deps.log(`secret ${name} removed from ${provider.describe()}`);
}

/**
 * `orchestrator secrets list --host <id>`: the NAMES the host's secrets provider
 * holds, sorted — never a value. What an operator reads to see which
 * developers' per-developer secrets (`NAME__LOGIN`) are seeded.
 */
export async function secretsList(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<string[]> {
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  return provider.list();
}

/**
 * `secrets list --stale|--json`: the record of each stored value (infra/secret-meta.ts), by name. `undefined`
 * where the provider keeps none (every name then reads as unknown age). Never a value.
 */
export async function secretsMeta(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<Record<string, SecretMeta> | undefined> {
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  return provider.meta ? provider.meta() : undefined;
}

/** What a rotation did: never the value, only where it went and what follows. */
export interface RotateResult {
  /** The gateway env name the secret feeds (`GATEWAY_BROKER_SECRET`). */
  env: string;
  /** The name the secrets provider stores it under. */
  name: string;
  /** What the rotation invalidates until the operator acts (from the table). */
  impact: string;
  /** The converge that publishes the new value. */
  converge: string;
  /**
   * What the rotation did to the previous key (broker secret only): `kept` (`--overlap`: the old value is now
   * the previous key), `cleared` (`--finish`, or a plain rotation that ended an open overlap), `none` (no
   * overlap was open, so there was nothing to clear). Absent for any other secret.
   */
  previous?: "kept" | "cleared" | "none";
}

/**
 * `orchestrator secrets rotate <NAME> --host <id>`: mint a fresh value for a
 * gateway secret the factory may mint (a random 32-byte hex string), write it
 * through the provider's `set` (the value travels on the provider's stdin,
 * never argv) and say which converge publishes it. The value is never printed
 * or logged.
 *
 * `<NAME>` is the gateway env name (`GATEWAY_BROKER_SECRET`) or the name
 * the host's secrets provider stores it under. A secret the factory cannot
 * mint — a value issued elsewhere (the GitHub App key) — is refused with the
 * place it is rotated. `GATEWAY_BROKER_SECRET` invalidates every pod's
 * capability, so it needs `yes`, unless it is rotated WITH an overlap:
 *
 *   `overlap`  the old value is stored as the previous key FIRST (`GATEWAY_BROKER_SECRET_PREVIOUS`), then the
 *              new secret: gateway verifies under both until `finish`, so nothing is cut off
 *   `finish`   clears the previous key; the secret is untouched
 *
 * A plain rotation clears an open overlap's previous key before it writes the new secret
 * (host/broker-rotation-lifecycle.ts decides every pair). The store cannot delete a value through the
 * provider seam and takes no empty one, so a cleared previous key is set equal to the secret, which every
 * reader treats as absent.
 */
export async function secretsRotate(
  spec: HostSpec,
  name: string,
  opts: {
    yes?: boolean;
    source?: string;
    overlap?: boolean;
    finish?: boolean;
  },
  deps: HostEngineDeps,
): Promise<RotateResult> {
  if (opts.overlap && opts.finish)
    throw new Error(
      "secrets rotate: --overlap and --finish are separate steps, give one",
    );
  if (!spec.gateway)
    throw new Error(
      `host ${spec.id}: no gateway block, so there is no gateway secret to rotate`,
    );
  const block = spec.gateway;
  // Every stack-config ref, so an id that is not a credential still gets
  // the place it is changed at rather than "not a secret".
  const rows = gatewayRefEntriesFor(block);
  const refOf = (r: (typeof rows)[number]): string | undefined => {
    const v = gatewayFieldValue(block, r.field!);
    return typeof v === "string" ? secretName(v) : undefined;
  };
  const row = rows.find((r) => r.env === name || refOf(r) === name);
  if (!row) {
    throw new Error(
      `secrets rotate: \`${name}\` is not a gateway secret of host ${spec.id} (rotatable: ${rows
        .filter((r) => r.mint)
        .map((r) => r.env)
        .join(", ")})`,
    );
  }
  if (row.engineWritten) {
    throw new Error(
      `secrets rotate: ${row.env} is written by \`secrets rotate GATEWAY_BROKER_SECRET --host ${spec.id} --overlap\` and removed by \`--finish\`; it is not rotated by name`,
    );
  }
  if (!row.mint) {
    throw new Error(
      `secrets rotate: ${row.env} is issued elsewhere, so the factory cannot mint it. Rotate it at ${row.rotateAt ?? "its issuer"}`,
    );
  }
  const provided = refOf(row);
  if (!provided) {
    throw new Error(
      `secrets rotate: host ${spec.id}'s gateway block does not declare ${row.field} (${row.env} is unset there); declare it first`,
    );
  }
  const source = opts.source ?? "secrets rotate";
  const converge = `hq host converge --host ${spec.id} --fleet <${FLEET_FILE}>`;
  if (row.env !== BROKER_SECRET_ENV) {
    if (opts.overlap || opts.finish)
      throw new Error(
        `secrets rotate: --overlap and --finish are for ${BROKER_SECRET_ENV} only (the one secret gateway verifies under two keys); ${row.env} has no previous key`,
      );
    if (row.rotateImpact && !opts.yes) {
      throw new Error(
        `secrets rotate: rotating ${row.env} ${row.rotateImpact}. Re-run with --yes to do it`,
      );
    }
    const value = mintValue(row.mint);
    sharedMasker.add([value]);
    await secretsSet(spec, provided, value, deps, source);
    return {
      env: row.env,
      name: provided,
      impact: row.rotateImpact ?? "",
      converge,
    };
  }

  // The broker secret: its state is what the store holds (a previous key that differs from the secret).
  const event: BrokerRotationEvent = opts.overlap
    ? "overlap"
    : opts.finish
      ? "finish"
      : "plain";
  // Asked before the store is read: a refusal touches nothing.
  if (event === "plain" && row.rotateImpact && !opts.yes) {
    throw new Error(
      `secrets rotate: rotating ${row.env} ${row.rotateImpact}. Re-run with --yes to do it, or with --overlap to keep what is signed under the old value working until --finish`,
    );
  }
  const previousName = secretName(
    gatewayFieldValue(block, "brokerSecretPreviousFrom") as string,
  );
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const held = await readStoredValues(provider, [provided, previousName]);
  const state = brokerRotationStateOf(held[previousName], held[provided]);
  const refusal = brokerRotationRefusal(state, event);
  if (refusal)
    throw new Error(
      `secrets rotate: ${row.env} on host ${spec.id}: ${refusal}`,
    );
  if (event === "overlap" && held[provided] === undefined)
    throw new Error(
      `secrets rotate: ${row.env} is not stored on host ${spec.id} yet, so there is no old value to keep: mint it without --overlap`,
    );
  sharedMasker.add(Object.values(held));
  const effects = brokerRotationEffects(state, event);
  let previous: RotateResult["previous"] = effects.includes("clear-previous")
    ? "cleared"
    : "none";
  // Intent first: the old value is stored as the previous key before the secret is replaced. A previous key
  // is ended by setting it EQUAL to the secret (no store takes an empty value: AWS refuses one), which every
  // reader takes as no overlap; that is written after the secret, or the old previous key would stay.
  if (effects.includes("write-previous"))
    await secretsSet(spec, previousName, held[provided]!, deps, source);
  let current = held[provided]!;
  if (event !== "finish") {
    current = mintValue(row.mint);
    sharedMasker.add([current]);
    await secretsSet(spec, provided, current, deps, source);
  }
  if (effects.includes("clear-previous"))
    await secretsSet(spec, previousName, current, deps, source);
  if (effects.includes("write-previous")) previous = "kept";
  return {
    env: row.env,
    name: provided,
    impact: event === "overlap" ? "" : (row.rotateImpact ?? ""),
    converge,
    previous,
  };
}

/** The gateway env name of the one secret that has a previous key. */
const BROKER_SECRET_ENV = "GATEWAY_BROKER_SECRET";

/** The stored values of these names that the provider holds and that are not empty (a missing name is absent from the answer). */
async function readStoredValues(
  provider: SecretsProvider,
  names: readonly string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const n of names) {
    try {
      Object.assign(out, await provider.resolve([n]));
    } catch (e) {
      if (!(e instanceof MissingSecretsError)) throw e;
    }
  }
  return out;
}

/**
 * A fresh value of the kind a row mints: `hex32`, 32 random bytes as hex; `ed25519`, a private key as
 * a PKCS#8 PEM (the gateway's identity among its peers: its public half is what they pin). Never logged.
 */
function mintValue(kind: "hex32" | "ed25519"): string {
  if (kind === "hex32") return randomBytes(32).toString("hex");
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

/**
 * Mint every gateway secret the engine generates (the broker key) that the
 * store does not hold yet; one the store holds is left alone, so running this
 * again never rotates a live key. Returns the stored names it wrote.
 */
export async function mintMissingGatewaySecrets(
  spec: HostSpec,
  deps: HostEngineDeps,
  /** Only these rows, and the verb that asks. */
  opts: { only?: readonly string[]; source?: string } = {},
): Promise<string[]> {
  const block = spec.gateway;
  if (!block || block.remote) return [];
  const held = new Set(await secretsList(spec, deps));
  const minted: string[] = [];
  for (const row of gatewayRefEntriesFor(block)) {
    if (!row.mint || (opts.only && !opts.only.includes(row.env))) continue;
    // Every node of a cluster signs as one gateway with ONE key: a node that minted its own would be
    // a second identity the peers never pinned. The shared value is stored on each host, not minted.
    if (row.env === "GATEWAY_IDENTITY_KEY" && block.cluster !== undefined)
      continue;
    const v = gatewayFieldValue(block, row.field!);
    if (typeof v !== "string") continue;
    const name = secretName(v);
    if (held.has(name)) continue;
    await secretsRotate(
      spec,
      row.env,
      { yes: true, source: opts.source ?? "secrets import --mint" },
      deps,
    );
    minted.push(name);
  }
  return minted;
}

/**
 * The two secrets a tools server needs (`gateway.tools`) are the engine's own to make: nobody outside the
 * host has a use for them, so `host up` and `host converge` mint the ones the store does not hold and
 * nobody runs a command for it. A name the store holds is never touched.
 */
export async function mintToolsSecrets(
  spec: HostSpec,
  deps: HostEngineDeps,
  verb: string,
): Promise<void> {
  if (!spec.gateway?.tools) return;
  await mintMissingGatewaySecrets(spec, deps, {
    only: ["GATEWAY_TOOLS_SECRET", "GATEWAY_CONNECT_KEY"],
    source: verb,
  });
}
