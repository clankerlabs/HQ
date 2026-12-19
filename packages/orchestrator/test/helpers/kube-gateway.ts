import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { gatewayEnv, type GatewayEnv } from "../../src/host/gateway.js";
import { renderTemplate } from "../../src/init.js";
import { HostSpecSchema, type HostSpec } from "../../src/schema/host.js";
import { REPO_ROOT } from "./specs.js";

/**
 * The host the kubernetes runtime's gateway tests run: what `init host --profile kind --gateway` writes
 * (`templates/hosts/kind.yml.tpl`), with the gateway on a registry image unless a test says otherwise,
 * and the values the host resolves for it on the runner (`gatewayEnv`), credentials as recognisable canaries.
 */
const TEMPLATE = fs.readFileSync(
  path.join(REPO_ROOT, "packages/orchestrator/templates/hosts/kind.yml.tpl"),
  "utf8",
);

export const GATEWAY_SECRET_CANARIES: Readonly<Record<string, string>> = {
  gatewayBridgeSecret: "broker-key-LEAK-CANARY-abcdefghijklmnop",
  gatewayAppId: "1234567",
  gatewayAppPrivateKey: "app-key-LEAK-CANARY",
  gatewayGithubClientId: "Iv1.client-id",
  gatewayGithubClientSecret: "client-secret-LEAK-CANARY",
};

/** A kind host with a gateway; `over` is merged over the parsed file. */
export function kindGatewayHost(
  over: Record<string, unknown> = {},
  opts: { app?: boolean } = {},
): HostSpec {
  const base = yaml.parse(
    renderTemplate(TEMPLATE, {
      id: "local",
      app: "local-host",
      gateway: "1",
      gatewayTag: "v1.0.0",
    }),
  ) as Record<string, unknown>;
  const gateway = base.gateway as Record<string, unknown>;
  if (opts.app === false) delete gateway.app;
  return HostSpecSchema.parse({
    ...base,
    image: { namespace: "ghcr.io/acme", signedBy: "acme/hq@main" },
    ...over,
  });
}

/** What the runner resolves for the host's gateway. */
export function kindGatewayValues(spec: HostSpec): GatewayEnv {
  return gatewayEnv(spec, GATEWAY_SECRET_CANARIES, ["acme/hello"]);
}
