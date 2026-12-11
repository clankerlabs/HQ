import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import type { OutputRef, RunContext } from "../app.js";
import { GeneratedSecret } from "./generated-secret.js";
import { EmailRouting } from "./email-routing.js";
import {
  CLIENT_ID,
  MAIL_WIRE_VERSION,
  aliasKey,
  defaultAlias,
  parseRecord,
  registryKey,
  type ClientLimits,
  type ClientRecord,
  type FormDefinition,
  type ListDefinition,
} from "../mail/contract.js";
import { seal, sha256Hex } from "../mail/crypto.js";
import {
  MAIL_SERVICE_LISTS_OUTPUT,
  MAIL_SERVICE_OUTPUTS,
} from "./mail-service.js";
import { withPriorType } from "./prior-type.js";

/** The service a client registers with: the plain outputs of one `MailService` stage. */
export type MailServiceRef = Record<
  (typeof MAIL_SERVICE_OUTPUTS)[number],
  pulumi.Input<string>
> &
  Partial<Record<typeof MAIL_SERVICE_LISTS_OUTPUT, pulumi.Input<string>>>;

/** Whether a client also reads the service's `mailListsAvailable` output, to learn why a list cannot be enabled. */
export interface MailServiceReadOptions {
  lists?: boolean;
}

/**
 * What still stops a list from working: the reasons, empty when nothing does.
 * `serviceCanMail` is the service's `mailListsAvailable` output; undefined when the
 * client did not read it (then only the list's own fields are checked).
 */
function listProblems(
  list: ListDefinition,
  serviceCanMail?: boolean,
): string[] {
  const problems: string[] = [];
  if (!list.from?.trim())
    problems.push("`from` (the sender's display name) is missing");
  if (serviceCanMail === false)
    problems.push(
      "the mail service's provider cannot reach arbitrary addresses " +
        '(cloudflare with recipients "any", aws-ses or http) or it does not allow open recipients',
    );
  return problems;
}

/**
 * Lists are off until `enabled: true`. An enabled list that cannot work throws, naming
 * the list and the reasons; a disabled one only says (through `log`) what would still
 * block it.
 */
export function checkLists(
  clientName: string,
  lists: Record<string, ListDefinition>,
  serviceCanMail: boolean | undefined,
  log: (message: string) => void,
): void {
  for (const [listName, list] of Object.entries(lists)) {
    const problems = listProblems(list, serviceCanMail);
    if (list.enabled === true) {
      if (problems.length)
        throw new Error(
          `MailClient \`${clientName}\`: list \`${listName}\` is enabled but cannot work: ${problems.join("; ")}`,
        );
    } else {
      log(
        `MailClient \`${clientName}\`: list \`${listName}\` is not enabled (\`enabled\` defaults to false); ` +
          `sign-up, confirm and send answer LIST_NOT_ENABLED` +
          (problems.length ? `. Still missing: ${problems.join("; ")}` : ""),
      );
    }
  }
}

const keysFor = (options: MailServiceReadOptions): readonly string[] => [
  ...MAIL_SERVICE_OUTPUTS,
  ...(options.lists ? [MAIL_SERVICE_LISTS_OUTPUT] : []),
];

/** The `dependsOn` edges a client declares for the service stages it registers with. */
export function mailServiceEdges(
  app: string,
  stages: readonly string[],
  options: MailServiceReadOptions = {},
): OutputRef[] {
  return stages.flatMap((stage) =>
    keysFor(options).map((key) => ({ app, stage, key })),
  );
}

/** Read one service stage's outputs inside `run` (the edges must be in `dependsOn`). */
export function mailServiceFrom(
  ctx: Pick<RunContext, "output">,
  app: string,
  stage: string,
  options: MailServiceReadOptions = {},
): MailServiceRef {
  return Object.fromEntries(
    keysFor(options).map((key) => [key, ctx.output(app, stage, key)]),
  ) as MailServiceRef;
}

