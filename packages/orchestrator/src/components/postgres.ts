import * as pulumi from "@pulumi/pulumi";
import { checkRegion } from "../policy.js";
import { withPriorType } from "./prior-type.js";

/**
 * A serverless Postgres project at the database provider, created through its
 * HTTP API by a Pulumi dynamic resource: the provider's own SDK is generated at
 * install time and is neither importable nor unit-testable here, and one project
 * with its first database and role is all a stage needs.
 *
 * The role's password is returned by the API ONLY when the project is created,
 * so it lives in this resource's state (secret) and cannot be re-read: a project
 * adopted from elsewhere has none, which is why environments are recreated, not
 * imported.
 */
const API = "https://console.neon.tech/api/v2";

interface Inputs {
  apiKey: string;
  name: string;
  region: string;
  orgId?: string;
  pgVersion: number;
  database: string;
  role: string;
  minCu: number;
  maxCu: number;
  suspendSeconds?: number;
}

interface Outputs extends Inputs {
  projectId: string;
  host: string;
  pooledHost: string;
  user: string;
  password: string;
  uri: string;
}

interface Answer {
  message?: string;
  project?: { id?: string };
  connection_uris?: {
    connection_uri?: string;
    connection_parameters?: {
      host: string;
      pooler_host?: string;
      role: string;
      password: string;
    };
  }[];
}

async function call(
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Answer }> {
  const res = await globalThis.fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Answer = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { message: text.slice(0, 200) };
  }
  return { status: res.status, json };
}

function settings(i: Inputs) {
  return {
    autoscaling_limit_min_cu: i.minCu,
    autoscaling_limit_max_cu: i.maxCu,
    // Only when asked for: a plan that fixes the idle timeout refuses the field
    // outright (412), so leaving it unset must leave it out of the request.
    ...(i.suspendSeconds === undefined
      ? {}
      : { suspend_timeout_seconds: i.suspendSeconds }),
  };
}

/** Exported for the unit tests; the dynamic resource serialises it. */
export const neonProjectProvider: pulumi.dynamic.ResourceProvider = {
  async create(inputs: Inputs) {
    const r = await call(inputs.apiKey, "POST", "/projects", {
      project: {
        name: inputs.name,
        region_id: inputs.region,
        pg_version: inputs.pgVersion,
        ...(inputs.orgId ? { org_id: inputs.orgId } : {}),
        default_endpoint_settings: settings(inputs),
        branch: { database_name: inputs.database, role_name: inputs.role },
      },
    });
    if (r.status >= 300)
      throw new Error(
        `creating the database project failed (${r.status}): ${r.json?.message ?? "no message"}`,
      );
    const params = r.json?.connection_uris?.[0]?.connection_parameters;
    const uri: string | undefined =
      r.json?.connection_uris?.[0]?.connection_uri;
    if (!r.json?.project?.id || !params || !uri)
      throw new Error(
        "the database project was created but the answer carried no connection",
      );
    const outs: Outputs = {
      ...inputs,
      projectId: r.json.project.id,
      host: params.host,
      pooledHost: params.pooler_host ?? params.host,
      user: params.role,
      password: params.password,
      uri,
    };
    return { id: r.json.project.id as string, outs };
  },

  async diff(_id: string, olds: Outputs, news: Inputs) {
    // These cannot change in place: a different value is a different project.
    const replaces = (
      ["region", "pgVersion", "database", "role", "orgId"] as const
    ).filter((k) => (olds[k] ?? undefined) !== (news[k] ?? undefined));
    const changes =
      replaces.length > 0 ||
      (["name", "minCu", "maxCu", "suspendSeconds"] as const).some(
        (k) => olds[k] !== news[k],
      );
    return { changes, replaces: [...replaces], deleteBeforeReplace: false };
  },

  async update(id: string, olds: Outputs, news: Inputs) {
    const r = await call(news.apiKey, "PATCH", `/projects/${id}`, {
      project: { name: news.name, default_endpoint_settings: settings(news) },
    });
    if (r.status >= 300)
      throw new Error(
        `updating the database project failed (${r.status}): ${r.json?.message ?? "no message"}`,
      );
    return { outs: { ...olds, ...news } };
  },

  async delete(id: string, props: Outputs) {
    const r = await call(props.apiKey, "DELETE", `/projects/${id}`);
    if (r.status >= 300 && r.status !== 404)
      throw new Error(
        `deleting the database project failed (${r.status}): ${r.json?.message ?? "no message"}`,
      );
  },
};

