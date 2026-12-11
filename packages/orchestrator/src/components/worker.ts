import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { DURABLE_SCRIPT_SUFFIX } from "../tags.js";
import { withPriorType } from "./prior-type.js";

/**
 * One step of a Worker's Durable Object history, in the order it happened.
 * `tag` names the step (`v1`, `v2`, …); the rest says what the step did.
 */
export interface DurableObjectMigration {
  tag: string;
  /** Classes created in this step (key-value storage). */
  newClasses?: string[];
  /** Classes created in this step with SQLite storage. */
  newSqliteClasses?: string[];
  /** Classes whose namespace this step deleted. */
  deletedClasses?: string[];
  /** Classes renamed in this step. */
  renamedClasses?: { from: string; to: string }[];
}

/** The variable the engine sets to the repository's root, so a relative `module` means the same file on every runner. */
export const REPO_ROOT_ENV = "ORCHESTRATOR_REPO_ROOT";

/** A relative path is the repository's (`ORCHESTRATOR_REPO_ROOT`), else the process's working folder. */
export function resolveRepoPath(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.isAbsolute(file)
    ? file
    : path.resolve(env[REPO_ROOT_ENV] || process.cwd(), file);
}

export interface WorkerArgs {
  accountId: pulumi.Input<string>;
  /** The script's name on the account (`my-app-api`). Never change it after the first deploy. */
  scriptName: string;
  /**
   * Path to the built ES module (the repository builds its own bundle; the component uploads it).
   * A relative path is read from the repository's root (the folder that holds `infra/`), wherever
   * the engine runs the program from.
   */
  module: string;
  /** The compatibility date the script was written for (`2025-01-01`). */
  compatibilityDate: string;
  compatibilityFlags?: string[];
  bindings?: {
    /** Plain text variables: `{ APP_ENV: "staging" }`. */
    vars?: Record<string, pulumi.Input<string>>;
    /** Secret text: binding name to a value (`ctx.secret("kmsKey")`). Sent as a secret, never an output. */
    secrets?: Record<string, pulumi.Input<string>>;
    /** Secrets-store secrets: binding name to the store and the secret's name inside it. */
    secretsStore?: Record<
      string,
      { storeId: pulumi.Input<string>; secretName: string }
    >;
    /** R2 buckets: binding name to bucket name. */
    r2?: Record<string, pulumi.Input<string>>;
    /** Hyperdrive configurations: binding name to the configuration's id. */
    hyperdrive?: Record<string, pulumi.Input<string>>;
    /** Key-value namespaces: binding name to the namespace's id. */
    kv?: Record<string, pulumi.Input<string>>;
    /** Other Workers: binding name to their script name. */
    services?: Record<string, pulumi.Input<string>>;
    /**
     * Outbound mail: binding name to its restriction. `{}` is unrestricted (every
     * address the account may send to); `destinationAddress` pins one recipient,
     * `allowedDestinationAddresses` / `allowedSenderAddresses` list them.
     */
    sendEmail?: Record<
      string,
      {
        destinationAddress?: pulumi.Input<string>;
        allowedDestinationAddresses?: pulumi.Input<string>[];
        allowedSenderAddresses?: pulumi.Input<string>[];
      }
    >;
    /**
     * Durable Object namespaces: binding name to a class this Worker exports,
     * or `{ className, scriptName }` for another Worker's.
     */
    durableObjects?: Record<
      string,
      string | { className: string; scriptName: string }
    >;
  };
  /**
   * The Worker's Durable Object history. `adoptedTag` is the tag the DEPLOYED script is
   * already at (what a Worker deployed by another tool reports): only the steps after it
   * run, so adopting a live Worker never re-runs a migration. Omit it for a first deploy.
   */
  durableObjects?: {
    migrations: DurableObjectMigration[];
    adoptedTag?: string;
  };
  /** Zone routes: `{ zoneId, pattern: "api.example.com/*" }`. */
  routes?: { zoneId: pulumi.Input<string>; pattern: string }[];
  /** Custom domains the Worker answers on. */
  domains?: { zoneId: pulumi.Input<string>; hostname: string }[];
  /**
   * Cron triggers: the five-field schedules the script runs on, in UTC (`"0 6 * * *"`).
   * When given, the component manages the script's schedules: the list is the whole set,
   * so removing a schedule is a change the deploy policy sees as a delete. When omitted,
   * the account's schedules are left as they are and the component says nothing about them.
   */
  triggers?: { crons: string[] };
  /**
   * Keep the script when the stack drops it. Default: true for a Worker with Durable
   * Objects (their storage is data), else false.
   */
  protect?: boolean;
}

