import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import * as yaml from "yaml";
import { planContainer } from "../../src/plan/plan.ts";
import { VOLUME_KEYS } from "../../src/pod/names.ts";
import {
  composeDocument,
  podComposeDocument,
  renderCompose,
  renderPodCompose,
} from "../helpers/compose.ts";
import { podLockMountPath, POD_NET_IMAGE } from "../../src/pod/build.ts";
import { portAuth } from "../../src/pod/routes.ts";
import { containerName } from "../../src/runtime/compose/render.ts";
import {
  AUTH_ROUTER_PRIORITY,
  pathRule,
  POD_AUTH_MIDDLEWARE,
  podPublicHostnames,
  publicHostnames,
  renderMemberRoutes,
  renderRoutes,
  routesDocument,
  type TraefikDocument,
} from "../../src/container/routes.ts";
import {
  containerPaths,
  concurrencyKey,
  podPaths,
} from "../../src/container/layout.ts";
import { RESERVED_ENV } from "../../src/schema/container-config.ts";
import { alicePod } from "../helpers/alice-pod.ts";
import { loadInput } from "./helpers.ts";

const GOLDEN_DIR = path.join(import.meta.dirname, "..", "fixtures", "golden");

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
/** What every sidecar of a pod carries (pod/build.ts `sidecar`). */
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
    assert.equal(doc.name, "dev-alice");
    assert.deepEqual(Object.keys(doc.services), ["app"]);
    assert.equal(containerName(plan.project), "dev-alice-app-1");
    assert.deepEqual(Object.keys(doc.volumes), [
      "repo-data",
      "postgres-data",
      "tailscale-state",
      "ssh-keys",
      "docker-data",
    ]);
    assert.deepEqual(Object.keys(doc.volumes), [...VOLUME_KEYS]);
    // Mounted where the legacy compose mounted them (repo.path, PGDATA parent, tailscale state, ~/.ssh, inner docker).
    assert.deepEqual(doc.services.app!.volumes, [
      "repo-data:/home/developer/acme-app",
      "postgres-data:/var/lib/postgresql",
      "tailscale-state:/var/lib/tailscale",
      "ssh-keys:/home/developer/.ssh",
      "docker-data:/var/lib/docker",
      "/opt/factory/containers/dev-alice/manifest.json:/opt/factory/manifest.json:ro",
      "/opt/factory/containers/dev-alice/env:/opt/factory/env:ro",
    ]);
    assert.deepEqual(doc.services.app!.networks, ["front"]);
  });

  it("{user}-{repo} project for the multi-repo default", async () => {
    const input = await loadInput("minimal", "bob");
    const plan = planContainer(input.manifest, input.spec, "bob", input.zone);
    assert.equal(plan.project, "bob-widgets");
    assert.equal(containerName(plan.project), "bob-widgets-app-1");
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
    assert.deepEqual(doc.services.app.environment, {
      FACTORY_MANIFEST: "/opt/factory/manifest.json",
      FACTORY_ENV_FILE: "/opt/factory/env",
      FACTORY_SUDO: "setup",
      FACTORY_USER: "${FACTORY_USER:-}",
      TAILSCALE_AUTH_KEY: "${TAILSCALE_AUTH_KEY:-}",
      FACTORY_BROKER_SECRET: "${FACTORY_BROKER_SECRET:-}",
    });
    assert.throws(
      () =>
        composeDocument({
          manifest: input.manifest,
          plan,
          containerDir: "/x",
          reservedNames: ["APP_SECRET"],
        }),
      { message: /`APP_SECRET` is not a reserved name/ },
    );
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
    assert.equal(
      text.startsWith("# docker-compose.dev-alice.yml — GENERATED"),
      true,
    );
    const doc = yaml.parse(text);
    assert.equal(doc.services.app.image, "ghcr.io/acme/acme-app:factory");
    assert.equal(doc.services.app.runtime, "sysbox-runc");
    assert.equal(doc.services.app.pull_policy, "always");
    assert.equal(doc.services.app.restart, "unless-stopped");
    assert.deepEqual(doc.services.app.cap_add, ["NET_ADMIN"]);
    assert.deepEqual(doc.services.app.devices, ["/dev/net/tun:/dev/net/tun"]);
    assert.equal(
      doc.services.app.environment.FACTORY_USER,
      "${FACTORY_USER:-}",
    );
    // The container's OWN network, labelled so a converge finds it; never the
    // shared bridge the proxy and the gateway are on.
    assert.deepEqual(doc.networks, {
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
    assert.equal(mdoc.services.app.image, "ghcr.io/clankerlabs/factory-base:6");
    assert.equal(mdoc.services.app.runtime, undefined);
  });
});