export interface MailClientArgs {
  accountId: pulumi.Input<string>;
  /** This app and stage: the client id is `{app}.{stage}`. */
  app: string;
  stage: string;
  service: MailServiceRef;
  /** The sender's display name in every mail. */
  displayName: string;
  /** Origins a browser form posts from. */
  origins: string[];
  thanksUrl: string;
  privacyUrl: string;
  /** The operator inboxes (verified destinations of the account). */
  notify: string[];
  /** Who `/v1/send` may mail. Default `notify`; `any` needs the service's consent. */
  recipients?: "notify" | "any";
  /** Mail the requester a confirmation. Needs a provider that reaches any address. */
  confirmations?: boolean;
  /** Where the service delivers signed submissions and inbound mail. */
  webhook?: { url: string };
  forms: Record<string, FormDefinition>;
  /**
   * Mailing lists the service keeps for this app, by name:
   * `{ blog: { enabled: true, from: "Acme", subjectPrefix: "[Blog]" } }`. A list is
   * NOT enabled until it says `enabled: true`: while it is off, sign-up, confirm and
   * send answer `LIST_NOT_ENABLED` and store nothing. An enabled list needs a `from`
   * and a service whose provider reaches any address (`cloudflare` with
   * `recipients: "any"`, `aws-ses` or `http`) that sets `allowOpenRecipients`; read
   * the service's `mailListsAvailable` output (`mailServiceFrom(..., { lists: true })`)
   * so the program says why a list cannot be enabled yet.
   */
  lists?: Record<string, ListDefinition>;
  limits?: Partial<ClientLimits>;
  /**
   * Receive mail: on the service's inbound domain at `{alias}@…` (default alias:
   * the app's name on production and staging, `{app}-{stage}` elsewhere), and
   * optionally at a branded address on a zone of this app's own.
   */
  inbound?: {
    alias?: string;
    branded?: {
      zoneId: pulumi.Input<string>;
      address: string;
      /** Turn receiving on for the address's domain: ONE stage only. */
      enableDomain?: boolean;
    };
  };
  /** An anti-abuse widget on the forms. Default on, for the origins' hosts. */
  captcha?: false | { domains?: string[] };
}

/**
 * One app's registration with a shared `MailService`, declared in the app's
 * OWN `orchestrator.config.ts` and removed with its own stage: the registry
 * entry, a bearer token (minted in this stage's state; only its sha256 is
 * registered), the inbound rule and the widget. Nothing in the service's
 * repository changes when an app is added.
 *
 * `env` is what the app's runtime reads; it carries the token, so it goes to
 * the stage's environment (`__env`) and never to an output.
 */
export class MailClient extends pulumi.ComponentResource {
  readonly clientId: string;
  readonly token: pulumi.Output<string>;
  readonly inboundAddress: pulumi.Output<string>;
  readonly captchaSiteKey: pulumi.Output<string>;
  /** The registry entry as written (JSON), for checks. */
  readonly record: pulumi.Output<string>;
  private readonly serviceUrl: pulumi.Output<string>;

  constructor(
    name: string,
    args: MailClientArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:MailClient",
      name,
      {},
      withPriorType("MailClient", opts),
    );
    this.clientId = `${args.app}.${args.stage}`;
    if (!CLIENT_ID.test(this.clientId))
      throw new Error(
        `MailClient \`${name}\`: \`${this.clientId}\` is not an \`{app}.{stage}\` id`,
      );
    const svc = pulumi.output(args.service);
    this.serviceUrl = svc.mailUrl;

    const secret = new GeneratedSecret(
      `${name}-token`,
      { length: 43 },
      { parent: this },
    );
    this.token = pulumi.secret(secret.value.apply((v) => `mk_${v}`));
    const tokenSha = pulumi.unsecret(this.token.apply((t) => sha256Hex(t)));

    let siteKey: pulumi.Output<string> = pulumi.output("");
    let sealedCaptcha: pulumi.Output<string> = pulumi.output("");
    if (args.captcha !== false) {
      const domains = args.captcha?.domains ?? [
        ...new Set(args.origins.map((o) => new URL(o).hostname)),
      ];
      const widget = new cloudflare.TurnstileWidget(
        `${name}-captcha`,
        {
          accountId: args.accountId,
          name: this.clientId,
          domains,
          mode: "managed",
        },
        { parent: this },
      );
      siteKey = widget.sitekey;
      // Sealed to the service, deterministically: the ciphertext is not a secret, and an
      // unchanged widget writes an unchanged entry (no diff on every deploy).
      sealedCaptcha = pulumi.unsecret(
        pulumi
          .all([widget.secret, svc.mailSealPublicKey])
          .apply(([s, pk]) => seal(pk, s, { deterministic: true })),
      );
    }
    this.captchaSiteKey = siteKey;

    const alias = args.inbound
      ? (args.inbound.alias ?? defaultAlias(args.app, args.stage))
      : undefined;