/** The migration steps still to run, given the tag the script is already at. */
export function pendingMigrations(
  migrations: readonly DurableObjectMigration[],
  adoptedTag: string | undefined,
): {
  oldTag?: string;
  newTag: string;
  steps: Omit<DurableObjectMigration, "tag">[];
} | null {
  const latest = migrations.at(-1);
  if (!latest) return null;
  const seen = new Set<string>();
  for (const m of migrations) {
    if (seen.has(m.tag))
      throw new Error(`Worker migration tag \`${m.tag}\` appears twice`);
    seen.add(m.tag);
  }
  let from = 0;
  if (adoptedTag !== undefined && adoptedTag !== "") {
    const at = migrations.findIndex((m) => m.tag === adoptedTag);
    if (at === -1)
      throw new Error(
        `the deployed script is at migration tag \`${adoptedTag}\`, which is not in the list (${migrations.map((m) => m.tag).join(", ")}): list every step the script has been through, in order`,
      );
    if (at === migrations.length - 1) return null;
    from = at + 1;
  }
  const steps = migrations.slice(from).map(({ tag: _tag, ...step }) => step);
  return {
    ...(adoptedTag ? { oldTag: adoptedTag } : {}),
    newTag: latest.tag,
    steps,
  };
}

interface Binding {
  name: string;
  type: string;
  [key: string]: pulumi.Input<string> | pulumi.Input<string>[] | undefined;
}

function bindingsOf(
  ownClasses: ReadonlySet<string>,
  b: NonNullable<WorkerArgs["bindings"]>,
): pulumi.Input<Binding[]> {
  const out: Binding[] = [];
  for (const [name, text] of Object.entries(b.vars ?? {}))
    out.push({ name, type: "plain_text", text });
  for (const [name, text] of Object.entries(b.secrets ?? {}))
    out.push({
      name,
      type: "secret_text",
      text: pulumi.secret(text),
    });
  for (const [name, s] of Object.entries(b.secretsStore ?? {}))
    out.push({
      name,
      type: "secrets_store_secret",
      storeId: s.storeId,
      secretName: s.secretName,
    });
  for (const [name, bucketName] of Object.entries(b.r2 ?? {}))
    out.push({ name, type: "r2_bucket", bucketName });
  for (const [name, id] of Object.entries(b.hyperdrive ?? {}))
    out.push({ name, type: "hyperdrive", id });
  for (const [name, namespaceId] of Object.entries(b.kv ?? {}))
    out.push({ name, type: "kv_namespace", namespaceId });
  for (const [name, service] of Object.entries(b.services ?? {}))
    out.push({ name, type: "service", service });
  for (const [name, m] of Object.entries(b.sendEmail ?? {}))
    out.push({
      name,
      type: "send_email",
      ...(m.destinationAddress
        ? { destinationAddress: m.destinationAddress }
        : {}),
      ...(m.allowedDestinationAddresses
        ? { allowedDestinationAddresses: m.allowedDestinationAddresses }
        : {}),
      ...(m.allowedSenderAddresses
        ? { allowedSenderAddresses: m.allowedSenderAddresses }
        : {}),
    });
  for (const [name, o] of Object.entries(b.durableObjects ?? {})) {
    if (typeof o === "string") {
      if (!ownClasses.has(o))
        throw new Error(
          `Durable Object binding \`${name}\` names class \`${o}\`, which no migration creates: list it in \`durableObjects.migrations\` or name the Worker that owns it`,
        );
      out.push({ name, type: "durable_object_namespace", className: o });
    } else
      out.push({
        name,
        type: "durable_object_namespace",
        className: o.className,
        scriptName: o.scriptName,
      });
  }
  const seen = new Set<string>();
  for (const x of out) {
    if (seen.has(x.name))
      throw new Error(`binding name \`${x.name}\` is used twice`);
    seen.add(x.name);
  }
  return out;
}

/** The classes a migration history leaves alive. */
function liveClasses(
  migrations: readonly DurableObjectMigration[],
): Set<string> {
  const live = new Set<string>();
  for (const m of migrations) {
    for (const c of [...(m.newClasses ?? []), ...(m.newSqliteClasses ?? [])])
      live.add(c);
    for (const c of m.deletedClasses ?? []) live.delete(c);
    for (const r of m.renamedClasses ?? []) {
      live.delete(r.from);
      live.add(r.to);
    }
  }
  return live;
}

