import {
  ContainerConfigSchema,
  type ContainerConfigInput,
} from "../../src/schema/container-config.js";

/** Normalized container config fixtures; these are not user-facing file formats. */
export type ContainerFixture = "engineer" | "minimal";

export function containerConfigInput(
  fixture: ContainerFixture = "engineer",
): ContainerConfigInput {
  if (fixture === "minimal") {
    return {
      version: 1,
      repo: {
        name: "widgets",
        path: "/home/developer/widgets",
        user: "developer",
      },
      host: { ref: "./hosts/acme-direct.yml" },
      image: { base: "ghcr.io/clankerlabs/factory-base:1" },
      access: { github: { users: ["alice", "bob"] } },
      hostnames: {
        default: "{user}-{repo}.{zone}",
        port: "{port}-{user}-{repo}.{zone}",
      },
      ports: [
        {
          port: 8080,
          name: "web",
          public: true,
          default: true,
          health: "/healthz",
        },
      ],
      env: { static: { NODE_ENV: "development" } },
    };
  }

  return {
    version: 1,
    repo: {
      name: "acme-app",
      url: "https://github.com/acme/acme-app",
      defaultBranch: "develop",
      path: "/home/developer/acme-app",
      user: "developer",
    },
    host: { ref: "./hosts/acme-hel1.yml" },
    image: {
      base: "ghcr.io/clankerlabs/factory-base:1",
      ref: "ghcr.io/acme/acme-app:factory",
    },
    access: {
      github: { org: "acme" },
      ssh: {
        keySource: "sshid",
        users: { alice: { sshid: "alice-passkeys" } },
      },
      tailscale: { hostname: "dev-{user}" },
    },
    hostnames: {
      default: "dev-{user}.{zone}",
      port: "{port}-dev-{user}.{zone}",
    },
    ports: [
      {
        port: 5000,
        name: "server",
        public: true,
        default: true,
        health: "/api/health/ready",
      },
      {
        port: 8081,
        name: "expo",
        public: true,
        pathRouted: true,
        pathPrefixes: ["/_expo", "/assets", "/hot"],
        pathRegexps: ["\\.(bundle|map)$"],
      },
      { port: 3000, name: "executor", public: false },
      { port: 8787, name: "marketplace", public: true },
    ],
    services: {
      postgres: {
        databases: ["acme_dev"],
        exports: { DATABASE_URL: "acme_dev" },
      },
      procfile: "Procfile.dev",
      primary: "server",
    },
    resources: {
      r2: [
        {
          name: "acme-storage",
          exports: {
            endpoint: "R2_ENDPOINT",
            accessKeyId: "R2_ACCESS_KEY_ID",
            secretAccessKey: "R2_SECRET_ACCESS_KEY",
            bucket: "R2_BUCKET_NAME",
          },
        },
      ],
      upstash: [
        {
          name: "acme-redis",
          exports: {
            restUrl: "UPSTASH_REDIS_REST_URL",
            restToken: "UPSTASH_REDIS_REST_TOKEN",
          },
        },
      ],
    },
    env: {
      static: { NODE_ENV: "development", PORT: "5000" },
      templated: {
        PUBLIC_DOMAIN: "{hostname}",
        MARKETPLACE_WORKER_URL: "https://{port:marketplace}",
        CLOUDFLARE_ACCOUNT_ID: "{host:accountId}",
      },
      secrets: ["APP_SECRET", "STRIPE_KEY"],
      computed: [
        {
          script: "scripts/resolve-template.sh",
          exports: ["SANDBOX_TEMPLATE"],
        },
      ],
    },
    hooks: {
      env: ["FACTORY_BROKER_SECRET"],
      provision: ["npm ci"],
      sync: ["npm run db:migrate"],
    },
    features: { innerDocker: true, mosh: true },
    coordination: { actorLabel: "dev-{user}" },
    sync: { branch: "develop", restart: ["server"] },
  };
}

export function containerConfig(fixture: ContainerFixture = "engineer") {
  return ContainerConfigSchema.parse(containerConfigInput(fixture));
}