    const recordOf = (
      sha: string,
      sk: string,
      sealed: string,
    ): ClientRecord => ({
      v: MAIL_WIRE_VERSION,
      clientId: this.clientId,
      displayName: args.displayName,
      tokenSha256: [sha],
      origins: args.origins,
      thanksUrl: args.thanksUrl,
      privacyUrl: args.privacyUrl,
      notify: args.notify,
      recipients: args.recipients ?? "notify",
      confirmations: args.confirmations ?? false,
      ...(alias ? { inboundAlias: alias } : {}),
      ...(args.webhook ? { webhook: args.webhook } : {}),
      forms: args.forms,
      ...(args.lists && Object.keys(args.lists).length
        ? { lists: args.lists }
        : {}),
      ...(args.limits ? { limits: args.limits } : {}),
      ...(sk ? { captchaSiteKey: sk } : {}),
      ...(sealed ? { sealed: { captchaSecret: sealed } } : {}),
    });
    // The SAME check the service runs, now, with a placeholder hash: a bad entry
    // fails while the program is built, naming the field, not at a visitor's post.
    try {
      parseRecord(recordOf("0".repeat(64), "", ""));
    } catch (e) {
      throw new Error(`MailClient \`${name}\`: ${(e as Error).message}`);
    }
    // Lists are off until `enabled: true`. An enabled list that cannot work fails the
    // program with the reasons; a disabled one only says what would still block it.
    const readiness = svc.apply((s) => {
      checkLists(
        name,
        args.lists ?? {},
        s.mailListsAvailable === undefined
          ? undefined
          : s.mailListsAvailable !== "false",
        (message) => void pulumi.log.info(message, this),
      );
      return true;
    });
    this.record = pulumi
      .all([tokenSha, siteKey, sealedCaptcha, readiness])
      .apply(([sha, sk, sealed]) =>
        JSON.stringify(parseRecord(recordOf(sha, sk, sealed))),
      );

    new cloudflare.WorkersKv(
      `${name}-record`,
      {
        accountId: args.accountId,
        namespaceId: svc.mailRegistryId,
        keyName: registryKey(this.clientId),
        value: this.record,
      },
      { parent: this, deleteBeforeReplace: true },
    );

    if (alias) {
      new cloudflare.WorkersKv(
        `${name}-alias`,
        {
          accountId: args.accountId,
          namespaceId: svc.mailRegistryId,
          keyName: aliasKey(alias),
          value: this.clientId,
        },
        { parent: this, deleteBeforeReplace: true },
      );
      this.inboundAddress = svc.mailInboundDomain.apply((d) => {
        if (!d)
          throw new Error(
            `MailClient \`${name}\`: \`inbound\` is set but the service receives no mail`,
          );
        return `${alias}@${d}`;
      });
      // The rule's address is only known once the service's domain is: declared directly.
      new cloudflare.EmailRoutingRule(
        `${name}-inbound-rule`,
        {
          zoneId: svc.mailInboundZoneId,
          name: this.inboundAddress,
          enabled: true,
          matchers: [
            { type: "literal", field: "to", value: this.inboundAddress },
          ],
          actions: [{ type: "worker", values: [svc.mailScriptName] }],
        },
        { parent: this },
      );
      const b = args.inbound?.branded;
      if (b)
        new EmailRouting(
          `${name}-branded`,
          {
            zoneId: b.zoneId,
            ...(b.enableDomain
              ? { enable: { domain: b.address.split("@")[1]! } }
              : {}),
            rules: [{ address: b.address, worker: svc.mailScriptName }],
          },
          { parent: this },
        );
    } else {
      this.inboundAddress = pulumi.output("");
    }
    this.registerOutputs({ clientId: this.clientId });
  }

  /** Where a form posts: `{service}/v1/forms/{clientId}/{form}`. */
  formUrl(form: string): pulumi.Output<string> {
    return this.serviceUrl.apply(
      (u) => `${u}/v1/forms/${this.clientId}/${form}`,
    );
  }

  /** Where a list's sign-up form posts: `{service}/v1/lists/{clientId}/{list}/subscribe`. */
  listSubscribeUrl(list: string): pulumi.Output<string> {
    return this.serviceUrl.apply(
      (u) => `${u}/v1/lists/${this.clientId}/${list}/subscribe`,
    );
  }

  /** A list's base URL for the app's backend: `GET` counts, `/send` mails it. */
  listUrl(list: string): pulumi.Output<string> {
    return this.serviceUrl.apply(
      (u) => `${u}/v1/lists/${this.clientId}/${list}`,
    );
  }

  /** The app's runtime environment. Holds the token: `__env` only, never an output. */
  env(): Record<string, pulumi.Input<string>> {
    return {
      MAIL_SERVICE_URL: this.serviceUrl,
      MAIL_CLIENT_ID: this.clientId,
      MAIL_CLIENT_TOKEN: this.token,
      MAIL_CAPTCHA_SITE_KEY: this.captchaSiteKey,
    };
  }
}
