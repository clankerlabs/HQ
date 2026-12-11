import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { GeneratedSecret } from "./generated-secret.js";
import { Worker } from "./worker.js";
import { EmailRouting } from "./email-routing.js";
import { DEFAULT_LIMITS, type ClientLimits } from "../mail/contract.js";
import {
  sealingKeyFromSeed,
  seedFrom,
  signingKeyFromSeed,
} from "../mail/crypto.js";
import { withPriorType } from "./prior-type.js";

/**
 * The variable the engine sets to the framework's own folder (`packages/orchestrator`),
 * so a component can upload a module the framework ships (the mail service's
 * bundle) wherever the program was bundled to.
 */
export const FRAMEWORK_ROOT_ENV = "ORCHESTRATOR_FRAMEWORK_ROOT";

/** The built mail service the framework ships (generated, byte-pinned by its test). */
export function mailServiceModule(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const root =
    env[FRAMEWORK_ROOT_ENV] ||
    (typeof __dirname !== "undefined"
      ? path.resolve(__dirname, "..", "..")
      : undefined);
  if (!root)
    throw new Error(
      `MailService: \`${FRAMEWORK_ROOT_ENV}\` is not set, so the shipped service module cannot be found`,
    );
  return path.join(root, "mail", "service.mjs");
}

export type MailOutbound =
  | {
      provider: "cloudflare";
      /**
       * What the account can reach. `verified` (the free plan): only the
       * account's verified destinations, so a client's `notify` inboxes. `any`
       * needs a paid plan and an onboarded sending domain.
       */
      recipients?: "verified" | "any";
    }
  | {
      provider: "aws-ses";
      region: string;
      accessKeyId: pulumi.Input<string>;
      secretAccessKey: pulumi.Input<string>;
    }
  | {
      provider: "http";
      preset: "resend" | "postmark" | "generic";
      /** Required for `generic`; the presets know their own endpoint. */
      url?: string;
      token: pulumi.Input<string>;
    }
  | { provider: "log" };

export interface MailServiceArgs {
  accountId: pulumi.Input<string>;
  /** The script's name on the account. Never change it after the first deploy. */
  scriptName: string;
  /** Where clients reach the service (`mail.example.com`), on `zoneId`. */
  hostname: string;
  zoneId: pulumi.Input<string>;
  /**
   * The Durable Object migration tag the DEPLOYED script is at (`v1` once it has been deployed
   * once). Cloudflare refuses a content update that names a new tag without the one the script
   * is at; leave it out for a first deploy, set it for every deploy after.
   */
  adoptedTag?: string;
  /** The sender address every client's mail goes out from (`no-reply@mail.example.com`). */
  from: string;
  outbound: MailOutbound;
  /**
   * Receiving: routing is turned on for `domain` (a subdomain keeps the apex's
   * own mail untouched) and each client adds its own address rule.
   */
  inbound?: { zoneId: pulumi.Input<string>; domain: string };
  /** The most any client may set; a client can only lower these. */
  maxima?: Partial<ClientLimits>;
  /** Whether a client may ask for `recipients: "any"` (mail any address). Default false. */
  allowOpenRecipients?: boolean;
  compatibilityDate?: string;
  /** Default true: the registry and the Durable Objects are data. */
  protect?: boolean;
}

/** The plain outputs a client reads (`ctx.output`). None of them is a secret. */
export const MAIL_SERVICE_OUTPUTS = [
  "mailUrl",
  "mailScriptName",
  "mailRegistryId",
  "mailWebhookPublicKey",
  "mailSealPublicKey",
  "mailInboundDomain",
  "mailInboundZoneId",
] as const;
/**
 * A plain output a client may read when it declares `lists`: `"true"` when the
 * service can mail subscribers (its provider reaches any address and it allows
 * open recipients), else `"false"`. Not in `MAIL_SERVICE_OUTPUTS`, so a client
 * that does not read it needs no edge for it and an older service stage still works.
 */
export const MAIL_SERVICE_LISTS_OUTPUT = "mailListsAvailable";
export type MailServiceOutputs = Record<
  (typeof MAIL_SERVICE_OUTPUTS)[number] | typeof MAIL_SERVICE_LISTS_OUTPUT,
  pulumi.Output<string>
>;

const EMAIL = /^[a-z0-9][a-z0-9.+_-]*@[a-z0-9.-]+\.[a-z]{2,}$/;
const HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const SCRIPT = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Refuse a configuration that would deploy a service unable to do its job, naming the field. */
export function checkMailServiceArgs(a: MailServiceArgs): void {
  const fail = (what: string): never => {
    throw new Error(`MailService: ${what}`);
  };
  if (!SCRIPT.test(a.scriptName))
    fail("`scriptName` must be lower-case letters, digits, -");
  if (!HOST.test(a.hostname)) fail("`hostname` must be a host name");
  if (!EMAIL.test(a.from)) fail("`from` must be an address");
  const o = a.outbound;
  if (o.provider === "aws-ses" && !REGION.test(o.region))
    fail("`outbound.region` must be a region such as eu-west-1");
  if (
    o.provider === "http" &&
    o.preset === "generic" &&
    !o.url?.startsWith("https://")
  )
    fail("`outbound.url` (https) is required for the generic preset");
  if (a.inbound && !HOST.test(a.inbound.domain))
    fail("`inbound.domain` must be a domain");
  for (const [k, v] of Object.entries(a.maxima ?? {}))
    if (!Number.isInteger(v) || (v as number) < 1)
      fail(`\`maxima.${k}\` must be a whole number above 0`);
}

