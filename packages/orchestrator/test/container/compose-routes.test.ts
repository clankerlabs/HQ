import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  planContainer,
  planPod,
  VOLUME_KEYS,
  type PodPlan,
} from "../../src/plan.js";
import {
  composeDocument,
  containerName,
  podComposeDocument,
  podLockMountPath,
  POD_NET_IMAGE,
  renderCompose,
  renderPodCompose,
  type PodComposeInput,
} from "../../src/container/compose.js";
import {
  AUTH_ROUTER_PRIORITY,
  pathRule,
  POD_AUTH_MIDDLEWARE,
  podPublicHostnames,
  portAuth,
  publicHostnames,
  renderMemberRoutes,
  renderRoutes,
  routesDocument,
  type TraefikDocument,
} from "../../src/container/routes.js";
import {
  containerPaths,
  concurrencyKey,
  podPaths,
} from "../../src/container/layout.js";
import { RESERVED_ENV } from "../../src/schema/container-config.js";
import { acmeHost, memberFile, podRead } from "../helpers/pod-read.js";
import { loadInput } from "./helpers.js";

const GOLDEN_DIR = path.join(__dirname, "..", "fixtures", "golden");

/**
 * A two-member + one-workspace pod for alice: `hello` (3000,
 * the apex, a container-local Redis with the REST proxy, a private 9229),
 * `other` (4321 the apex + a public `docs` port on its own name), and the
 * `notes` workspace clone. Every member's compose input carries the
 * reserved names a real provision would write to its `compose.env`.
 */
function alicePod(
  opts: {
    workspace?: boolean;
    /** `pod.siblings` (default true). */
    siblings?: boolean;
    /** `repos[].pod.sibling` for acme/other (default true). */
    otherSibling?: boolean;
    /** More of the fleet's `pod:` block (`limits`, `sudo`, `tailnet`). */
    pod?: Record<string, unknown>;
  } = {},
): {
  pod: PodPlan;
  input: PodComposeInput;
} {
  const hello = memberFile(
    3000,
    "web",
    {
      forwardPorts: [3000, 9229],
      portsAttributes: {
        "3000": { label: "web" },
        "9229": { label: "inspector" },
      },
    },
    {
      ports: { web: { public: true, default: true, health: "/healthz" } },
      services: {
        redis: {
          exports: {
            url: "REDIS_URL",
            restUrl: "REDIS_REST_URL",
            restToken: "REDIS_REST_TOKEN",
          },
        },
      },
    },
  );
  const other = memberFile(
    4321,
    "site",
    {
      forwardPorts: [4321, 4400],
      portsAttributes: { "4321": { label: "site" }, "4400": { label: "docs" } },
    },
    {
      ports: {
        site: { public: true, default: true },
        docs: { public: true },
      },
    },
  );
  const read = podRead(
    [
      { slug: "acme/hello", text: hello },
      { slug: "acme/other", text: other, sibling: opts.otherSibling ?? true },
      ...(opts.workspace === false ? [] : [{ slug: "acme/notes" }]),
    ],
    {
      pod: {
        default: "acme/other",
        ...(opts.siblings === undefined ? {} : { siblings: opts.siblings }),
        ...(opts.pod ?? {}),
      },
    },
  );
  const spec = acmeHost();
  const pod = planPod(read, "alice", spec);
  const paths = podPaths(spec, pod.project);
  const input: PodComposeInput = {
    pod,
    paths,
    members: pod.members.map((m) => {
      const r = read.repos.find((x) => x.slug === m.slug)!;
      if (r.kind !== "container" || r.devcontainer.status !== "resolved")
        throw new Error(`fixture member ${m.slug} did not resolve`);
      return {
        member: m,
        manifest: r.devcontainer.manifest,
        paths: paths.member(m.service),
        reservedNames: [
          "FACTORY_USER",
          "FACTORY_BROKER_SECRET",
          "FACTORY_POD_ROLE",
          "FACTORY_POD_FILE",
          "FACTORY_SSH_PORT",
        ],
      };
    }),
  };
  return { pod, input };
}

type Service = Record<string, unknown> & {
  volumes?: string[];
  environment?: Record<string, string>;
  env_file?: string[];
};

/**
 * The generated compose and Traefik documents — the port of
 * `deploy/docker-compose.dev-env.yml` + `deploy/bin/generate-port-config.sh`
 * and of the contract a legacy `dev-host-container-workflow.test.ts`
 * pinned on the old workflow, restated over generated OUTPUT rather than
 * workflow text.
 */
/** What every sidecar of a pod carries (compose.ts `hardenSidecar`). */
const SIDECAR = {
  cap_drop: ["ALL"],
  cap_add: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"],
  security_opt: ["no-new-privileges:true"],
  pids_limit: 512,
};
/** ... and its memory (also swap) ceiling, by what it is. */
const mem = (m: string) => ({ mem_limit: m, memswap_limit: m });