class NeonProject extends pulumi.dynamic.Resource {
  declare readonly projectId: pulumi.Output<string>;
  declare readonly host: pulumi.Output<string>;
  declare readonly pooledHost: pulumi.Output<string>;
  declare readonly user: pulumi.Output<string>;
  declare readonly password: pulumi.Output<string>;
  declare readonly uri: pulumi.Output<string>;

  constructor(
    name: string,
    args: { [K in keyof Inputs]: pulumi.Input<Inputs[K]> },
    opts?: pulumi.CustomResourceOptions,
  ) {
    super(
      neonProjectProvider,
      name,
      {
        projectId: undefined,
        host: undefined,
        pooledHost: undefined,
        user: undefined,
        password: undefined,
        uri: undefined,
        ...args,
      },
      {
        ...opts,
        additionalSecretOutputs: ["apiKey", "password", "uri"],
      },
    );
  }
}

export interface PostgresArgs {
  /** The provider's API key (a stored secret). */
  apiKey: pulumi.Input<string>;
  /** The project's name. */
  project: string;
  /** Default `aws-eu-central-1`. Immutable. */
  region?: string;
  /** The organisation that owns the project, when the key spans several. */
  orgId?: string;
  /** Default 16. Immutable. */
  pgVersion?: number;
  /** The first database. Default `app`. Immutable. */
  database?: string;
  /** The first role. Default `app`. Immutable. */
  role?: string;
  /** Autoscaling floor and ceiling, in compute units. Defaults 0.25 and 1. */
  minCu?: number;
  maxCu?: number;
  /** Seconds idle before it suspends. Unset leaves the plan's own default (some plans refuse any value). */
  suspendSeconds?: number;
  /** Protect from deletion. Default true: the data lives here. */
  protect?: boolean;
}

/** One Postgres project with its database and role. Protected unless the caller says otherwise. */
export class Postgres extends pulumi.ComponentResource {
  readonly host: pulumi.Output<string>;
  readonly pooledHost: pulumi.Output<string>;
  readonly database: pulumi.Output<string>;
  readonly user: pulumi.Output<string>;
  /** Secret. Never return it from `run()`: the policy refuses a secret output. */
  readonly password: pulumi.Output<string>;
  /** Secret. A full connection string with the password. */
  readonly uri: pulumi.Output<string>;

  constructor(
    name: string,
    args: PostgresArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:Postgres",
      name,
      {},
      withPriorType("Postgres", opts),
    );
    checkRegion("Postgres", name, args.region ?? "aws-eu-central-1");
    const database = args.database ?? "app";
    const project = new NeonProject(
      `${name}-project`,
      {
        apiKey: args.apiKey,
        name: args.project,
        region: args.region ?? "aws-eu-central-1",
        orgId: args.orgId as string,
        pgVersion: args.pgVersion ?? 16,
        database,
        role: args.role ?? "app",
        minCu: args.minCu ?? 0.25,
        maxCu: args.maxCu ?? 1,
        ...(args.suspendSeconds === undefined
          ? {}
          : { suspendSeconds: args.suspendSeconds }),
      },
      { parent: this, protect: args.protect ?? true },
    );
    this.host = project.host;
    this.pooledHost = project.pooledHost;
    this.database = pulumi.output(database);
    this.user = project.user;
    this.password = project.password;
    this.uri = project.uri;
    this.registerOutputs({
      host: this.host,
      pooledHost: this.pooledHost,
      database: this.database,
      user: this.user,
    });
  }
}
