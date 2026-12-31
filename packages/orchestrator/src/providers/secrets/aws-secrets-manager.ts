import type { HostSpec } from "../../schema/host.ts";
import type { FetchLike } from "../ingress/cloudflare-tunnel.ts";
import { signV4, type SigV4Credentials } from "./aws-sigv4.ts";
import {
  MissingSecretsError,
  maskInCi,
  type SecretsProvider,
} from "./types.ts";

/**
 * `secrets.provider: aws-secrets-manager` — each `secret:NAME` is ONE secret of
 * the owner's AWS Secrets Manager, named `<prefix>/<NAME>` (`prefix` defaults to
 * `orchestrator/<host id>`), holding the value as its string. The names the engine
 * and the dev-container files use (`NAME__LOGIN` for a developer's own) are the
 * names after the prefix, so `secrets list` shows the same words as every other
 * provider.
 *
 * One secret per name, not one JSON map, so an IAM policy can scope a runner to
 * the prefix (`arn:aws:secretsmanager:<region>:<account>:secret:<prefix>/*`) and
 * a developer's secret can be granted on its own. The value is stored as it is:
 * Secrets Manager holds a multi-line value (a PEM) without the engine's `b64:`
 * wrapping.
 *
 * The credentials are the runner's own, read from the environment at request
 * time (the three standard variables: a key pair and a session token, which is
 * what the OIDC state home hands out: `state.oidc`). The engine
 * signs the requests itself (`aws-sigv4.ts`); there is no SDK dependency.
 */
const SERVICE = "secretsmanager";
/** `GetSecretValue` calls in flight at once. */
const CONCURRENCY = 6;

export interface AwsSecretsManagerOptions {
  region: string;
  /** Without a trailing slash. */
  prefix: string;
  kmsKeyId?: string | undefined;
  /** The environment the credentials are read from, at request time (so the OIDC session is the one in force). */
  env: () => NodeJS.ProcessEnv;
  fetch: FetchLike;
  now?: () => Date;
}

/** The prefix a host's secrets live under when the spec does not say. */
export function defaultSecretsPrefix(spec: Pick<HostSpec, "id">): string {
  return `orchestrator/${spec.id}`;
}

/** What Secrets Manager accepts in a name, less the separator the prefix uses. */
const NAME = /^[A-Za-z0-9_+=.@-]{1,128}$/;

interface AwsError extends Error {
  code: string;
}

export class AwsSecretsManager implements SecretsProvider {
  readonly kind = "aws-secrets-manager" as const;
  private readonly now: () => Date;

  private readonly o: AwsSecretsManagerOptions;

  constructor(o: AwsSecretsManagerOptions) {
    this.o = o;

    this.now = o.now ?? (() => new Date());
  }

  private id(name: string): string {
    if (!NAME.test(name))
      throw new Error(
        `secret name \`${name}\` cannot be stored in Secrets Manager (letters, digits and _+=.@- only, 128 at most)`,
      );
    return `${this.o.prefix}/${name}`;
  }

  private credentials(): SigV4Credentials {
    const env = this.o.env();
    const accessKeyId = env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey)
      throw new Error(
        `secrets.provider is aws-secrets-manager but the runner holds no AWS credentials (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, with AWS_SESSION_TOKEN for a role): with \`state.oidc\` the engine assumes the role first; otherwise export them from your role or profile`,
      );
    return {
      accessKeyId,
      secretAccessKey,
      sessionToken: env.AWS_SESSION_TOKEN || undefined,
    };
  }

  private endpoint(): string {
    const env = this.o.env();
    return (
      env.AWS_ENDPOINT_URL_SECRETS_MANAGER ||
      env.AWS_ENDPOINT_URL ||
      `https://secretsmanager.${this.o.region}.amazonaws.com/`
    );
  }

  /** One signed JSON call; a non-2xx answer is an `AwsError` carrying the service's error code. */
  private async call<T>(
    action: string,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const body = JSON.stringify(payload);
    const { headers } = signV4({
      method: "POST",
      url: this.endpoint(),
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `secretsmanager.${action}`,
      },
      body,
      region: this.o.region,
      service: SERVICE,
      credentials: this.credentials(),
      now: this.now(),
    });
    const res = await this.o.fetch(this.endpoint(), {
      method: "POST",
      headers,
      body,
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const e = json as { __type?: string; message?: string; Message?: string };
      const code = (e?.__type ?? `HTTP ${res.status}`).split("#").pop()!;
      const err = new Error(
        `aws-secrets-manager ${action} failed (${code}${e?.message || e?.Message ? `: ${e.message ?? e.Message}` : ""})`,
      ) as AwsError;
      err.code = code;
      throw err;
    }
    return json as T;
  }

  async resolve(names: readonly string[]): Promise<Record<string, string>> {
    const wanted = [...new Set(names)];
    const out: Record<string, string> = {};
    const missing: string[] = [];
    const fetchOne = async (name: string) => {
      try {
        const r = await this.call<{
          SecretString?: string;
          SecretBinary?: string;
        }>("GetSecretValue", { SecretId: this.id(name) });
        if (r.SecretString === undefined || r.SecretString === "")
          missing.push(name);
        else out[name] = r.SecretString;
      } catch (e) {
        if ((e as AwsError).code === "ResourceNotFoundException")
          missing.push(name);
        else throw e;
      }
    };
    for (let i = 0; i < wanted.length; i += CONCURRENCY)
      await Promise.all(wanted.slice(i, i + CONCURRENCY).map(fetchOne));
    if (missing.length)
      throw new MissingSecretsError(missing.sort(), this.describe());
    maskInCi(Object.values(out));
    return out;
  }

  async set(name: string, value: string): Promise<void> {
    const id = this.id(name);
    try {
      await this.call("CreateSecret", {
        Name: id,
        SecretString: value,
        Description: "An orchestrator host secret (orchestrator secrets set)",
        ...(this.o.kmsKeyId ? { KmsKeyId: this.o.kmsKeyId } : {}),
      });
    } catch (e) {
      if ((e as AwsError).code !== "ResourceExistsException") throw e;
      await this.call("PutSecretValue", { SecretId: id, SecretString: value });
    }
  }

  /** At once: a secret AWS only schedules for deletion blocks its name for a week or more. */
  async remove(name: string): Promise<void> {
    await this.call("DeleteSecret", {
      SecretId: this.id(name),
      ForceDeleteWithoutRecovery: true,
    });
  }

  async list(): Promise<string[]> {
    const under = `${this.o.prefix}/`;
    const names: string[] = [];
    let token: string | undefined;
    do {
      const r = await this.call<{
        SecretList?: { Name?: string; DeletedDate?: number }[];
        NextToken?: string;
      }>("ListSecrets", {
        Filters: [{ Key: "name", Values: [under] }],
        MaxResults: 100,
        ...(token ? { NextToken: token } : {}),
      });
      for (const s of r.SecretList ?? [])
        if (s.Name?.startsWith(under) && s.DeletedDate === undefined) {
          const name = s.Name.slice(under.length);
          // A deeper path is some other tool's secret under our prefix.
          if (NAME.test(name)) names.push(name);
        }
      token = r.NextToken;
    } while (token);
    return names.sort();
  }

  describe(): string {
    return `AWS Secrets Manager (${this.o.region}, secrets named ${this.o.prefix}/<NAME>)`;
  }
}