describe("generated compose (legacy NAMES, never legacy state)", () => {
  it("project dev-{user}, service app, container dev-{user}-app-1, and EXACTLY the five legacy volume keys", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const doc = composeDocument({
      manifest: input.manifest,
      plan,
      containerDir: "/opt/factory/containers/dev-alice",
      reservedNames: ["FACTORY_USER", "FACTORY_BROKER_SECRET"],
    }) as {
      name: string;
      services: Record<
        string,
        {
          volumes: string[];
          environment: Record<string, string>;
          networks: string[];
        }
      >;
      volumes: Record<string, unknown>;
    };
    expect(doc.name).toBe("dev-alice");
    expect(Object.keys(doc.services)).toEqual(["app"]);
    expect(containerName(plan.project)).toBe("dev-alice-app-1");
    expect(Object.keys(doc.volumes)).toEqual([
      "repo-data",
      "postgres-data",
      "tailscale-state",
      "ssh-keys",
      "docker-data",
    ]);
    expect(Object.keys(doc.volumes)).toEqual([...VOLUME_KEYS]);
    // Mounted where the legacy compose mounted them (repo.path, PGDATA parent, tailscale state, ~/.ssh, inner docker).
    expect(doc.services.app!.volumes).toEqual([
      "repo-data:/home/developer/acme-app",
      "postgres-data:/var/lib/postgresql",
      "tailscale-state:/var/lib/tailscale",
      "ssh-keys:/home/developer/.ssh",
      "docker-data:/var/lib/docker",
      "/opt/factory/containers/dev-alice/manifest.json:/opt/factory/manifest.json:ro",
      "/opt/factory/containers/dev-alice/env:/opt/factory/env:ro",
    ]);
    expect(doc.services.app!.networks).toEqual(["front"]);
  });

  it("{user}-{repo} project for the multi-repo default", async () => {
    const input = await loadInput("minimal", "bob");
    const plan = planContainer(input.manifest, input.spec, "bob", input.zone);
    expect(plan.project).toBe("bob-widgets");
    expect(containerName(plan.project)).toBe("bob-widgets-app-1");
  });

  it("environment is FACTORY_MANIFEST + FACTORY_ENV_FILE + `${NAME:-}` for each reserved name — nothing from env.*", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const doc = composeDocument({
      manifest: input.manifest,
      plan,
      containerDir: "/x",
      reservedNames: [
        "FACTORY_USER",
        "TAILSCALE_AUTH_KEY",
        "FACTORY_BROKER_SECRET",
      ],
    }) as { services: { app: { environment: Record<string, string> } } };
    expect(doc.services.app.environment).toEqual({
      FACTORY_MANIFEST: "/opt/factory/manifest.json",
      FACTORY_ENV_FILE: "/opt/factory/env",
      FACTORY_USER: "${FACTORY_USER:-}",
      TAILSCALE_AUTH_KEY: "${TAILSCALE_AUTH_KEY:-}",
      FACTORY_BROKER_SECRET: "${FACTORY_BROKER_SECRET:-}",
    });
    expect(() =>
      composeDocument({
        manifest: input.manifest,
        plan,
        containerDir: "/x",
        reservedNames: ["APP_SECRET"],
      }),
    ).toThrow("`APP_SECRET` is not a reserved name");
  });

  it("image.ref wins over image.base; runtime only when given; the YAML round-trips and interpolation survives quoting", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const text = renderCompose({
      manifest: input.manifest,
      plan,
      containerDir: "/opt/factory/containers/dev-alice",
      runtime: "sysbox-runc",
      reservedNames: ["FACTORY_USER"],
    });
    expect(text.startsWith("# docker-compose.dev-alice.yml — GENERATED")).toBe(
      true,
    );
    const doc = yaml.parse(text);
    expect(doc.services.app.image).toBe("ghcr.io/acme/acme-app:factory");
    expect(doc.services.app.runtime).toBe("sysbox-runc");
    expect(doc.services.app.pull_policy).toBe("always");
    expect(doc.services.app.restart).toBe("unless-stopped");
    expect(doc.services.app.cap_add).toEqual(["NET_ADMIN"]);
    expect(doc.services.app.devices).toEqual(["/dev/net/tun:/dev/net/tun"]);
    expect(doc.services.app.environment.FACTORY_USER).toBe("${FACTORY_USER:-}");
    // The container's OWN network, labelled so a converge finds it; never the
    // shared bridge the proxy and the gateway are on.
    expect(doc.networks).toEqual({
      front: {
        name: "dev-alice-front",
        labels: { "replicator.front": "1" },
      },
    });

    const minimal = await loadInput("minimal", "bob");
    const mplan = planContainer(
      minimal.manifest,
      minimal.spec,
      "bob",
      minimal.zone,
    );
    const mdoc = yaml.parse(
      renderCompose({
        manifest: minimal.manifest,
        plan: mplan,
        containerDir: "/x",
        reservedNames: [],
      }),
    );
    expect(mdoc.services.app.image).toBe("ghcr.io/clankerlabs/factory-base:1");
    expect(mdoc.services.app.runtime).toBeUndefined();
  });
});

describe("generated Traefik routes", () => {
  it("legacy router names, backtick rules, priority 100 on the path router, services on {project}-app-1, nothing for private ports", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const doc = routesDocument(input.manifest, plan);
    expect(Object.keys(doc.http.routers)).toEqual([
      "dev-alice",
      "dev-alice-cn-auth",
      "dev-alice-expo-paths",
      "dev-alice-marketplace",
      "dev-alice-marketplace-cn-auth",
    ]);
    expect(doc.http.routers["dev-alice"]).toEqual({
      rule: "Host(`dev-alice.acme.example`)",
      entryPoints: ["web"],
      middlewares: ["pod-auth@file"],
      service: "dev-alice-svc",
    });
    expect(doc.http.routers["dev-alice-expo-paths"]).toEqual({
      rule: "Host(`dev-alice.acme.example`) && (PathPrefix(`/_expo`) || PathPrefix(`/assets`) || PathPrefix(`/hot`) || PathRegexp(`\\.(bundle|map)$`))",
      priority: 100,
      entryPoints: ["web"],
      middlewares: ["pod-auth@file"],
      service: "dev-alice-expo-paths-svc",
    });
    expect(doc.http.routers["dev-alice-marketplace"]!.rule).toBe(
      "Host(`marketplace-dev-alice.acme.example`)",
    );
    expect(doc.http.services).toEqual({
      "dev-alice-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-app-1:5000" }] },
      },
      "dev-alice-expo-paths-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-app-1:8081" }] },
      },
      "dev-alice-marketplace-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-app-1:8787" }] },
      },
    });
    // The private executor port (3000) is nowhere.
    expect(JSON.stringify(doc)).not.toContain(":3000");
    expect(JSON.stringify(doc)).not.toContain("executor");
    // No TLS anywhere: the tunnel terminates it (web entrypoint only).
    expect(JSON.stringify(doc)).not.toMatch(/tls|certresolver|websecure/);
  });

  it("the rendered YAML parses back to the same document, and the rule keeps its backslash", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const text = renderRoutes(input.manifest, plan);
    expect(text.startsWith("# dev-alice.yml — Traefik routes for alice")).toBe(
      true,
    );
    expect(yaml.parse(text)).toEqual(routesDocument(input.manifest, plan));
    expect(
      yaml.parse(text).http.routers["dev-alice-expo-paths"].rule,
    ).toContain("PathRegexp(`\\.(bundle|map)$`)");
  });

  it("pathRule composes prefixes then regexps", () => {
    expect(
      pathRule("h.example", { pathPrefixes: ["/a"], pathRegexps: ["x$"] }),
    ).toBe("Host(`h.example`) && (PathPrefix(`/a`) || PathRegexp(`x$`))");
  });

  it("publicHostnames is the DNS record set: default + each public subdomain, once, no private, no path duplicate", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    expect(publicHostnames(plan)).toEqual([
      "dev-alice.acme.example",
      "marketplace-dev-alice.acme.example",
    ]);
  });
});