/** What a provider can reach: everything but Cloudflare's free plan reaches any address. */
function reachesAnyAddress(o: MailOutbound): boolean {
  return o.provider === "cloudflare" ? o.recipients === "any" : true;
}

/**
 * The ONE mail service many apps share: a Worker that takes their form posts,
 * sends their mail and routes their inbound mail, with a registry every client
 * writes its own entry into (`MailClient`) — so the Nth app is onboarded from
 * its own repository, and this stage is not touched or redeployed for it.
 *
 * The provider is chosen here, once, for every client. The service holds two
 * keys of its own, derived from generated secrets: an Ed25519 key that signs
 * webhooks and an X25519 key secrets are sealed to. Their PUBLIC halves are
 * plain outputs; no secret is ever an output.
 */
export class MailService extends pulumi.ComponentResource {
  readonly worker: Worker;
  readonly registry: cloudflare.WorkersKvNamespace;
  readonly outputs: MailServiceOutputs;

  constructor(
    name: string,
    args: MailServiceArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:MailService",
      name,
      {},
      withPriorType("MailService", opts),
    );
    checkMailServiceArgs(args);
    const protect = args.protect ?? true;
    const module = mailServiceModule();
    if (!fs.existsSync(module))
      throw new Error(
        `MailService: the shipped module \`${module}\` is missing`,
      );

    this.registry = new cloudflare.WorkersKvNamespace(
      `${name}-registry`,
      { accountId: args.accountId, title: `${args.scriptName}-registry` },
      { parent: this, protect, retainOnDelete: protect },
    );
    const signing = new GeneratedSecret(
      `${name}-signing`,
      { length: 48 },
      { parent: this },
    );
    const sealing = new GeneratedSecret(
      `${name}-sealing`,
      { length: 48 },
      { parent: this },
    );

    const o = args.outbound;
    const maxima: ClientLimits = { ...DEFAULT_LIMITS, ...(args.maxima ?? {}) };
    const vars: Record<string, pulumi.Input<string>> = {
      MAIL_FROM: args.from,
      MAIL_PROVIDER: o.provider,
      MAIL_RECIPIENTS: reachesAnyAddress(o) ? "any" : "verified",
      MAIL_MAXIMA: JSON.stringify(maxima),
      MAIL_ALLOW_OPEN_RECIPIENTS: args.allowOpenRecipients ? "true" : "false",
      MAIL_INBOUND_DOMAIN: args.inbound?.domain ?? "",
    };
    const secrets: Record<string, pulumi.Input<string>> = {
      MAIL_SIGNING_SEED: signing.value,
      MAIL_SEALING_SEED: sealing.value,
    };
    if (o.provider === "aws-ses") {
      vars.MAIL_SES_REGION = o.region;
      secrets.MAIL_SES_ACCESS_KEY_ID = o.accessKeyId;
      secrets.MAIL_SES_SECRET_ACCESS_KEY = o.secretAccessKey;
    }
    if (o.provider === "http") {
      vars.MAIL_HTTP_PRESET = o.preset;
      if (o.url) vars.MAIL_HTTP_URL = o.url;
      secrets.MAIL_HTTP_TOKEN = o.token;
    }

    this.worker = new Worker(
      `${name}-worker`,
      {
        accountId: args.accountId,
        scriptName: args.scriptName,
        module,
        compatibilityDate: args.compatibilityDate ?? "2025-09-01",
        bindings: {
          vars,
          secrets,
          kv: { REGISTRY: this.registry.id },
          durableObjects: { CLIENTS: "MailClientObject" },
          ...(o.provider === "cloudflare"
            ? { sendEmail: { SEND_EMAIL: {} } }
            : {}),
        },
        durableObjects: {
          migrations: [{ tag: "v1", newSqliteClasses: ["MailClientObject"] }],
          ...(args.adoptedTag ? { adoptedTag: args.adoptedTag } : {}),
        },
        domains: [{ zoneId: args.zoneId, hostname: args.hostname }],
        protect,
      },
      { parent: this },
    );

    if (args.inbound)
      new EmailRouting(
        `${name}-inbound`,
        {
          zoneId: args.inbound.zoneId,
          enable: { domain: args.inbound.domain },
        },
        { parent: this },
      );

    // Public halves of the service's keys: derived from secrets, so unwrapped explicitly.
    const publicOf = (
      seed: pulumi.Output<string>,
      derive: typeof signingKeyFromSeed,
    ) =>
      pulumi.unsecret(
        seed.apply(async (s) => (await derive(await seedFrom(s))).publicKey),
      );

    this.outputs = {
      mailUrl: pulumi.output(`https://${args.hostname}`),
      mailScriptName: this.worker.scriptName,
      mailRegistryId: this.registry.id,
      mailWebhookPublicKey: publicOf(signing.value, signingKeyFromSeed),
      mailSealPublicKey: publicOf(sealing.value, sealingKeyFromSeed),
      mailInboundDomain: pulumi.output(args.inbound?.domain ?? ""),
      mailInboundZoneId: pulumi.output(args.inbound?.zoneId ?? ""),
      [MAIL_SERVICE_LISTS_OUTPUT]: pulumi.output(
        reachesAnyAddress(o) && args.allowOpenRecipients ? "true" : "false",
      ),
    };
    this.registerOutputs({ ...this.outputs });
  }
}
