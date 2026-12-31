import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../../src/schema/host.ts";

export const REPO_ROOT = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
);

/** The PLACEHOLDER root public key every offline test feeds the program (a real one is minted by `host up`, never committed). */
const TEST_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPLACEHOLDERPLACEHOLDERPLACEHOLDERPLACEHOLDER factory-test";
const TEST_PRIVATE_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nPLACEHOLDER-NOT-A-REAL-KEY\n-----END OPENSSH PRIVATE KEY-----\n";

/** Every secret name a test host can ask for, with values that are recognisable in any leak. */
export const TEST_SECRETS: Record<string, string> = {
  hetznerToken: "hcloud-TOKEN-LEAK-CANARY",
  cloudflareApiKey: "cf-TOKEN-LEAK-CANARY",
  tailscaleOAuthClientId: "ts-client-id-LEAK-CANARY",
  tailscaleOAuthClientSecret: "ts-client-secret-LEAK-CANARY",
  hostSshPrivateKey: TEST_PRIVATE_KEY,
  hostSshPublicKey: TEST_PUBLIC_KEY,
  ghcrPullToken: "ghcr-TOKEN-LEAK-CANARY",
  upstashEmail: "ops@example.test",
  upstashApiKey: "upstash-KEY-LEAK-CANARY",
  R2_ACCESS_KEY_ID: "r2-access-LEAK-CANARY",
  R2_SECRET_ACCESS_KEY: "r2-secret-LEAK-CANARY",
  gatewayGithubClientId: "gh-oauth-id",
  gatewayGithubClientSecret: "gh-oauth-secret-LEAK-CANARY",
  gatewayBridgeSecret: "bridge-LEAK-CANARY",
  gatewayAppId: "1234567",
  gatewayAppPrivateKey: "gateway-app-key-LEAK-CANARY",
  gatewayAccessKeyId: "gateway-access-LEAK-CANARY",
  gatewaySecretAccessKey: "gateway-secret-LEAK-CANARY",
  gatewayInternalSecret: "gateway-internal-LEAK-CANARY",
  gatewayHookSecret: "gateway-hook-LEAK-CANARY",
  gatewayConnectKey: "gateway-connect-key-LEAK-CANARY",
  gatewayToolsSecret: "gateway-tools-LEAK-CANARY",
};

/** The values that must NEVER appear in cloud-init, an output or an argv. */
export const LEAK_CANARIES = Object.values(TEST_SECRETS).filter(
  (v) => v.includes("LEAK-CANARY") || v.includes("PRIVATE KEY"),
);

export function loadSpec(file: string): HostSpec {
  return HostSpecSchema.parse(yaml.parse(fs.readFileSync(file, "utf8")));
}

/** The committed clankerlabs host id — `hosts/<id>.yml`, the stack name's last segment, the Tailscale device. */
export const DEV_HOST_ID = "dev-host";
/** `<app>/<id>` — the committed host's stack name in the orchestrator state: the app its own spec names. */
export function devHostStack(): string {
  return `${clankerlabsSpec().state.app}/${DEV_HOST_ID}`;
}

/** hosts/dev-host.yml — the committed clankerlabs host (gateway block, legacy names, orchestrator state and secrets). */
export function clankerlabsSpec(): HostSpec {
  return loadSpec(path.join(REPO_ROOT, ".hq", "hosts", `${DEV_HOST_ID}.yml`));
}

/**
 * examples/.hq/hosts/acme.yml — a Hetzner host with a gateway block, orchestrator state and secrets: the shape of the
 * committed host, in a file the public copy carries too. A test that runs in the copy reads this, never `.hq/`.
 */
export function exampleHostSpec(): HostSpec {
  return loadSpec(path.join(REPO_ROOT, "examples", ".hq", "hosts", "acme.yml"));
}

/** test/fixtures/manifests/hosts/acme-hel1.yml — a fresh host. */
export function freshSpec(overrides: Partial<HostSpecInput> = {}): HostSpec {
  const raw = yaml.parse(
    fs.readFileSync(
      path.join(
        import.meta.dirname,
        "..",
        "fixtures",
        "manifests",
        "hosts",
        "acme-hel1.yml",
      ),
      "utf8",
    ),
  );
  return HostSpecSchema.parse({ ...raw, ...overrides });
}

export const localHost = (over: Record<string, unknown> = {}) =>
  HostSpecSchema.parse({
    id: "local",
    namePrefix: "local",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local" },
    ingress: { provider: "none" },
    access: { provider: "none" },
    image: { namespace: "localhost/hq" },
    secrets: { provider: "orchestrator" },
    state: { backend: "file" },
    ...over,
  } as HostSpecInput);

export const hostIssues = (input: Record<string, unknown>) =>
  (HostSpecSchema.safeParse(input).error?.issues ?? []).map(
    (i) => `${i.path.join(".")}: ${i.message}`,
  );

export const withIngress = (base: HostSpec, patch: object): HostSpec =>
  HostSpecSchema.parse({ ...JSON.parse(JSON.stringify(base)), ...patch });