describe("generated Traefik routes", () => {
  it("legacy router names, backtick rules, priority 100 on the path router, services on {project}-app-1, nothing for private ports", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const doc = routesDocument(input.manifest, plan);
    assert.deepEqual(Object.keys(doc.http.routers), [
      "dev-alice",
      "dev-alice-cn-auth",
      "dev-alice-expo-paths",
      "dev-alice-marketplace",
      "dev-alice-marketplace-cn-auth",
    ]);
    assert.deepEqual(doc.http.routers["dev-alice"], {
      rule: "Host(`dev-alice.acme.example`)",
      entryPoints: ["web"],
      middlewares: ["pod-auth@file"],
      service: "dev-alice-svc",
    });
    assert.deepEqual(doc.http.routers["dev-alice-expo-paths"], {
      rule: "Host(`dev-alice.acme.example`) && (PathPrefix(`/_expo`) || PathPrefix(`/assets`) || PathPrefix(`/hot`) || PathRegexp(`\\.(bundle|map)$`))",
      priority: 100,
      entryPoints: ["web"],
      middlewares: ["pod-auth@file"],
      service: "dev-alice-expo-paths-svc",
    });
    assert.equal(
      doc.http.routers["dev-alice-marketplace"]!.rule,
      "Host(`marketplace-dev-alice.acme.example`)",
    );
    assert.deepEqual(doc.http.services, {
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
    assert.ok(!JSON.stringify(doc).includes(":3000"));
    assert.ok(!JSON.stringify(doc).includes("executor"));
    // No TLS anywhere: the tunnel terminates it (web entrypoint only).
    assert.doesNotMatch(JSON.stringify(doc), /tls|certresolver|websecure/);
  });

  it("the rendered YAML parses back to the same document, and the rule keeps its backslash", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const text = renderRoutes(input.manifest, plan);
    assert.equal(
      text.startsWith("# dev-alice.yml — Traefik routes for alice"),
      true,
    );
    assert.deepEqual(yaml.parse(text), routesDocument(input.manifest, plan));
    assert.ok(
      yaml
        .parse(text)
        .http.routers[
          "dev-alice-expo-paths"
        ].rule.includes("PathRegexp(`\\.(bundle|map)$`)"),
    );
  });

  it("pathRule composes prefixes then regexps", () => {
    assert.equal(
      pathRule("h.example", { pathPrefixes: ["/a"], pathRegexps: ["x$"] }),
      "Host(`h.example`) && (PathPrefix(`/a`) || PathRegexp(`x$`))",
    );
  });

  it("publicHostnames is the DNS record set: default + each public subdomain, once, no private, no path duplicate", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    assert.deepEqual(publicHostnames(plan), [
      "dev-alice.acme.example",
      "marketplace-dev-alice.acme.example",
    ]);
  });
});

