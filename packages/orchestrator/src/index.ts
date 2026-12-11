import { app } from "./app.js";
import { presets } from "./presets.js";
import { transform } from "./transform.js";
import { hostnames } from "./hostnames.js";
import { Bucket } from "./components/bucket.js";
import { DnsRecord } from "./components/dns-record.js";
import { GeneratedSecret } from "./components/generated-secret.js";
import { Hyperdrive } from "./components/hyperdrive.js";
import { SecretsStore } from "./components/secrets-store.js";
import { Server } from "./components/server.js";
import { Postgres } from "./components/postgres.js";
import { StaticSite } from "./components/static-site.js";
import { Worker } from "./components/worker.js";
import { EmailRouting } from "./components/email-routing.js";
import { MailService } from "./components/mail-service.js";
import {
  MailClient,
  mailServiceEdges,
  mailServiceFrom,
} from "./components/mail-client.js";

export type {
  HostDnsTarget,
  HostFirewallRule,
  HostProvider,
  HostProviderContext,
  Later,
} from "./host-provider.js";
export type { PostgresArgs } from "./components/postgres.js";
export type { HyperdriveArgs } from "./components/hyperdrive.js";
export type { SecretsStoreArgs } from "./components/secrets-store.js";
export type { ServerArgs } from "./components/server.js";
export type {
  DurableObjectMigration,
  WorkerArgs,
} from "./components/worker.js";
export { REPO_ROOT_ENV, resolveRepoPath } from "./components/worker.js";
export type {
  EmailRoutingArgs,
  EmailRoutingRuleArgs,
} from "./components/email-routing.js";
export type {
  MailOutbound,
  MailServiceArgs,
  MailServiceOutputs,
} from "./components/mail-service.js";
export {
  FRAMEWORK_ROOT_ENV,
  MAIL_SERVICE_OUTPUTS,
} from "./components/mail-service.js";
export type {
  MailClientArgs,
  MailServiceReadOptions,
  MailServiceRef,
} from "./components/mail-client.js";
export type {
  ClientLimits,
  ClientRecord,
  FormDefinition,
  FormField,
  ListDefinition,
  MailErrorCode,
  WebhookPayload,
} from "./mail/contract.js";
export { SECRET_GENERATORS } from "./app.js";
export type {
  ReplicaDeclaration,
  ReplicaMode,
  ReplicaValueKey,
} from "./replicator-config.js";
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
} from "./app.js";
export {
  CROSS_OUTPUTS_ENV,
  classifyStage,
  isPreviewStage,
  makeContext,
  outputEdges,
  outputKey,
  previewStageName,
  previewTtlMs,
  stageProtects,
} from "./app.js";
export type { HostnameRules } from "./hostnames.js";
export { MANAGED_BY, DURABLE_SCRIPT_SUFFIX } from "./tags.js";
export type { SiteConventions } from "./presets.js";
export type { Transform, TransformArgs, TransformResult } from "./transform.js";
export type { ComponentRule, PolicyData } from "./policy.js";
export { POLICY_ENV, PolicyError, activePolicy } from "./policy.js";

/**
 * The framework, as one namespace: `orchestrator.app(...)` for the config and a
 * component per kind of resource. A repository's `orchestrator.config.ts`
 * is `export default orchestrator.app({ name, stages, run })`.
 */
export const orchestrator = {
  app,
  hostnames,
  presets,
  transform,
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
