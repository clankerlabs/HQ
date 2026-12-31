import { app } from "./app/app.ts";
import { hostnames } from "./app/hostnames.ts";
import { Bucket } from "./components/bucket.ts";
import { DnsRecord } from "./components/dns-record.ts";
import { GeneratedSecret } from "./components/generated-secret.ts";
import { Hyperdrive } from "./components/hyperdrive.ts";
import { SecretsStore } from "./components/secrets-store.ts";
import { Server } from "./components/server.ts";
import { Postgres } from "./components/postgres.ts";
import { StaticSite } from "./components/static-site.ts";
import { Worker } from "./components/worker.ts";
import { EmailRouting } from "./components/email-routing.ts";
import { MailService } from "./components/mail-service.ts";
import {
  MailClient,
  mailServiceEdges,
  mailServiceFrom,
} from "./components/mail-client.ts";

export type {
  HostDnsTarget,
  HostProvider,
  HostProviderContext,
  Later,
} from "./host/host-provider.ts";
export type { PostgresArgs } from "./components/postgres.ts";
export type { HyperdriveArgs } from "./components/hyperdrive.ts";
export type { SecretsStoreArgs } from "./components/secrets-store.ts";
export type { ServerArgs } from "./components/server.ts";
export type {
  DurableObjectMigration,
  WorkerArgs,
} from "./components/worker.ts";
export { REPO_ROOT_ENV, resolveRepoPath } from "./components/worker.ts";
export type {
  EmailRoutingArgs,
  EmailRoutingRuleArgs,
} from "./components/email-routing.ts";
export type {
  MailOutbound,
  MailServiceArgs,
  MailServiceOutputs,
} from "./components/mail-service.ts";
export {
  FRAMEWORK_ROOT_ENV,
  MAIL_SERVICE_OUTPUTS,
} from "./components/mail-service.ts";
export type {
  MailClientArgs,
  MailServiceReadOptions,
  MailServiceRef,
} from "./components/mail-client.ts";
export type {
  ClientLimits,
  ClientRecord,
  FormDefinition,
  FormField,
  ListDefinition,
  MailErrorCode,
  WebhookPayload,
} from "./mail/contract.ts";
export { SECRET_GENERATORS } from "./app/app.ts";
export type {
  ReplicaDeclaration,
  ReplicaMode,
  ReplicaValueKey,
} from "./replicator/targets.ts";
export type {
  StaticEnvironment,
  StaticPublish,
  StaticTarget,
  StaticTargetEnvironment,
  SecretDeclaration,
  SecretGenerator,
  AppDefinition,
  StandardDeclaration,
  StandardExemption,
  StandardOwn,
  OutputRef,
  Outputs,
  PreviewOptions,
  RunContext,
  StageKind,
  StageOptions,
  TerraformStage,
} from "./app/app.ts";
export {
  CROSS_OUTPUTS_ENV,
  classifyStage,
  describeTerraform,
  isPreviewStage,
  makeContext,
  outputEdges,
  outputKey,
  previewStageName,
  previewTtlMs,
  stageProtects,
} from "./app/app.ts";
export type { HostnameRules } from "./app/hostnames.ts";
export { MANAGED_BY, DURABLE_SCRIPT_SUFFIX } from "./app/tags.ts";
export type { ComponentRule, PolicyData } from "./app/policy.ts";
export { POLICY_ENV, PolicyError, activePolicy } from "./app/policy.ts";

/**
 * The framework, as one namespace: `orchestrator.app(...)` for the config and a
 * component per kind of resource. A repository's `orchestrator.config.ts`
 * is `export default orchestrator.app({ name, stages, run })`.
 */
export const orchestrator = {
  app,
  hostnames,
  Bucket,
  DnsRecord,
  GeneratedSecret,
  Hyperdrive,
  SecretsStore,
  Server,
  Postgres,
  StaticSite,
  Worker,
  EmailRouting,
  MailService,
  MailClient,
  mailServiceEdges,
  mailServiceFrom,
};