describe("host layout for a container", () => {
  it("every file under ${hostDir}/containers/<project>, the route in dynamic/, the lock beside them; the concurrency key is container:{host}:{user}:{repo}", async () => {
    const input = await loadInput("engineer", "alice");
    assert.deepEqual(containerPaths(input.spec, "dev-alice"), {
      dir: "/opt/factory/containers/dev-alice",
      compose: "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml",
      manifest: "/opt/factory/containers/dev-alice/manifest.json",
      record: "/opt/factory/containers/dev-alice/container.json",
      envFile: "/opt/factory/containers/dev-alice/env",
      composeEnv: "/opt/factory/containers/dev-alice/compose.env",
      gitToken: "/opt/factory/containers/dev-alice/git-token",
      routes: "/opt/factory/dynamic/dev-alice.yml",
      lock: "/opt/factory/containers/.dev-alice.lock",
    });
    assert.equal(
      concurrencyKey("acme-hel1", "alice", "acme-app"),
      "container:acme-hel1:alice:acme-app",
    );
  });

  it("a POD's files: the legacy project dir + lock, net.env, routes/<svc>.yml per member, <svc>/{manifest.json,env,compose.env,redis.env}, the .tmp beside the ONE loaded file; the pod mutex has no repo", async () => {
    const input = await loadInput("engineer", "alice");
    const p = podPaths(input.spec, "dev-alice");
    assert.deepEqual(
      { ...p, member: undefined, egress: undefined },
      {
        dir: "/opt/factory/containers/dev-alice",
        compose:
          "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml",
        record: "/opt/factory/containers/dev-alice/container.json",
        egressSlots: "/opt/factory/egress-slots",
        lock: "/opt/factory/containers/.dev-alice.lock",
        netEnv: "/opt/factory/containers/dev-alice/net.env",
        routesDir: "/opt/factory/containers/dev-alice/routes",
        sleep: {
          script: "/opt/factory/sleep/pod-sleep.sh",
          asleep: "/opt/factory/sleep/state/dev-alice.asleep",
        },
        dynamicDir: "/opt/factory/dynamic",
        routesTmp: "/opt/factory/dynamic/.dev-alice.yml.tmp",
        routes: "/opt/factory/dynamic/dev-alice.yml",
        member: undefined,
        egress: undefined,
      },
    );
    assert.deepEqual(
      { ...p.egress, secret: undefined, fallback: undefined },
      {
        dir: "/opt/factory/containers/dev-alice/_egress",
        config: "/opt/factory/containers/dev-alice/_egress/proxy.yaml",
        liveDir: "/opt/factory/containers/dev-alice/_egress/config",
        live: "/opt/factory/containers/dev-alice/_egress/config/proxy.yaml",
        caCert: "/opt/factory/containers/dev-alice/_egress/ca.crt",
        caKey: "/opt/factory/containers/dev-alice/_egress/ca.key",
        secretsDir: "/opt/factory/containers/dev-alice/_egress/secrets",
        secret: undefined,
        managementEnv:
          "/opt/factory/containers/dev-alice/_egress/management.env",
        connectMap: "/opt/factory/containers/dev-alice/_egress/connect.json",
        fallbackDir: "/opt/factory/containers/dev-alice/_egress/fallback",
        fallback: undefined,
      },
    );
    assert.equal(
      p.egress.secret("NPM_TOKEN"),
      "/opt/factory/containers/dev-alice/_egress/secrets/NPM_TOKEN",
    );
    assert.equal(
      p.egress.fallback("NPM_TOKEN"),
      "/opt/factory/containers/dev-alice/_egress/fallback/NPM_TOKEN",
    );
    assert.deepEqual(p.member("web"), {
      dir: "/opt/factory/containers/dev-alice/web",
      manifest: "/opt/factory/containers/dev-alice/web/manifest.json",
      envFile: "/opt/factory/containers/dev-alice/web/env",
      composeEnv: "/opt/factory/containers/dev-alice/web/compose.env",
      redisEnv: "/opt/factory/containers/dev-alice/web/redis.env",
      s3Env: "/opt/factory/containers/dev-alice/web/s3.env",
      gitToken: "/opt/factory/containers/dev-alice/web/git-token",
      routes: "/opt/factory/containers/dev-alice/routes/web.yml",
    });
    // The pod takes the v1 project's dir, compose path, record and lock.
    const v1 = containerPaths(input.spec, "dev-alice");
    assert.deepEqual(
      [p.dir, p.compose, p.record, p.lock, p.routes],
      [v1.dir, v1.compose, v1.record, v1.lock, v1.routes],
    );
    assert.equal(
      concurrencyKey("acme-hel1", "alice"),
      "container:acme-hel1:alice",
    );
    // What factory-pod-select opens inside net: dirname(host dir)/.<project>.lock.
    assert.equal(
      podLockMountPath("dev-alice"),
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
    assert.equal(text, fs.readFileSync(file, "utf8"));
    assert.deepEqual(yaml.parse(text), podComposeDocument(input));
  });

  it("never pulls an image built on the host's machine (localhost/), and pulls every other one", () => {
    const { input } = alicePod();
    const doc = podComposeDocument({
      ...input,
      netImage: "localhost/hq/factory-base:6",
    }) as { services: Record<string, Service> };
    assert.equal(doc.services.net!.pull_policy, "never");
    assert.equal(doc.services.hello!.pull_policy, "always");
  });

  it("net owns the namespace: base image, NET_ADMIN + tun, traefik-public, the healthcheck on the shared host keys + front door, net.env, and the rw pod/dynamic/LOCK mounts", () => {
    const { input, pod } = alicePod();
    const doc = podComposeDocument(input) as {
      name: string;
      services: Record<string, Service>;
      networks: Record<string, unknown>;
      volumes: Record<string, unknown>;
    };
    assert.equal(doc.name, "dev-alice");
    assert.deepEqual(Object.keys(doc.services), [
      "net",
      "hello",
      "hello-redis",
      "hello-redis-rest",
      "other",
    ]);
    const net = doc.services.net!;
    assertParts(net, {
      image: "ghcr.io/clankerlabs/factory-base:6",
      pull_policy: "always",
      restart: "unless-stopped",
      environment: {
        FACTORY_POD_ROLE: "net",
        FACTORY_POD_FILE: "/opt/factory/pod.json",
        FACTORY_SUDO: "setup",
        FACTORY_TAILNET: "deny",
      },
      env_file: ["/opt/factory/containers/dev-alice/net.env"],
      cap_drop: ["ALL"],
      security_opt: ["no-new-privileges:true"],
      pids_limit: 512,
      mem_limit: "256m",
      memswap_limit: "256m",
      devices: ["/dev/net/tun:/dev/net/tun"],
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
    assert.equal(net.env_file!.length, 1);
    assert.equal((net.cap_drop as unknown[]).length, 1);
    assert.equal((net.security_opt as unknown[]).length, 1);
    assert.equal((net.devices as unknown[]).length, 1);
    assert.equal((net.networks as unknown[]).length, 1);
    assert.equal((net.healthcheck as { test: string[] }).test.length, 2);
    assert.ok((net.cap_add as unknown[]).includes("NET_ADMIN"));
    assert.ok((net.cap_add as unknown[]).includes("NET_RAW"));
    assert.equal(POD_NET_IMAGE, "ghcr.io/clankerlabs/factory-base:6");
    assert.deepEqual(net.volumes, [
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
    assert.equal(net.network_mode, undefined);
    assert.equal(net.depends_on, undefined);
    assert.deepEqual(doc.networks, {
      front: {
        name: "dev-alice-front",
        labels: { "replicator.front": "1" },
      },
    });
    // Never the host-wide bridge every pod and the gateway share.
    assert.ok(!JSON.stringify(doc).includes("traefik-public"));
    assert.deepEqual(Object.keys(doc.volumes), pod.volumes);
    assert.deepEqual(Object.keys(doc.volumes), [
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
      netImage: "registry.acme.example/factory-base:6",
    }) as { services: Record<string, Service> };
    assert.equal(
      mirrored.services.net!.image,
      "registry.acme.example/factory-base:6",
    );
  });

  it("every member joins net's namespace and waits for it healthy; its env is the five FACTORY_* literals + env_file compose.env; prefixed volumes, pod-state :ro + pod-requests rw, workspaces, manifest/env/record :ro; NEVER networks/cap_add/devices/runtime/TAILSCALE_AUTH_KEY/${…}", () => {
    const { input, pod } = alicePod();
    const doc = podComposeDocument(input) as {
      services: Record<string, Service>;
    };
    for (const m of pod.members) {
      const s = doc.services[m.service]!;
      assert.equal(s.network_mode, "service:net");
      assert.deepEqual(s.depends_on, { net: { condition: "service_healthy" } });
      assert.equal(s.pull_policy, "always");
      assert.equal(s.restart, "unless-stopped");
      assert.deepEqual(s.environment, {
        FACTORY_MANIFEST: "/opt/factory/manifest.json",
        FACTORY_ENV_FILE: "/opt/factory/env",
        FACTORY_POD_ROLE: "repo",
        FACTORY_POD_FILE: "/opt/factory/pod.json",
        FACTORY_SSH_PORT: String(m.sshPort),
        // pod.sudo and pod.tailnet, resolved (the defaults here).
        FACTORY_SUDO: "setup",
        FACTORY_TAILNET: "deny",
      });
      assert.deepEqual(s.env_file, [
        `/opt/factory/containers/dev-alice/${m.service}/compose.env`,
      ]);
      for (const k of ["networks", "devices", "runtime"])
        assert.equal(s[k], undefined);
      // Every capability dropped, the few a root entrypoint needs added back,
      // and never the network ones (net's alone).
      assert.deepEqual(s.cap_drop, ["ALL"]);
      assert.ok(!(s.cap_add as unknown[] | undefined)?.includes("NET_ADMIN"));
      assert.ok(!(s.cap_add as unknown[] | undefined)?.includes("NET_RAW"));
      assert.ok(!(s.cap_add as unknown[] | undefined)?.includes("SETPCAP"));
      assert.deepEqual(
        ["CHOWN", "SETUID", "SETGID", "SYS_CHROOT"].filter(
          (x) => !(s.cap_add as unknown[]).includes(x),
        ),
        [],
      );
      // pod.sudo is setup by default: no process may gain privileges.
      assert.deepEqual(s.security_opt, ["no-new-privileges:true"]);
      // A process cap always; memory and cpu only when the fleet names them.
      assert.equal(s.pids_limit, 4096);
      for (const k of ["mem_limit", "memswap_limit", "cpus"])
        assert.equal(s[k], undefined);
    }
    assert.equal(doc.services.hello!.environment!.FACTORY_SSH_PORT, "2201");
    assert.equal(doc.services.other!.environment!.FACTORY_SSH_PORT, "2202");
    assert.equal(doc.services.hello!.image, "ghcr.io/acme/web:factory");
    assert.deepEqual(doc.services.hello!.volumes, [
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
        assert.doesNotMatch(v, /pod\/host|pod\/dynamic|\.lock/);
    const text = renderPodCompose(input);
    assert.ok(!text.includes("TAILSCALE_AUTH_KEY"), text);
    assert.ok(!text.includes("${"), text);
    assert.ok(!text.includes("runtime:"), text);
    assert.ok(!text.includes("--env-file"), text);
    assert.equal(
      text.startsWith("# docker-compose.dev-alice.yml — GENERATED"),
      true,
    );
    assert.ok(text.includes("alice's pod (hello, other)"), text);
  });

  it("workspace-data is ALWAYS mounted and declared (the shared root), workspace entry or not; every member's repo volume is a sibling in every member", () => {
    const { input, pod } = alicePod({ workspace: false });
    assert.deepEqual(pod.workspaces, []);
    const doc = podComposeDocument(input) as {
      services: Record<string, Service>;
      volumes: Record<string, unknown>;
    };
    assert.ok(Object.keys(doc.volumes).includes("workspace-data"));
    for (const m of pod.members) {
      const v = doc.services[m.service]!.volumes!;
      assert.ok(v.includes("workspace-data:/workspace"));
      assert.ok(v.includes("hello-repo-data:/workspace/hello"));
      assert.ok(v.includes("other-repo-data:/workspace/other"));
      // The own repo is the SAME volume at two paths — never a symlink.
      assert.equal(
        v.filter((x) => x.startsWith(`${m.service}-repo-data:`)).length,
        2,
      );
      assert.equal(
        v.some((x) => x.includes(":/workspace/") && x.endsWith(":ro")),
        false,
      );
    }
    assert.deepEqual(
      pod.members.map((m) => [m.path, m.sibling]),
      [
        ["/workspace/hello", true],
        ["/workspace/other", true],
      ],
    );
    assert.equal(pod.siblings, true);
  });

  it("`pod.siblings: false` renders no sibling mount at all (each tree inside its own member); `repos[].pod.sibling: false` keeps that one tree out of the others", () => {
    const off = alicePod({ siblings: false });
    assert.equal(off.pod.siblings, false);
    const offDoc = podComposeDocument(off.input) as {
      services: Record<string, Service>;
    };
    for (const m of off.pod.members) {
      const v = offDoc.services[m.service]!.volumes!;
      assert.ok(v.includes("workspace-data:/workspace"));
      assert.equal(
        v.some((x) => x.includes(":/workspace/")),
        false,
      );
      assert.equal(
        v.filter((x) => x.startsWith(`${m.service}-repo-data:`)).length,
        1,
      );
    }
    const one = alicePod({ otherSibling: false });
    assert.deepEqual(
      one.pod.members.map((m) => [m.service, m.sibling]),
      [
        ["hello", true],
        ["other", false],
      ],
    );
    const oneDoc = podComposeDocument(one.input) as {
      services: Record<string, Service>;
    };
    for (const m of one.pod.members) {
      const v = oneDoc.services[m.service]!.volumes!;
      assert.ok(v.includes("hello-repo-data:/workspace/hello"));
      assert.ok(!v.includes("other-repo-data:/workspace/other"));
    }
    // Volume KEYS never change with the policy (the upgrade copy, teardown and
    // fleet-sync key by name).
    assert.deepEqual(one.pod.volumes, off.pod.volumes);
  });

  it("a services.redis member gets <svc>-redis and <svc>-redis-rest on net's namespace; redis.env (SRH_TOKEN) is the REST sidecar's env_file and nobody else's; a member without redis gets no sidecar", () => {
    const { input } = alicePod();
    const doc = podComposeDocument(input) as {
      services: Record<string, Service>;
    };
    assert.deepEqual(doc.services["hello-redis"], {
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
      image: doc.services["hello-redis"]!.image,
    });
    assert.match(
      String(doc.services["hello-redis"]!.image),
      /^redis:7-alpine@sha256:/,
    );
    assert.deepEqual(doc.services["hello-redis-rest"], {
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
      image: doc.services["hello-redis-rest"]!.image,
    });
    assert.match(
      String(doc.services["hello-redis-rest"]!.image),
      /^hiett\/serverless-redis-http@sha256:/,
    );
    assert.equal(doc.services["other-redis"], undefined);
    assert.equal(doc.services["other-redis-rest"], undefined);
    const withRedisEnv = Object.entries(doc.services).filter(([, s]) =>
      (s.env_file ?? []).some((f) => f.endsWith("/redis.env")),
    );
    assert.deepEqual(
      withRedisEnv.map(([n]) => n),
      ["hello-redis-rest"],
    );
    assert.ok(!JSON.stringify(doc).includes("SRH_TOKEN"));
  });

  it("pod.limits: a process cap on every service, memory (and swap) and cpus on the members only when named", () => {
    const { input, pod } = alicePod({
      pod: { limits: { pids: 2048, memory: "6g", cpus: 1.5 } },
    });
    assert.deepEqual(pod.limits, { pids: 2048, memory: "6g", cpus: 1.5 });
    const doc = podComposeDocument(input) as {
      services: Record<string, Service>;
    };
    for (const m of pod.members) {
      const s = doc.services[m.service]!;
      assert.equal(s.pids_limit, 2048);
      assert.equal(s.mem_limit, "6g");
      // Swap is capped at the same figure: no borrowing beyond the limit.
      assert.equal(s.memswap_limit, "6g");
      assert.equal(s.cpus, 1.5);
    }
    // net and the sidecars never run a build: their caps are fixed and small,
    // whatever the fleet says about members, and memory is the swap ceiling too.
    for (const [n, mem] of [
      ["net", "256m"],
      ["hello-redis", "256m"],
      ["hello-redis-rest", "128m"],
    ] as const) {
      assert.equal(doc.services[n]!.pids_limit, 512);
      assert.equal(doc.services[n]!.mem_limit, mem);
      assert.equal(doc.services[n]!.memswap_limit, mem);
    }
  });

  it("pod.sudo none: no-new-privileges on every member; narrow and full leave it off; the mode and pod.tailnet reach net and every member as plain values", () => {
    const none = alicePod({ pod: { sudo: "none", tailnet: "allow" } });
    const doc = podComposeDocument(none.input) as {
      services: Record<string, Service>;
    };
    for (const m of none.pod.members) {
      assert.deepEqual(doc.services[m.service]!.security_opt, [
        "no-new-privileges:true",
      ]);
      assertParts(doc.services[m.service]!.environment, {
        FACTORY_SUDO: "none",
        FACTORY_TAILNET: "allow",
      });
    }
    assertParts(doc.services.net!.environment, {
      FACTORY_SUDO: "none",
      FACTORY_TAILNET: "allow",
    });
    for (const sudo of ["narrow", "full"]) {
      const d = podComposeDocument(alicePod({ pod: { sudo } }).input) as {
        services: Record<string, Service>;
      };
      assert.equal(d.services.hello!.security_opt, undefined);
      assert.equal(d.services.hello!.environment!.FACTORY_SUDO, sudo);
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
    assert.throws(() => podComposeDocument(bad), {
      message: /`APP_SECRET` is not a reserved name/,
    });
    assert.throws(
      () => podComposeDocument({ ...input, members: input.members.slice(1) }),
      { message: /no input for member `hello`/ },
    );
    for (const n of [
      "FACTORY_POD_ROLE",
      "FACTORY_POD_FILE",
      "FACTORY_SSH_PORT",
    ])
      assert.ok((RESERVED_ENV as readonly string[]).includes(n));
  });
});

describe("the pod's routes (the public switch)", () => {
  it("each member's file targets http://dev-alice-net-1:<port> with the plan's router names, and the header names the member", () => {
    const { pod, input } = alicePod();
    const [hello, other] = pod.members;
    const helloDoc = routesDocument(input.members[0]!.manifest, hello!.plan);
    // `planContainer` gave the member's plan the pod's target; no option needed.
    assert.deepEqual(helloDoc.http.services, {
      "dev-alice-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-net-1:3000" }] },
      },
    });
    assert.deepEqual(Object.keys(helloDoc.http.routers), [
      "dev-alice",
      "dev-alice-cn-auth",
    ]);
    assert.equal(
      helloDoc.http.routers["dev-alice"]!.rule,
      "Host(`dev-alice.acme.example`)",
    );
    // The private inspector port renders nothing.
    assert.ok(!JSON.stringify(helloDoc).includes("9229"));

    const otherText = renderMemberRoutes(
      pod,
      other!,
      input.members[1]!.manifest,
    );
    assert.equal(
      otherText.split("\n")[0],
      "# dev-alice.yml — Traefik routes for alice's pod, GENERATED by the orchestrator container engine: member acme/other (other) is SELECTED.",
    );
    const otherDoc = yaml.parse(otherText);
    assert.deepEqual(otherDoc.http.services, {
      "dev-alice-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-net-1:4321" }] },
      },
      "dev-alice-docs-svc": {
        loadBalancer: { servers: [{ url: "http://dev-alice-net-1:4400" }] },
      },
    });
    assert.deepEqual(Object.keys(otherDoc.http.routers), [
      "dev-alice",
      "dev-alice-cn-auth",
      "dev-alice-docs",
      "dev-alice-docs-cn-auth",
    ]);
    assert.equal(
      otherDoc.http.routers["dev-alice-docs"].rule,
      "Host(`docs-dev-alice.acme.example`)",
    );
    // Both files claim the apex under the SAME router name: only one can be loaded.
    assert.equal(
      Object.keys(helloDoc.http.routers)[0],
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
    assert.deepEqual(Object.keys(helloFile.http.routers), [
      "dev-alice",
      "dev-alice-cn-auth",
      "dev-alice-docs",
      "dev-alice-docs-cn-auth",
    ]);
    assert.equal(
      helloFile.http.routers["dev-alice"].rule,
      "Host(`dev-alice.acme.example`)",
    );
    assert.deepEqual(
      helloFile.http.services["dev-alice-svc"].loadBalancer.servers,
      [{ url: "http://dev-alice-net-1:3000" }],
    );
    assert.equal(
      helloFile.http.routers["dev-alice-docs"].rule,
      "Host(`docs-dev-alice.acme.example`)",
    );
    assert.deepEqual(
      helloFile.http.services["dev-alice-docs-svc"].loadBalancer.servers,
      [{ url: "http://dev-alice-net-1:4400" }],
    );
    const otherFile = yaml.parse(
      renderMemberRoutes(pod, other!, input.members[1]!.manifest, all),
    );
    // other's own file is unchanged by the rule (hello has no public port name).
    assert.deepEqual(otherFile.http, otherDoc.http);
    assert.equal(
      renderMemberRoutes(pod, hello!, input.members[0]!.manifest, all).split(
        "\n",
      )[1],
      "# The apex is the selected member's; every member's public port hostnames route in every file.",
    );
    // An explicit target wins over the plan's (phase 2: an isolated member).
    const isolated = routesDocument(input.members[0]!.manifest, hello!.plan, {
      target: "dev-alice-hello-1",
    });
    assert.deepEqual(
      isolated.http.services["dev-alice-svc"]!.loadBalancer.servers,
      [{ url: "http://dev-alice-hello-1:3000" }],
    );
  });

  it("podPublicHostnames is the union of the members' public names in member order, once; the v1 header and target are unchanged", async () => {
    const { pod } = alicePod();
    assert.deepEqual(podPublicHostnames(pod), [
      "dev-alice.acme.example",
      "docs-dev-alice.acme.example",
    ]);
    assert.deepEqual(podPublicHostnames(pod), pod.hostnames);
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const text = renderRoutes(input.manifest, plan);
    assert.equal(
      text.split("\n")[0],
      "# dev-alice.yml — Traefik routes for alice, GENERATED by the orchestrator container engine.",
    );
    assert.ok(text.includes("http://dev-alice-app-1:5000"), text);
    assert.equal(renderRoutes(input.manifest, plan, {}), text);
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
      assert.doesNotMatch(text, /frame-ancestors|X-Frame/);
      const doc = yaml.parse(text) as TraefikDocument;
      assert.ok(!("middlewares" in doc.http));
      const routers = Object.entries(doc.http.routers);
      assert.ok(routers.length > 0);
      for (const [name, r] of routers) {
        if (isAuthRouter(name)) {
          const owner = doc.http.routers[name.slice(0, -"-cn-auth".length)]!;
          const host = /^Host\(`[^`]+`\)/.exec(owner.rule)![0];
          assert.deepEqual(r, {
            rule: `${host} && PathPrefix(\`/.cn/auth/\`)`,
            priority: AUTH_ROUTER_PRIORITY,
            entryPoints: ["web"],
            service: "gateway-svc@file",
          });
        } else {
          assert.deepEqual(r.middlewares, [POD_AUTH_MIDDLEWARE]);
          assert.equal(r.service, `${name}-svc`);
        }
      }
      // No service of gateway's is DECLARED here: dynamic/gateway.yml holds the one.
      assert.ok(!Object.keys(doc.http.services).includes("gateway-svc"));
      // One callback router per hostname the file routes.
      const hosts = new Set(
        routers
          .filter(([n]) => !isAuthRouter(n))
          .map(([, r]) => /^Host\(`([^`]+)`\)/.exec(r.rule)![1]),
      );
      assert.equal(routers.filter(([n]) => isAuthRouter(n)).length, hosts.size);
    }
    assert.equal(POD_AUTH_MIDDLEWARE, "pod-auth@file");
    assert.ok(AUTH_ROUTER_PRIORITY > 100);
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
      assert.ok(!text.includes("pod-auth@file"), text);
      assert.ok(!text.includes("gateway-svc@file"), text);
      for (const [name, r] of Object.entries(doc.http.routers)) {
        assert.equal(isAuthRouter(name), false);
        assert.ok(!("middlewares" in r));
      }
      // The same routers as the gated file, minus the callback ones.
      const gated = yaml.parse(
        renderMemberRoutes(pod, m, input.members[i]!.manifest, all),
      ) as TraefikDocument;
      assert.deepEqual(
        Object.keys(doc.http.routers).sort(),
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
    assert.ok(!("middlewares" in doc.http));
    for (const [name, r] of Object.entries(doc.http.routers)) {
      if (isAuthRouter(name)) assert.ok(!("middlewares" in r));
      else assert.deepEqual(r.middlewares, ["pod-auth@file"]);
    }
    assert.deepEqual(doc.http.routers["dev-alice-cn-auth"], {
      rule: "Host(`dev-alice.acme.example`) && PathPrefix(`/.cn/auth/`)",
      priority: 1000,
      entryPoints: ["web"],
      service: "gateway-svc@file",
    });
    assert.equal(
      doc.http.routers["dev-alice-marketplace-cn-auth"]!.rule,
      "Host(`marketplace-dev-alice.acme.example`) && PathPrefix(`/.cn/auth/`)",
    );
    // The callback router is ABOVE the path-routed one, so a `PathRegexp`
    // on the apex never swallows the callback.
    assert.ok(
      doc.http.routers["dev-alice-cn-auth"]!.priority >
        doc.http.routers["dev-alice-expo-paths"]!.priority!,
    );
  });

  it("`auth: none` leaves ONE port's router open and its callback router in place; the port services.s3.public names is `none` unless it says otherwise", async () => {
    const input = await loadInput("engineer", "alice");
    const open = structuredClone(input.manifest);
    open.ports.find((p) => p.name === "marketplace")!.auth = "none";
    const plan = planContainer(open, input.spec, "alice", input.zone);
    const doc = routesDocument(open, plan);
    assert.deepEqual(doc.http.routers["dev-alice-marketplace"], {
      rule: "Host(`marketplace-dev-alice.acme.example`)",
      entryPoints: ["web"],
      service: "dev-alice-marketplace-svc",
    });
    assert.deepEqual(doc.http.routers["dev-alice"]!.middlewares, [
      "pod-auth@file",
    ]);
    assert.deepEqual(doc.http.routers["dev-alice-expo-paths"]!.middlewares, [
      "pod-auth@file",
    ]);
    assert.notEqual(
      doc.http.routers["dev-alice-marketplace-cn-auth"],
      undefined,
    );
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
    assert.equal(portAuth(s3, s3.ports.find((p) => p.name === "s3")!), "none");
    assert.equal(
      portAuth(s3, s3.ports.find((p) => p.name === "server")!),
      "github",
    );
    assert.equal(portAuth(s3, { name: "s3", auth: "github" }), "github");
    assert.equal(
      portAuth(input.manifest, { name: "server", auth: "none" }),
      "none",
    );
    const s3Plan = planContainer(s3, input.spec, "alice", input.zone);
    const s3Doc = routesDocument(s3, s3Plan);
    assert.ok(!("middlewares" in s3Doc.http.routers["dev-alice-s3"]!));
    assert.notEqual(s3Doc.http.routers["dev-alice-s3-cn-auth"], undefined);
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
    assert.equal(text, fs.readFileSync(file, "utf8"));
  });
});