describe("host layout for a container", () => {
  it("every file under ${hostDir}/containers/<project>, the route in dynamic/, the lock beside them; the concurrency key is container:{host}:{user}:{repo}", async () => {
    const input = await loadInput("engineer", "alice");
    expect(containerPaths(input.spec, "dev-alice")).toEqual({
      dir: "/opt/factory/containers/dev-alice",
      compose: "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml",
      manifest: "/opt/factory/containers/dev-alice/manifest.json",
      record: "/opt/factory/containers/dev-alice/container.json",
      envFile: "/opt/factory/containers/dev-alice/env",
      composeEnv: "/opt/factory/containers/dev-alice/compose.env",
      routes: "/opt/factory/dynamic/dev-alice.yml",
      lock: "/opt/factory/containers/.dev-alice.lock",
    });
    expect(concurrencyKey("acme-hel1", "alice", "acme-app")).toBe(
      "container:acme-hel1:alice:acme-app",
    );
  });

  it("a POD's files: the legacy project dir + lock, net.env, routes/<svc>.yml per member, <svc>/{manifest.json,env,compose.env,redis.env}, the .tmp beside the ONE loaded file; the pod mutex has no repo", async () => {
    const input = await loadInput("engineer", "alice");
    const p = podPaths(input.spec, "dev-alice");
    expect({ ...p, member: undefined, egress: undefined }).toEqual({
      dir: "/opt/factory/containers/dev-alice",
      compose: "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml",
      record: "/opt/factory/containers/dev-alice/container.json",
      egressSlots: "/opt/factory/egress-slots",
      lock: "/opt/factory/containers/.dev-alice.lock",
      netEnv: "/opt/factory/containers/dev-alice/net.env",
      routesDir: "/opt/factory/containers/dev-alice/routes",
      dynamicDir: "/opt/factory/dynamic",
      routesTmp: "/opt/factory/dynamic/.dev-alice.yml.tmp",
      routes: "/opt/factory/dynamic/dev-alice.yml",
      member: undefined,
      egress: undefined,
    });
    expect({ ...p.egress, secret: undefined, fallback: undefined }).toEqual({
      dir: "/opt/factory/containers/dev-alice/_egress",
      config: "/opt/factory/containers/dev-alice/_egress/proxy.yaml",
      caCert: "/opt/factory/containers/dev-alice/_egress/ca.crt",
      caKey: "/opt/factory/containers/dev-alice/_egress/ca.key",
      secretsDir: "/opt/factory/containers/dev-alice/_egress/secrets",
      secret: undefined,
      managementEnv: "/opt/factory/containers/dev-alice/_egress/management.env",
      connectMap: "/opt/factory/containers/dev-alice/_egress/connect.json",
      fallbackDir: "/opt/factory/containers/dev-alice/_egress/fallback",
      fallback: undefined,
    });
    expect(p.egress.secret("NPM_TOKEN")).toBe(
      "/opt/factory/containers/dev-alice/_egress/secrets/NPM_TOKEN",
    );
    expect(p.egress.fallback("NPM_TOKEN")).toBe(
      "/opt/factory/containers/dev-alice/_egress/fallback/NPM_TOKEN",
    );
    expect(p.member("web")).toEqual({
      dir: "/opt/factory/containers/dev-alice/web",
      manifest: "/opt/factory/containers/dev-alice/web/manifest.json",
      envFile: "/opt/factory/containers/dev-alice/web/env",
      composeEnv: "/opt/factory/containers/dev-alice/web/compose.env",
      redisEnv: "/opt/factory/containers/dev-alice/web/redis.env",
      s3Env: "/opt/factory/containers/dev-alice/web/s3.env",
      routes: "/opt/factory/containers/dev-alice/routes/web.yml",
    });
    // The pod takes the v1 project's dir, compose path, record and lock.
    const v1 = containerPaths(input.spec, "dev-alice");
    expect([p.dir, p.compose, p.record, p.lock, p.routes]).toEqual([
      v1.dir,
      v1.compose,
      v1.record,
      v1.lock,
      v1.routes,
    ]);
    expect(concurrencyKey("acme-hel1", "alice")).toBe(
      "container:acme-hel1:alice",
    );
    // What factory-pod-select opens inside net: dirname(host dir)/.<project>.lock.
    expect(podLockMountPath("dev-alice")).toBe(
      "/opt/factory/pod/.dev-alice.lock",
    );
  });
});