/**
 * An edge Worker: its script, bindings, Durable Object history, routes and
 * custom domains. The script's logical name is `<name>-script`, or
 * `<name>-script-durable` for a Worker that owns Durable Objects: that suffix
 * is what the deploy policy reads to treat its storage as data (a delete or a
 * replace is refused unless named).
 */
export class Worker extends pulumi.ComponentResource {
  readonly script: cloudflare.WorkersScript;
  readonly scriptName: pulumi.Output<string>;

  constructor(
    name: string,
    args: WorkerArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super("orchestrator:index:Worker", name, {}, withPriorType("Worker", opts));
    const file = resolveRepoPath(args.module);
    if (!fs.existsSync(file))
      throw new Error(
        `Worker \`${name}\`: the built module \`${args.module}\` does not exist (build it before \`orchestrator infra\`)`,
      );
    const crons = args.triggers?.crons ?? [];
    for (const c of crons)
      if (c.trim().split(/\s+/).length !== 5)
        throw new Error(
          `Worker \`${name}\`: cron \`${c}\` is not a five-field schedule (minute hour day month weekday)`,
        );
    const sha = crypto
      .createHash("sha256")
      .update(fs.readFileSync(file))
      .digest("hex");
    const history = args.durableObjects?.migrations ?? [];
    const migration = pendingMigrations(
      history,
      args.durableObjects?.adoptedTag,
    );
    const stateful = history.length > 0;
    const protect = args.protect ?? stateful;
    const scriptArgs: cloudflare.WorkersScriptArgs = {
      accountId: args.accountId,
      scriptName: args.scriptName,
      mainModule: path.basename(file),
      contentFile: file,
      contentSha256: sha,
      compatibilityDate: args.compatibilityDate,
      compatibilityFlags: args.compatibilityFlags ?? [],
      bindings: bindingsOf(liveClasses(history), args.bindings ?? {}),
      // `migrationTag` is the provider's OUTPUT (what the account reports); the guard that
      // makes adoption safe is `migrations.oldTag`, which Cloudflare checks against it.
      ...(migration
        ? {
            migrations: {
              ...(migration.oldTag ? { oldTag: migration.oldTag } : {}),
              newTag: migration.newTag,
              ...mergeSteps(migration.steps),
            },
          }
        : {}),
    };
    this.script = new cloudflare.WorkersScript(
      `${name}${stateful ? DURABLE_SCRIPT_SUFFIX : "-script"}`,
      scriptArgs,
      { parent: this, protect, retainOnDelete: protect },
    );
    this.scriptName = this.script.scriptName;
    if (crons.length)
      new cloudflare.WorkersCronTrigger(
        `${name}-cron`,
        {
          accountId: args.accountId,
          scriptName: this.scriptName,
          schedules: crons.map((cron) => ({ cron })),
        },
        { parent: this },
      );
    for (const [i, r] of (args.routes ?? []).entries())
      new cloudflare.WorkersRoute(
        `${name}-route-${i}`,
        { zoneId: r.zoneId, pattern: r.pattern, script: this.scriptName },
        { parent: this },
      );
    for (const d of args.domains ?? [])
      new cloudflare.WorkersCustomDomain(
        `${name}-domain-${d.hostname.replace(/[^a-z0-9]+/g, "-")}`,
        {
          accountId: args.accountId,
          zoneId: d.zoneId,
          hostname: d.hostname,
          service: this.scriptName,
        },
        { parent: this },
      );
    this.registerOutputs({ scriptName: this.scriptName });
  }
}

/** The provider takes one set of class lists for the upload: the steps to run, folded in order. */
function mergeSteps(
  steps: readonly Omit<DurableObjectMigration, "tag">[],
): Partial<cloudflare.types.input.WorkersScriptMigrations> {
  const newClasses: string[] = [];
  const newSqliteClasses: string[] = [];
  const deletedClasses: string[] = [];
  const renamedClasses: { from: string; to: string }[] = [];
  for (const s of steps) {
    newClasses.push(...(s.newClasses ?? []));
    newSqliteClasses.push(...(s.newSqliteClasses ?? []));
    deletedClasses.push(...(s.deletedClasses ?? []));
    renamedClasses.push(...(s.renamedClasses ?? []));
  }
  return {
    ...(newClasses.length ? { newClasses } : {}),
    ...(newSqliteClasses.length ? { newSqliteClasses } : {}),
    ...(deletedClasses.length ? { deletedClasses } : {}),
    ...(renamedClasses.length ? { renamedClasses } : {}),
  };
}
