import { orchestratorSecretsFor } from "../infra/index.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import { specDirOf } from "../providers/custom.ts";
import { resourceSecretRefs } from "../providers/resources/index.ts";
import {
  AwsSecretsManager,
  defaultSecretsPrefix,
} from "../providers/secrets/aws-secrets-manager.ts";
import { FactorySecrets } from "../providers/secrets/factory-secrets.ts";
import { withTerraformOutputs } from "../providers/secrets/terraform-outputs.ts";
import {
  MissingSecretsError,
  type SecretsProvider,
} from "../providers/secrets/types.ts";
import type { StateBackend } from "../providers/state/types.ts";
import {
  gatewayFieldValue,
  gatewayRefEntries,
} from "../schema/gateway-config.ts";
import { type HostSpec, sshSettings } from "../schema/host.ts";
import { requiredSecrets } from "../schema/preflight.ts";
import { secretName } from "../schema/refs.ts";
import type { HostEngineDeps } from "./deps.ts";

type SecretsDeps = Pick<HostEngineDeps, "env" | "infra" | "fetch"> &
  Partial<Pick<HostEngineDeps, "now" | "log">>;

/** Where every `secret:NAME` of the host comes from: its store, and the Terraform outputs it names. */
export function secretsProvider(
  spec: HostSpec,
  deps: SecretsDeps & Pick<HostEngineDeps, "root">,
  state: StateBackend,
): SecretsProvider {
  const store = secretStoreOf(spec, deps, state);
  return Object.keys(spec.secrets.terraform).length > 0
    ? withTerraformOutputs(store, spec, {
        cwd: specDirOf(spec, deps.root),
        log: deps.log ?? (() => {}),
        env: deps.env,
      })
    : store;
}

/** The store alone: what a move or a transfer of the host's own values reads and writes. */
export function secretStoreOf(
  spec: HostSpec,
  deps: SecretsDeps,
  state: StateBackend,
): SecretsProvider {
  switch (spec.secrets.provider) {
    case "orchestrator":
      return orchestratorSecretsFor(
        state,
        { ...(deps.infra ? { io: deps.infra } : {}) },
        {
          env: deps.env,
          ...(deps.now ? { now: deps.now } : {}),
          ...(deps.log ? { log: deps.log } : {}),
        },
      );
    case "factory-secrets":
      return new FactorySecrets(deps.env);
    case "aws-secrets-manager": {
      const o = spec.secrets.awsSecretsManager!;
      return new AwsSecretsManager({
        region: o.region,
        prefix: o.prefix ?? defaultSecretsPrefix(spec),
        kmsKeyId: o.kmsKeyId,
        // At request time, so a role the state home assumed (`oidc`) is the one in force.
        env: () => ({ ...deps.env, ...state.env() }),
        fetch: deps.fetch,
      });
    }
  }
}

/**
 * Every secret NAME a host operation reads: the preflight list (what the
 * providers need to create things) plus the credentials of the shared
 * backends, because the default Upstash provider needs its API credential
 * at plan time. R2 credentials are NOT here — a bucket is created with the
 * Cloudflare token; the S3 pair is only read by `resources destroy`. An
 * `existing` database's REST pair is not here either: the host program
 * declares nothing for it, so only a container provision reads the pair
 * (`container/secrets.ts` adds it beside the R2 pair).
 */
export function hostSecretNames(spec: HostSpec): string[] {
  const names = requiredSecrets(spec)
    .filter((s) => !s.optional)
    .map((s) => s.name);
  for (const ref of resourceSecretRefs(spec)) {
    const n = secretName(ref);
    if (!names.includes(n)) names.push(n);
  }
  return names;
}

/**
 * The names a host operation reads IF the provider holds them (gateway's
 * OAuth client id, `RequiredSecret.optional`). Resolved best-effort by
 * `resolveOptionalSecrets`; never a MissingSecretsError.
 */
export function optionalHostSecretNames(spec: HostSpec): string[] {
  return requiredSecrets(spec)
    .filter((s) => s.optional)
    .map((s) => s.name);
}

/**
 * `optionalHostSecretNames` without the values the engine alone writes (`GATEWAY_BROKER_SECRET_PREVIOUS`, set
 * and cleared by `secrets rotate --overlap` / `--finish`): the names a PERSON may be asked for or may store,
 * so the inbox, `secrets import`, the setup plan and the varlock schema never offer one.
 */
export function storableOptionalSecretNames(spec: HostSpec): string[] {
  const block = spec.gateway;
  const engineWritten = new Set<string>();
  if (block)
    for (const row of gatewayRefEntries()) {
      if (!row.engineWritten) continue;
      const v = gatewayFieldValue(block, row.field!);
      const ref = typeof v === "string" ? v : row.defaultRef;
      if (ref) engineWritten.add(secretName(ref));
    }
  return optionalHostSecretNames(spec).filter((n) => !engineWritten.has(n));
}

/** The OAuth client `resolveSshTarget` mints the runner's join key with — none for a host with no tailnet. */
function tailnetClientSecretNames(spec: HostSpec): string[] {
  const ts = usesPrivateNetwork(spec) ? spec.access.tailscale : undefined;
  if (!ts) return [];
  return [
    secretName(ts.oauthFrom.clientId),
    secretName(ts.oauthFrom.clientSecret),
  ];
}

/**
 * Everything a verb that only ssh-es to the host must resolve: the root key
 * and, on a tailnet host, the OAuth client that gets the runner onto it.
 * A verb that resolves the key alone reaches a public 22 that `host up`
 * closed (host-diagnostics).
 */
export function sshAccessSecretNames(spec: HostSpec): string[] {
  // A host that is this machine is reached with no key (transport/local.ts).
  if (spec.transport.provider === "local") return [];
  return [
    secretName(sshSettings(spec).privateKey),
    ...tailnetClientSecretNames(spec),
  ];
}

/**
 * Every host secret in ONE read: the required names plus the optional ones
 * the provider holds. The provider names EVERY missing name at once, so
 * the happy path (all present) is one round trip and a missing optional
 * name costs exactly one more, asking only for what it did not list. A
 * missing REQUIRED name is the same MissingSecretsError it always was.
 */
export async function resolveHostSecrets(
  provider: SecretsProvider,
  spec: HostSpec,
  log: (line: string) => void,
): Promise<Record<string, string>> {
  const required = hostSecretNames(spec);
  const optional = [...new Set(optionalHostSecretNames(spec))].filter(
    (n) => !required.includes(n),
  );
  try {
    return await provider.resolve([...required, ...optional]);
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    const missingRequired = e.missing.filter((n) => required.includes(n));
    if (missingRequired.length)
      throw new MissingSecretsError(missingRequired, provider.describe());
    log(
      `optional secret(s) not set in ${provider.describe()}: ${e.missing.join(", ")} — continuing without them`,
    );
    return provider.resolve([
      ...required,
      ...optional.filter((n) => !e.missing.includes(n)),
    ]);
  }
}