describe("the pod compose", () => {
  it("renders byte-identically to its golden (two members, one workspace, a redis member)", () => {
    const { input } = alicePod();
    const file = path.join(GOLDEN_DIR, "pod-dev-alice.compose.yml");
    const text = renderPodCompose(input);
    if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
    expect(text).toBe(fs.readFileSync(file, "utf8"));
    expect(yaml.parse(text)).toEqual(podComposeDocument(input));
  });

  it("never pulls an image built on the host's machine (localhost/), and pulls every other one", () => {
    const { input } = alicePod();
    const doc = podComposeDocument({
      ...input,
      netImage: "localhost/hq/factory-base:1",
    }) as { services: Record<string, Service> };
    expect(doc.services.net!.pull_policy).toBe("never");
    expect(doc.services.hello!.pull_policy).toBe("always");
  });

  it("net owns the namespace: base image, NET_ADMIN + tun, traefik-public, the healthcheck on the shared host keys + front door, net.env, and the rw pod/dynamic/LOCK mounts", () => {
    const { input, pod } = alicePod();
    const doc = podComposeDocument(input) as {
      name: string;
      services: Record<string, Service>;
      networks: Record<string, unknown>;
      volumes: Record<string, unknown>;
    };
    expect(doc.name).toBe("dev-alice");
    expect(Object.keys(doc.services)).toEqual([
      "net",
      "hello",
      "hello-redis",
      "hello-redis-rest",
      "other",
    ]);
    const net = doc.services.net!;
    expect(net).toMatchObject({
      image: "ghcr.io/clankerlabs/factory-base:1",
      pull_policy: "always",
      restart: "unless-stopped",
      environment: {
        FACTORY_POD_ROLE: "net",
        FACTORY_POD_FILE: "/opt/factory/pod.json",
        FACTORY_SUDO: "none",
        FACTORY_TAILNET: "deny",
      },
      env_file: ["/opt/factory/containers/dev-alice/net.env"],
      // The one container that holds NET_ADMIN (and NET_RAW, for iptables).
      cap_drop: ["ALL"],
      cap_add: expect.arrayContaining(["NET_ADMIN", "NET_RAW"]),
      security_opt: ["no-new-privileges:true"],
      pids_limit: 512,
      mem_limit: "256m",
      memswap_limit: "256m",
      devices: ["/dev/net/tun:/dev/net/tun"],
      // The pod's OWN network: Traefik joins it; no other pod is on it.
      networks: ["front"],
      healthcheck: {
        test: [
          "CMD-SHELL",
          "test -f /opt/factory/pod/state/hostkeys/ssh_host_ed25519_key && test -f /opt/factory/pod/state/front-door.applied",
        ],
        interval: "5s",
        retries: 36,
      },
    });
    expect(POD_NET_IMAGE).toBe("ghcr.io/clankerlabs/factory-base:1");
    expect(net.volumes).toEqual([
      "tailscale-state:/var/lib/tailscale",
      "pod-state:/opt/factory/pod/state",
      "pod-requests:/opt/factory/pod/requests",
      "/opt/factory/containers/dev-alice:/opt/factory/pod/host",
      "/opt/factory/dynamic:/opt/factory/pod/dynamic",
      // The LOCK FILE erratum: a bind mount of the file, so the flock in net
      // is the engine's flock on the host.
      "/opt/factory/containers/.dev-alice.lock:/opt/factory/pod/.dev-alice.lock",
      "/opt/factory/containers/dev-alice/container.json:/opt/factory/pod.json:ro",
    ]);
    expect(net.network_mode).toBeUndefined();
    expect(net.depends_on).toBeUndefined();
    expect(doc.networks).toEqual({
      front: {
        name: "dev-alice-front",
        labels: { "replicator.front": "1" },
      },
    });
    // Never the host-wide bridge every pod and the gateway share.
    expect(JSON.stringify(doc)).not.toContain("traefik-public");
    expect(Object.keys(doc.volumes)).toEqual(pod.volumes);
    expect(Object.keys(doc.volumes)).toEqual([
      "tailscale-state",
      "pod-state",
      "pod-requests",
      "workspace-data",
      "hello-repo-data",
      "hello-postgres-data",
      "hello-ssh-keys",
      "hello-docker-data",
      "hello-redis-data",
      "other-repo-data",
      "other-postgres-data",
      "other-ssh-keys",
      "other-docker-data",
    ]);
    // A mirrored base image is an explicit override, per pod.
    const mirrored = podComposeDocument({
      ...input,
      netImage: "registry.acme.example/factory-base:1",
    }) as { services: Record<string, Service> };
    expect(mirrored.services.net!.image).toBe(
      "registry.acme.example/factory-base:1",
    );
  });

  it("every member joins net's namespace and waits for it healthy; its env is the five FACTORY_* literals + env_file compose.env; prefixed volumes, pod-state :ro + pod-requests rw, workspaces, manifest/env/record :ro; NEVER networks/cap_add/devices/runtime/TAILSCALE_AUTH_KEY/${…}", () => {
    const { input, pod } = alicePod();
    const doc = podComposeDocument(input) as {
      services: Record<string, Service>;
    };
    for (const m of pod.members) {
      const s = doc.services[m.service]!;
      expect(s.network_mode).toBe("service:net");
      expect(s.depends_on).toEqual({ net: { condition: "service_healthy" } });
      expect(s.pull_policy).toBe("always");
      expect(s.restart).toBe("unless-stopped");
      expect(s.environment).toEqual({
        FACTORY_MANIFEST: "/opt/factory/manifest.json",
        FACTORY_ENV_FILE: "/opt/factory/env",
        FACTORY_POD_ROLE: "repo",
        FACTORY_POD_FILE: "/opt/factory/pod.json",
        FACTORY_SSH_PORT: String(m.sshPort),
        // pod.sudo and pod.tailnet, resolved (the defaults here).
        FACTORY_SUDO: "none",
        FACTORY_TAILNET: "deny",
      });
      expect(s.env_file).toEqual([
        `/opt/factory/containers/dev-alice/${m.service}/compose.env`,
      ]);
      for (const k of ["networks", "devices", "runtime"])
        expect(s[k]).toBeUndefined();
      // Every capability dropped, the few a root entrypoint needs added back,
      // and never the network ones (net's alone). sudo stays usable by default.
      expect(s.cap_drop).toEqual(["ALL"]);
      expect(s.cap_add).not.toContain("NET_ADMIN");
      expect(s.cap_add).not.toContain("NET_RAW");
      expect(s.cap_add).not.toContain("SETPCAP");
      expect(s.cap_add).toEqual(
        expect.arrayContaining(["CHOWN", "SETUID", "SETGID", "SYS_CHROOT"]),
      );
      // pod.sudo is none by default: no process may gain privileges.
      expect(s.security_opt).toEqual(["no-new-privileges:true"]);
      // A process cap always; memory and cpu only when the fleet names them.
      expect(s.pids_limit).toBe(4096);
      for (const k of ["mem_limit", "memswap_limit", "cpus"])
        expect(s[k]).toBeUndefined();
    }
    expect(doc.services.hello!.environment!.FACTORY_SSH_PORT).toBe("2201");
    expect(doc.services.other!.environment!.FACTORY_SSH_PORT).toBe("2202");
    expect(doc.services.hello!.image).toBe("ghcr.io/acme/web:factory");
    expect(doc.services.hello!.volumes).toEqual([
      "hello-repo-data:/home/developer/hello",
      "hello-postgres-data:/var/lib/postgresql",
      "hello-ssh-keys:/home/developer/.ssh",
      "hello-docker-data:/var/lib/docker",
      "workspace-data:/workspace",
      // Siblings: every member's checkout in every member at
      // /workspace/<name> — the own volume a second time, the other's once.
      "hello-repo-data:/workspace/hello",
      "other-repo-data:/workspace/other",
      // pod-state is READ-ONLY in a member: net is its one writer (the keys,
      // the select result); a member's request goes to pod-requests (rw).
      "pod-state:/opt/factory/pod/state:ro",
      "pod-requests:/opt/factory/pod/requests",
      "/opt/factory/containers/dev-alice/hello/manifest.json:/opt/factory/manifest.json:ro",
      "/opt/factory/containers/dev-alice/hello/env:/opt/factory/env:ro",
      "/opt/factory/containers/dev-alice/container.json:/opt/factory/pod.json:ro",
    ]);
    // No member mounts the pod dir, the dynamic dir or the lock (net's alone).
    for (const m of pod.members)
      for (const v of doc.services[m.service]!.volumes!)
        expect(v).not.toMatch(/pod\/host|pod\/dynamic|\.lock/);
    const text = renderPodCompose(input);
    expect(text).not.toContain("TAILSCALE_AUTH_KEY");
    expect(text).not.toContain("${");
    expect(text).not.toContain("runtime:");
    expect(text).not.toContain("--env-file");
    expect(text.startsWith("# docker-compose.dev-alice.yml — GENERATED")).toBe(
      true,
    );
    expect(text).toContain("alice's pod (hello, other)");
  });

  it("workspace-data is ALWAYS mounted and declared (the shared root), workspace entry or not; every member's repo volume is a sibling in every member", () => {
    const { input, pod } = alicePod({ workspace: false });
    expect(pod.workspaces).toEqual([]);
    const doc = podComposeDocument(input) as {
      services: Record<string, Service>;
      volumes: Record<string, unknown>;
    };
    expect(Object.keys(doc.volumes)).toContain("workspace-data");
    for (const m of pod.members) {
      const v = doc.services[m.service]!.volumes!;
      expect(v).toContain("workspace-data:/workspace");
      expect(v).toContain("hello-repo-data:/workspace/hello");
      expect(v).toContain("other-repo-data:/workspace/other");
      // The own repo is the SAME volume at two paths — never a symlink.
      expect(
        v.filter((x) => x.startsWith(`${m.service}-repo-data:`)),
      ).toHaveLength(2);
      expect(
        v.some((x) => x.includes(":/workspace/") && x.endsWith(":ro")),
      ).toBe(false);
    }
    expect(pod.members.map((m) => [m.path, m.sibling])).toEqual([
      ["/workspace/hello", true],
      ["/workspace/other", true],
    ]);
    expect(pod.siblings).toBe(true);
  });

  it("`pod.siblings: false` renders no sibling mount at all (each tree inside its own member); `repos[].pod.sibling: false` keeps that one tree out of the others", () => {
    const off = alicePod({ siblings: false });
    expect(off.pod.siblings).toBe(false);
    const offDoc = podComposeDocument(off.input) as {
      services: Record<string, Service>;
    };
    for (const m of off.pod.members) {
      const v = offDoc.services[m.service]!.volumes!;
      expect(v).toContain("workspace-data:/workspace");
      expect(v.some((x) => x.includes(":/workspace/"))).toBe(false);
      expect(
        v.filter((x) => x.startsWith(`${m.service}-repo-data:`)),
      ).toHaveLength(1);
    }
    const one = alicePod({ otherSibling: false });
    expect(one.pod.members.map((m) => [m.service, m.sibling])).toEqual([
      ["hello", true],
      ["other", false],
    ]);
    const oneDoc = podComposeDocument(one.input) as {
      services: Record<string, Service>;
    };
    for (const m of one.pod.members) {
      const v = oneDoc.services[m.service]!.volumes!;
      expect(v).toContain("hello-repo-data:/workspace/hello");
      expect(v).not.toContain("other-repo-data:/workspace/other");
    }
    // Volume KEYS never change with the policy (the upgrade copy, teardown and
    // fleet-sync key by name).
    expect(one.pod.volumes).toEqual(off.pod.volumes);
  });

  it("a services.redis member gets <svc>-redis and <svc>-redis-rest on net's namespace; redis.env (SRH_TOKEN) is the REST sidecar's env_file and nobody else's; a member without redis gets no sidecar", () => {
    const { input } = alicePod();
    const doc = podComposeDocument(input) as {
      services: Record<string, Service>;
    };
    expect(doc.services["hello-redis"]).toEqual({
      image: expect.stringMatching(/^redis:7-alpine@sha256:/),
      restart: "unless-stopped",
      network_mode: "service:net",
      command: [
        "redis-server",
        "--save",
        "60",
        "1",
        "--appendonly",
        "yes",
        "--bind",
        "127.0.0.1",
        "-::1",
      ],
      volumes: ["hello-redis-data:/data"],
      ...SIDECAR,
      ...mem("256m"),
    });
    expect(doc.services["hello-redis-rest"]).toEqual({
      image: expect.stringMatching(/^hiett\/serverless-redis-http@sha256:/),
      restart: "unless-stopped",
      network_mode: "service:net",
      depends_on: ["hello-redis"],
      environment: {
        SRH_MODE: "env",
        SRH_CONNECTION_STRING: "redis://localhost:6379",
        SRH_PORT: "8079",
      },
      env_file: ["/opt/factory/containers/dev-alice/hello/redis.env"],
      ...SIDECAR,
      ...mem("128m"),
    });
    expect(doc.services["other-redis"]).toBeUndefined();
    expect(doc.services["other-redis-rest"]).toBeUndefined();
    const withRedisEnv = Object.entries(doc.services).filter(([, s]) =>
      (s.env_file ?? []).some((f) => f.endsWith("/redis.env")),
    );
    expect(withRedisEnv.map(([n]) => n)).toEqual(["hello-redis-rest"]);
    expect(JSON.stringify(doc)).not.toContain("SRH_TOKEN");
  });

  it("pod.limits: a process cap on every service, memory (and swap) and cpus on the members only when named", () => {
    const { input, pod } = alicePod({
      pod: { limits: { pids: 2048, memory: "6g", cpus: 1.5 } },
    });
    expect(pod.limits).toEqual({ pids: 2048, memory: "6g", cpus: 1.5 });
    const doc = podComposeDocument(input) as {
      services: Record<string, Service>;
    };
    for (const m of pod.members) {
      const s = doc.services[m.service]!;
      expect(s.pids_limit).toBe(2048);
      expect(s.mem_limit).toBe("6g");
      // Swap is capped at the same figure: no borrowing beyond the limit.
      expect(s.memswap_limit).toBe("6g");
      expect(s.cpus).toBe(1.5);
    }
    // net and the sidecars never run a build: their caps are fixed and small,
    // whatever the fleet says about members, and memory is the swap ceiling too.
    for (const [n, mem] of [
      ["net", "256m"],
      ["hello-redis", "256m"],
      ["hello-redis-rest", "128m"],
    ] as const) {
      expect(doc.services[n]!.pids_limit).toBe(512);
      expect(doc.services[n]!.mem_limit).toBe(mem);
      expect(doc.services[n]!.memswap_limit).toBe(mem);
    }
  });

  it("pod.sudo none: no-new-privileges on every member; narrow and full leave it off; the mode and pod.tailnet reach net and every member as plain values", () => {
    const none = alicePod({ pod: { sudo: "none", tailnet: "allow" } });
    const doc = podComposeDocument(none.input) as {
      services: Record<string, Service>;
    };
    for (const m of none.pod.members) {
      expect(doc.services[m.service]!.security_opt).toEqual([
        "no-new-privileges:true",
      ]);
      expect(doc.services[m.service]!.environment).toMatchObject({
        FACTORY_SUDO: "none",
        FACTORY_TAILNET: "allow",
      });
    }
    expect(doc.services.net!.environment).toMatchObject({
      FACTORY_SUDO: "none",
      FACTORY_TAILNET: "allow",
    });
    for (const sudo of ["narrow", "full"]) {
      const d = podComposeDocument(alicePod({ pod: { sudo } }).input) as {
        services: Record<string, Service>;
      };
      expect(d.services.hello!.security_opt).toBeUndefined();
      expect(d.services.hello!.environment!.FACTORY_SUDO).toBe(sudo);
    }
  });

  it("refuses a non-reserved name in a member's reserved set, and a member list that does not match the plan", () => {
    const { input } = alicePod();
    const bad = {
      ...input,
      members: input.members.map((m, i) =>
        i === 0 ? { ...m, reservedNames: ["APP_SECRET"] } : m,
      ),
    };
    expect(() => podComposeDocument(bad)).toThrow(
      "`APP_SECRET` is not a reserved name",
    );
    expect(() =>
      podComposeDocument({ ...input, members: input.members.slice(1) }),
    ).toThrow("no compose input for member `hello`");
    for (const n of [
      "FACTORY_POD_ROLE",
      "FACTORY_POD_FILE",
      "FACTORY_SSH_PORT",
    ])
      expect(RESERVED_ENV).toContain(n);
  });
});

describe("the pod's routes (the public switch)", () => {
  it("each member's file targets http://dev-alice-net-1:<port> with the plan's router names, and the header names the member", () => {
    const { pod, input } = alicePod();
    const [hello, other] = pod.members;
    const helloDoc = routesDocument(input.members[0]!.manifest, hello!.plan);
    // `planContainer` gave the member's plan the pod's target; no option needed.
    expect(helloDoc.http.services).toEqual({
      "dev-alice-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-net-1:3000" }] },
      },
    });
    expect(Object.keys(helloDoc.http.routers)).toEqual([
      "dev-alice",
      "dev-alice-cn-auth",
    ]);
    expect(helloDoc.http.routers["dev-alice"]!.rule).toBe(
      "Host(`dev-alice.acme.example`)",
    );
    // The private inspector port renders nothing.
    expect(JSON.stringify(helloDoc)).not.toContain("9229");

    const otherText = renderMemberRoutes(
      pod,
      other!,
      input.members[1]!.manifest,
    );
    expect(otherText.split("\n")[0]).toBe(
      "# dev-alice.yml — Traefik routes for alice's pod, GENERATED by the orchestrator container engine: member acme/other (other) is SELECTED.",
    );
    const otherDoc = yaml.parse(otherText);
    expect(otherDoc.http.services).toEqual({
      "dev-alice-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-net-1:4321" }] },
      },
      "dev-alice-docs-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-net-1:4400" }] },
      },
    });
    expect(Object.keys(otherDoc.http.routers)).toEqual([
      "dev-alice",
      "dev-alice-cn-auth",
      "dev-alice-docs",
      "dev-alice-docs-cn-auth",
    ]);
    expect(otherDoc.http.routers["dev-alice-docs"].rule).toBe(
      "Host(`docs-dev-alice.acme.example`)",
    );
    // Both files claim the apex under the SAME router name: only one can be loaded.
    expect(Object.keys(helloDoc.http.routers)[0]).toBe(
      Object.keys(otherDoc.http.routers)[0],
    );

    // The selection moves the APEX only: every member's public
    // PORT hostnames route in every member's file, so a member's workers,
    // callbacks and published store answer whichever member holds the apex
    // — a port name belongs to one member fleet-wide, nothing contends.
    const all = pod.members.map((m, i) => ({
      member: m,
      manifest: input.members[i]!.manifest,
    }));
    const helloFile = yaml.parse(
      renderMemberRoutes(pod, hello!, input.members[0]!.manifest, all),
    );
    expect(Object.keys(helloFile.http.routers)).toEqual([
      "dev-alice",
      "dev-alice-cn-auth",
      "dev-alice-docs",
      "dev-alice-docs-cn-auth",
    ]);
    expect(helloFile.http.routers["dev-alice"].rule).toBe(
      "Host(`dev-alice.acme.example`)",
    );
    expect(
      helloFile.http.services["dev-alice-svc"].loadBalancer.servers,
    ).toEqual([{ url: "http://dev-alice-net-1:3000" }]);
    expect(helloFile.http.routers["dev-alice-docs"].rule).toBe(
      "Host(`docs-dev-alice.acme.example`)",
    );
    expect(
      helloFile.http.services["dev-alice-docs-svc"].loadBalancer.servers,
    ).toEqual([{ url: "http://dev-alice-net-1:4400" }]);
    const otherFile = yaml.parse(
      renderMemberRoutes(pod, other!, input.members[1]!.manifest, all),
    );
    // other's own file is unchanged by the rule (hello has no public port name).
    expect(otherFile.http).toEqual(otherDoc.http);
    expect(
      renderMemberRoutes(pod, hello!, input.members[0]!.manifest, all).split(
        "\n",
      )[1],
    ).toBe(
      "# The apex is the selected member's; every member's public port hostnames route in every file.",
    );
    // An explicit target wins over the plan's (phase 2: an isolated member).
    const isolated = routesDocument(input.members[0]!.manifest, hello!.plan, {
      target: "dev-alice-hello-1",
    });
    expect(
      isolated.http.services["dev-alice-svc"]!.loadBalancer.servers,
    ).toEqual([{ url: "http://dev-alice-hello-1:3000" }]);
  });

  it("podPublicHostnames is the union of the members' public names in member order, once; the v1 header and target are unchanged", async () => {
    const { pod } = alicePod();
    expect(podPublicHostnames(pod)).toEqual([
      "dev-alice.acme.example",
      "docs-dev-alice.acme.example",
    ]);
    expect(podPublicHostnames(pod)).toEqual(pod.hostnames);
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const text = renderRoutes(input.manifest, plan);
    expect(text.split("\n")[0]).toBe(
      "# dev-alice.yml — Traefik routes for alice, GENERATED by the orchestrator container engine.",
    );
    expect(text).toContain("http://dev-alice-app-1:5000");
    expect(renderRoutes(input.manifest, plan, {})).toBe(text);
  });
});

describe("the sign-in gate on every pod route (2026-11: Cloudflare-Access-shaped, without Cloudflare Access)", () => {
  const isAuthRouter = (name: string) => name.endsWith("-cn-auth");

  it("every member's file puts pod-auth@file on every router but the hostname's /.cn/auth/ router, which goes to gateway's own service with no middleware; no frame headers anywhere", () => {
    const { pod, input } = alicePod();
    const all = pod.members.map((m, i) => ({
      member: m,
      manifest: input.members[i]!.manifest,
    }));
    for (const [i, m] of pod.members.entries()) {
      const text = renderMemberRoutes(pod, m, input.members[i]!.manifest, all);
      expect(text).not.toMatch(/frame-ancestors|X-Frame/);
      const doc = yaml.parse(text) as TraefikDocument;
      expect(doc.http).not.toHaveProperty("middlewares");
      const routers = Object.entries(doc.http.routers);
      expect(routers.length).toBeGreaterThan(0);
      for (const [name, r] of routers) {
        if (isAuthRouter(name)) {
          const owner = doc.http.routers[name.slice(0, -"-cn-auth".length)]!;
          const host = /^Host\(`[^`]+`\)/.exec(owner.rule)![0];
          expect(r).toEqual({
            rule: `${host} && PathPrefix(\`/.cn/auth/\`)`,
            priority: AUTH_ROUTER_PRIORITY,
            entryPoints: ["web"],
            service: "gateway-svc@file",
          });
        } else {
          expect(r.middlewares).toEqual([POD_AUTH_MIDDLEWARE]);
          expect(r.service).toBe(`${name}-svc`);
        }
      }
      // No service of gateway's is DECLARED here: dynamic/gateway.yml holds the one.
      expect(Object.keys(doc.http.services)).not.toContain("gateway-svc");
      // One callback router per hostname the file routes.
      const hosts = new Set(
        routers
          .filter(([n]) => !isAuthRouter(n))
          .map(([, r]) => /^Host\(`([^`]+)`\)/.exec(r.rule)![1]),
      );
      expect(routers.filter(([n]) => isAuthRouter(n))).toHaveLength(hosts.size);
    }
    expect(POD_AUTH_MIDDLEWARE).toBe("pod-auth@file");
    expect(AUTH_ROUTER_PRIORITY).toBeGreaterThan(100);
  });

  it("a host with NO gateway block (`gated: false`): no middleware, no /.cn/auth/ router — open routes Traefik can load, never routers naming an undeclared middleware", () => {
    const { pod, input } = alicePod();
    const all = pod.members.map((m, i) => ({
      member: m,
      manifest: input.members[i]!.manifest,
    }));
    for (const [i, m] of pod.members.entries()) {
      const text = renderMemberRoutes(pod, m, input.members[i]!.manifest, all, {
        gated: false,
      });
      const doc = yaml.parse(text) as TraefikDocument;
      expect(text).not.toContain("pod-auth@file");
      expect(text).not.toContain("gateway-svc@file");
      for (const [name, r] of Object.entries(doc.http.routers)) {
        expect(isAuthRouter(name)).toBe(false);
        expect(r).not.toHaveProperty("middlewares");
      }
      // The same routers as the gated file, minus the callback ones.
      const gated = yaml.parse(
        renderMemberRoutes(pod, m, input.members[i]!.manifest, all),
      ) as TraefikDocument;
      expect(Object.keys(doc.http.routers).sort()).toEqual(
        Object.keys(gated.http.routers)
          .filter((n) => !isAuthRouter(n))
          .sort(),
      );
    }
  });

  it("the single-container routes are gated the same way, path-routed router included", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const doc = routesDocument(input.manifest, plan);
    expect(doc.http).not.toHaveProperty("middlewares");
    for (const [name, r] of Object.entries(doc.http.routers)) {
      if (isAuthRouter(name)) expect(r).not.toHaveProperty("middlewares");
      else expect(r.middlewares).toEqual(["pod-auth@file"]);
    }
    expect(doc.http.routers["dev-alice-cn-auth"]).toEqual({
      rule: "Host(`dev-alice.acme.example`) && PathPrefix(`/.cn/auth/`)",
      priority: 1000,
      entryPoints: ["web"],
      service: "gateway-svc@file",
    });
    expect(doc.http.routers["dev-alice-marketplace-cn-auth"]!.rule).toBe(
      "Host(`marketplace-dev-alice.acme.example`) && PathPrefix(`/.cn/auth/`)",
    );
    // The callback router is ABOVE the path-routed one, so a `PathRegexp`
    // on the apex never swallows the callback.
    expect(doc.http.routers["dev-alice-cn-auth"]!.priority).toBeGreaterThan(
      doc.http.routers["dev-alice-expo-paths"]!.priority!,
    );
  });

  it("`auth: none` leaves ONE port's router open and its callback router in place; the port services.s3.public names is `none` unless it says otherwise", async () => {
    const input = await loadInput("engineer", "alice");
    const open = structuredClone(input.manifest);
    open.ports.find((p) => p.name === "marketplace")!.auth = "none";
    const plan = planContainer(open, input.spec, "alice", input.zone);
    const doc = routesDocument(open, plan);
    expect(doc.http.routers["dev-alice-marketplace"]).toEqual({
      rule: "Host(`marketplace-dev-alice.acme.example`)",
      entryPoints: ["web"],
      service: "dev-alice-marketplace-svc",
    });
    expect(doc.http.routers["dev-alice"]!.middlewares).toEqual([
      "pod-auth@file",
    ]);
    expect(doc.http.routers["dev-alice-expo-paths"]!.middlewares).toEqual([
      "pod-auth@file",
    ]);
    expect(doc.http.routers["dev-alice-marketplace-cn-auth"]).toBeDefined();
    // The decision itself.
    const s3 = structuredClone(input.manifest);
    s3.ports.push({
      name: "s3",
      port: 9000,
      public: true,
      default: false,
      pathRouted: false,
      watchdog: true,
    });
    s3.services.s3 = {
      buckets: ["uploads"],
      public: "s3",
      exports: { buckets: {} },
    };
    expect(portAuth(s3, s3.ports.find((p) => p.name === "s3")!)).toBe("none");
    expect(portAuth(s3, s3.ports.find((p) => p.name === "server")!)).toBe(
      "github",
    );
    expect(portAuth(s3, { name: "s3", auth: "github" })).toBe("github");
    expect(portAuth(input.manifest, { name: "server", auth: "none" })).toBe(
      "none",
    );
    const s3Plan = planContainer(s3, input.spec, "alice", input.zone);
    const s3Doc = routesDocument(s3, s3Plan);
    expect(s3Doc.http.routers["dev-alice-s3"]).not.toHaveProperty(
      "middlewares",
    );
    expect(s3Doc.http.routers["dev-alice-s3-cn-auth"]).toBeDefined();
  });

  it("a member's routes file renders byte-identically to its golden (the gate on every router, the callback routers, the other member's port hostname)", () => {
    const { pod, input } = alicePod();
    const all = pod.members.map((m, i) => ({
      member: m,
      manifest: input.members[i]!.manifest,
    }));
    const hello = pod.members[0]!;
    const file = path.join(GOLDEN_DIR, "pod-dev-alice.routes.hello.yml");
    const text = renderMemberRoutes(
      pod,
      hello,
      input.members[0]!.manifest,
      all,
    );
    if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
    expect(text).toBe(fs.readFileSync(file, "utf8"));
  });
});
