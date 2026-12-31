import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { assertParts } from "@clankerlabs/common/testing";
import * as yaml from "yaml";
import { provision } from "../../src/container/single-container.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { composeDocument, podComposeDocument } from "../helpers/compose.ts";
import {
  S3_IMAGE,
  S3_INIT_IMAGE,
  s3InitScript,
  s3ServerScript,
} from "../../src/pod/build.ts";
import {
  renderS3EnvFile,
  s3Endpoint,
  s3Exports,
} from "../../src/container/env.ts";
import { renderRoutes } from "../../src/container/routes.ts";
import { podPaths } from "../../src/container/layout.ts";
import { planContainer, planPod } from "../../src/plan/plan.ts";
import { ContainerConfigSchema } from "../../src/schema/container-config.ts";
import { acmeHost, memberFile, podRead } from "../helpers/pod-read.ts";
import { containerConfigInput } from "../helpers/container-config.ts";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  loadInput,
  podInputFor,
} from "./helpers.ts";

/**
 * `services.s3`: an object store per container (a local one in place of a shared
 * MinIO or R2), like the local Postgres
 * and Redis. One store sidecar shares the app container's network namespace
 * so the app sees it on loopback, a one-shot creates the buckets at every
 * `up`, and the root secret is minted per provision and lands in exactly two
 * 0600 files: the env file (under the manifest's export names) and the
 * compose env file (for the sidecar). Never in the compose YAML, never in a
 * log.
 *
 * The STORE behind that contract is versitygw, not MinIO: MinIO's images
 * refuse an anonymous pull (so `provision`'s `compose pull` could not use
 * them) and it is AGPL-3.0 inside a product that ships a container per
 * developer. versitygw is Apache-2.0, one
 * listener, S3 over the POSIX tree on the `s3-data` volume — with the AWS CLI
 * as the bucket-creating one-shot, because the gateway ships no client.
 * `pod/build.ts` `S3_IMAGE` carries the evaluation. What this suite pins is the
 * contract, not the vendor: loopback :9000, path-style, the buckets, the two
 * 0600 files, and the secret nowhere else.
 */
const SECRET = "redis-rest-LEAK-CANARY-token"; // the fake's mintToken answers this for every mint

type S3Block = {
  buckets?: string[];
  exports?: {
    endpoint?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    buckets?: Record<string, string>;
  };
};

function withS3(input: Awaited<ReturnType<typeof loadInput>>, s3: S3Block) {
  const manifest = structuredClone(input.manifest);
  manifest.services.s3 = {
    buckets: s3.buckets ?? ["app"],
    exports: { buckets: {}, ...s3.exports },
  };
  return { ...input, manifest };
}

const FULL_EXPORTS = {
  endpoint: "R2_ENDPOINT",
  accessKeyId: "R2_ACCESS_KEY_ID",
  secretAccessKey: "R2_SECRET_ACCESS_KEY",
  buckets: { R2_BUCKET_NAME: "uploads" },
};

function shParses(script: string): void {
  const r = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`sh -n: ${r.stderr}`);
}

describe("services.s3", () => {
  it("renders the store and its bucket-creating one-shot on the app's network namespace with a persisted volume; the secret only as ${…}", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const base = {
      plan,
      containerDir: "/opt/factory/containers/dev-alice",
      reservedNames: ["FACTORY_S3_SECRET_ACCESS_KEY"],
    };
    const none = composeDocument({
      ...base,
      reservedNames: ["FACTORY_USER"],
      manifest: input.manifest,
    });
    assert.deepEqual(Object.keys(none.services as object), ["app"]);
    assert.ok(!Object.keys(none.volumes as object).includes("s3-data"));

    const doc = composeDocument({
      ...base,
      manifest: withS3(input, { buckets: ["uploads", "avatars"] }).manifest,
    });
    assert.deepEqual(Object.keys(doc.services as object), [
      "app",
      "s3",
      "s3-init",
    ]);
    const services = doc.services as Record<string, Record<string, unknown>>;
    const CREDS = {
      ROOT_ACCESS_KEY_ID: "factory",
      ROOT_SECRET_ACCESS_KEY: "${FACTORY_S3_SECRET_ACCESS_KEY:-}",
      AWS_ACCESS_KEY_ID: "factory",
      AWS_SECRET_ACCESS_KEY: "${FACTORY_S3_SECRET_ACCESS_KEY:-}",
    };
    assert.deepEqual(services.s3, {
      image: S3_IMAGE,
      restart: "unless-stopped",
      network_mode: "service:app",
      entrypoint: ["/bin/sh", "-ec", s3ServerScript()],
      environment: CREDS,
      volumes: ["s3-data:/data"],
      // The sidecar drops everything but what its own user switch takes.
      cap_drop: ["ALL"],
      cap_add: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"],
      security_opt: ["no-new-privileges:true"],
      pids_limit: 512,
      mem_limit: "512m",
      memswap_limit: "512m",
    });
    assertParts(services["s3-init"], {
      image: S3_INIT_IMAGE,
      network_mode: "service:app",
      depends_on: ["s3"],
      environment: {
        AWS_DEFAULT_REGION: "auto",
        AWS_EC2_METADATA_DISABLED: "true",
        ...CREDS,
      },
    });
    // The store binds ONE port and takes no credential on its command line.
    const server = s3ServerScript();
    shParses(server);
    assert.doesNotMatch(server, /\$/);
    assert.ok(server.includes("mkdir -p /data/buckets"), server);
    assert.ok(
      server.includes(
        "exec /usr/local/bin/versitygw --port=:9000 --region=auto posix /data/buckets",
      ),
      server,
    );
    assert.ok(!server.includes("9001"), server);
    for (const name of Object.values(CREDS))
      assert.ok(!server.includes(name), server);
    // No restart policy on the one-shot: it exits 0 and stays exited until the next `up`.
    assert.equal(services["s3-init"]!.restart, undefined);
    const entrypoint = services["s3-init"]!.entrypoint as string[];
    assert.deepEqual(entrypoint.slice(0, 2), ["/bin/sh", "-ec"]);
    const script = entrypoint[2]!;
    // Compose interpolates the entrypoint string before the shell runs it:
    // every shell `$` must be `$$` (nothing left for compose to read from
    // the engine's environment), and what compose hands the shell parses.
    assert.doesNotMatch(script.replace(/\$\$/g, ""), /\$/);
    const interpolated = script.replace(/\$\$/g, "$");
    shParses(interpolated);
    assert.ok(interpolated.includes('[ "$i" -lt 60 ]'), interpolated);
    // Path-style, loopback, and a create that a second `up` does not fail on.
    assert.ok(
      script.includes(
        "until aws --endpoint-url http://localhost:9000 s3api list-buckets",
      ),
      script,
    );
    for (const b of ["uploads", "avatars"])
      assert.ok(
        script.includes(
          `aws --endpoint-url http://localhost:9000 s3api head-bucket --bucket ${b} >/dev/null 2>&1 || aws --endpoint-url http://localhost:9000 s3api create-bucket --bucket ${b} >/dev/null`,
        ),
        script,
      );
    assert.ok(Object.keys(doc.volumes as object).includes("s3-data"));
    // Both images are pinned to an immutable versioned tag AND its digest.
    assert.match(
      S3_IMAGE,
      /^ghcr\.io\/versity\/versitygw:v[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$/,
    );
    assert.match(
      S3_INIT_IMAGE,
      /^public\.ecr\.aws\/aws-cli\/aws-cli:[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$/,
    );
    // Nothing reaches for MinIO any more: it cannot be pulled.
    for (const s of [JSON.stringify(doc), server, script])
      assert.ok(!s.toLowerCase().includes("minio"));
    // The plan carries the sixth key beside the five legacy ones.
    assert.deepEqual(
      planContainer(withS3(input, {}).manifest, input.spec, "alice", input.zone)
        .volumes,
      [
        "repo-data",
        "postgres-data",
        "tailscale-state",
        "ssh-keys",
        "docker-data",
        "s3-data",
      ],
    );
    // The service without a minted secret is a bug, not a silent empty password.
    assert.throws(
      () =>
        composeDocument({
          ...base,
          reservedNames: ["FACTORY_USER"],
          manifest: withS3(input, {}).manifest,
        }),
      { message: /no FACTORY_S3_SECRET_ACCESS_KEY was minted/ },
    );
    // The init script never takes a name the schema would not: the bucket
    // list is argv in a shell line.
    assert.throws(() => s3InitScript(["ok", "no;rm -rf /"]), {
      message: /is not a bucket name/,
    });
  });

  it("exports the loopback endpoint, the fixed key id, the minted secret and each bucket under the manifest's names", async () => {
    const input = await loadInput("engineer", "alice");
    const m = withS3(input, {
      buckets: ["uploads"],
      exports: FULL_EXPORTS,
    }).manifest;
    const plan = { portHostnames: {} };
    assert.deepEqual(s3Exports(m, "sek", plan), [
      {
        name: "R2_ENDPOINT",
        value: "http://localhost:9000",
        source: "services",
      },
      { name: "R2_ACCESS_KEY_ID", value: "factory", source: "services" },
      { name: "R2_SECRET_ACCESS_KEY", value: "sek", source: "services" },
      { name: "R2_BUCKET_NAME", value: "uploads", source: "services" },
    ]);
    assert.throws(() => s3Exports(m, undefined, plan), {
      message: /no secret was minted/,
    });
    assert.deepEqual(s3Exports(input.manifest, undefined, plan), []);
  });

  it("`public: <port>` publishes the store: exports.endpoint is that port's https hostname (the origin every presigned URL carries), the sidecar stays on loopback, and the four refusals name what is wrong", async () => {
    const input = await loadInput("engineer", "alice");
    const published = structuredClone(input.manifest);
    published.ports.push({
      name: "s3",
      port: 9000,
      public: true,
      default: false,
      pathRouted: false,
    } as (typeof published.ports)[number]);
    published.services.s3 = {
      buckets: ["uploads"],
      public: "s3",
      exports: FULL_EXPORTS,
    };
    const plan = planContainer(published, input.spec, "alice", input.zone);
    assert.equal(plan.portHostnames.s3, "s3-dev-alice.acme.example");
    assert.equal(
      s3Endpoint(published, plan),
      "https://s3-dev-alice.acme.example",
    );
    assert.deepEqual(s3Exports(published, "sek", plan)[0], {
      name: "R2_ENDPOINT",
      value: "https://s3-dev-alice.acme.example",
      source: "services",
    });
    // The route is the port's: Traefik → the app's namespace → the sidecar.
    const routes = yaml.parse(renderRoutes(published, plan)) as {
      http: {
        routers: Record<string, { rule: string }>;
        services: Record<
          string,
          { loadBalancer: { servers: { url: string }[] } }
        >;
      };
    };
    const router = Object.values(routes.http.routers).find((r) =>
      r.rule.includes("s3-dev-alice.acme.example"),
    );
    assert.notEqual(router, undefined);
    assert.equal(
      Object.values(routes.http.services).some((svc) =>
        svc.loadBalancer.servers.some(
          (x) => x.url === "http://dev-alice-app-1:9000",
        ),
      ),
      true,
    );
    // Loopback in the compose regardless: the sidecar never binds anything else.
    const doc = composeDocument({
      manifest: published,
      plan,
      containerDir: "/opt/factory/containers/dev-alice",
      reservedNames: ["FACTORY_S3_SECRET_ACCESS_KEY"],
    }) as {
      services: Record<string, { network_mode?: string; ports?: unknown }>;
    };
    assert.equal(doc.services.s3!.network_mode, "service:app");
    assert.equal(doc.services.s3!.ports, undefined);
    // A plan that rendered no hostname for the port is a bug, not a loopback fallback.
    assert.throws(() => s3Endpoint(published, { portHostnames: {} }), {
      message: /rendered no hostname/,
    });

    // The schema's refusals, each beside the one shape it accepts.
    const base = containerConfigInput();
    const run = async (
      port: Record<string, unknown> | undefined,
      pub: string,
    ) => {
      const doc = structuredClone(base) as unknown as {
        ports: Record<string, unknown>[];
        services: Record<string, unknown>;
      };
      if (port) doc.ports.push(port);
      doc.services.s3 = { exports: { endpoint: "S3_ENDPOINT" }, public: pub };
      const r = ContainerConfigSchema.safeParse(doc);
      return r.success ? "ok" : r.error.issues.map((i) => i.message).join("\n");
    };
    assert.equal(
      await run({ name: "s3", port: 9000, public: true }, "s3"),
      "ok",
    );
    assert.ok(
      (await run(undefined, "s3")).includes(
        "`s3` is not a declared port — services.s3.public names the public port (on 9000)",
      ),
    );
    assert.ok(
      (await run({ name: "s3", port: 9001, public: true }, "s3")).includes(
        "port `s3` is 9001; the store listens on 9000",
      ),
    );
    assert.ok(
      (await run({ name: "s3", port: 9000 }, "s3")).includes(
        "port `s3` is private — services.s3.public needs `public: true`",
      ),
    );
    const asDefault = structuredClone(base) as unknown as {
      ports: Record<string, unknown>[];
      services: Record<string, unknown>;
    };
    for (const p of asDefault.ports) delete p.default;
    asDefault.ports.push({
      name: "s3",
      port: 9000,
      public: true,
      default: true,
    });
    asDefault.services.s3 = { exports: {}, public: "s3" };
    const d = ContainerConfigSchema.safeParse(asDefault);
    assert.equal(d.success, false);
    assert.ok(
      (d.success
        ? ""
        : d.error.issues.map((i) => i.message).join("\n")
      ).includes(
        "port `s3` is the default port — the apex answers with the app, not the store",
      ),
    );
  });

  it("a full provision: the secret is in the env file and the compose env file, in the compose YAML only as ${…}, and in no log line", async () => {
    const f = await containerFake();
    // The fixture's resources.r2 already exports R2_* (the host's shared
    // bucket); the local one takes its own names — the keyset rule refuses
    // a name in two sets.
    f.input = withS3(f.input, {
      buckets: ["uploads"],
      exports: {
        endpoint: "S3_ENDPOINT",
        accessKeyId: "S3_ACCESS_KEY_ID",
        secretAccessKey: "S3_SECRET_ACCESS_KEY",
        buckets: { S3_BUCKET: "uploads" },
      },
    });
    const r = await provision(f.input, f.deps);
    assert.deepEqual(
      [
        "S3_ENDPOINT",
        "S3_ACCESS_KEY_ID",
        "S3_SECRET_ACCESS_KEY",
        "S3_BUCKET",
      ].filter((x) => !r.env.file.map((e) => e.name).includes(x)),
      [],
    );
    const script = findScript(f, "docker-compose.dev-alice.yml");
    const dir = "/opt/factory/containers/dev-alice";
    const compose = heredocFile(script, `${dir}/docker-compose.dev-alice.yml`);
    assert.ok(!compose.includes(SECRET), compose);
    assert.ok(
      compose.includes(
        "ROOT_SECRET_ACCESS_KEY: ${FACTORY_S3_SECRET_ACCESS_KEY:-}",
      ),
      compose,
    );
    assert.ok(
      compose.includes(
        "AWS_SECRET_ACCESS_KEY: ${FACTORY_S3_SECRET_ACCESS_KEY:-}",
      ),
      compose,
    );
    const doc = yaml.parse(compose.replace(/^#.*\n/gm, "")) as {
      services: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(doc.services), ["app", "s3", "s3-init"]);
    const envFile = heredocFile(script, `${dir}/env`);
    assert.ok(envFile.includes(`S3_SECRET_ACCESS_KEY='${SECRET}'`), envFile);
    assert.ok(envFile.includes("S3_ENDPOINT='http://localhost:9000'"), envFile);
    assert.ok(envFile.includes("S3_ACCESS_KEY_ID='factory'"), envFile);
    assert.ok(envFile.includes("S3_BUCKET='uploads'"), envFile);
    const composeEnv = heredocFile(script, `${dir}/compose.env`);
    assert.ok(
      composeEnv.includes(`FACTORY_S3_SECRET_ACCESS_KEY='${SECRET}'`),
      composeEnv,
    );
    for (const line of f.logs) assert.ok(!line.includes(SECRET), line);
    // The base fixture (no services.s3) mints nothing.
    const plain = await containerFake();
    const p = await provision(plain.input, plain.deps);
    assert.ok(
      !p.env.reserved
        .map((e) => e.name)
        .includes("FACTORY_S3_SECRET_ACCESS_KEY"),
    );
  });

  it("in a POD: <svc>-s3 / <svc>-s3-init on net's namespace with <svc>-s3-data; the root pair reaches ONLY the two sidecars through s3.env — no sidecar mounts compose.env, no member's environment carries it", () => {
    const withStore = memberFile(
      3000,
      "web",
      {},
      {
        services: {
          s3: {
            buckets: ["uploads"],
            exports: { endpoint: "S3_ENDPOINT", secretAccessKey: "S3_SECRET" },
          },
        },
      },
    );
    const plain = memberFile(4321, "site", {}, {});
    const read = podRead([
      { slug: "acme/hello", text: withStore },
      { slug: "acme/other", text: plain },
    ]);
    const spec = acmeHost();
    const pod = planPod(read, "alice", spec);
    const paths = podPaths(spec, pod.project);
    const doc = podComposeDocument({
      pod,
      paths,
      netEnvNames: ["FACTORY_USER"],
      members: pod.members.map((m) => {
        const r = read.repos.find((x) => x.slug === m.slug)!;
        if (r.kind !== "container" || r.devcontainer.status !== "resolved")
          throw new Error("fixture did not resolve");
        return {
          member: m,
          manifest: r.devcontainer.manifest,
          paths: paths.member(m.service),
          reservedNames: ["FACTORY_USER", "FACTORY_SSH_PORT"],
        };
      }),
    }) as {
      services: Record<
        string,
        {
          network_mode?: string;
          env_file?: string[];
          volumes?: string[];
          environment?: Record<string, string>;
          depends_on?: unknown;
        }
      >;
      volumes: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(doc.services), [
      "net",
      "hello",
      "hello-s3",
      "hello-s3-init",
      "other",
    ]);
    for (const n of ["hello-s3", "hello-s3-init"])
      assert.equal(doc.services[n]!.network_mode, "service:net");
    assert.deepEqual(doc.services["hello-s3"]!.volumes, [
      "hello-s3-data:/data",
    ]);
    assert.deepEqual(doc.services["hello-s3-init"]!.depends_on, ["hello-s3"]);
    assert.ok(Object.keys(doc.volumes).includes("hello-s3-data"));
    assert.ok(!Object.keys(doc.volumes).includes("other-s3-data"));
    assert.deepEqual(
      pod.members.map((m) => m.volumes),
      [
        [
          "hello-repo-data",
          "hello-postgres-data",
          "hello-ssh-keys",
          "hello-docker-data",
          "hello-s3-data",
        ],
        [
          "other-repo-data",
          "other-postgres-data",
          "other-ssh-keys",
          "other-docker-data",
        ],
      ],
    );
    // Both sidecars read s3.env and nothing else; the pair is in no environment block.
    for (const n of ["hello-s3", "hello-s3-init"]) {
      assert.deepEqual(doc.services[n]!.env_file, [
        "/opt/factory/containers/dev-alice/hello/s3.env",
      ]);
      for (const secretName of [
        "ROOT_SECRET_ACCESS_KEY",
        "AWS_SECRET_ACCESS_KEY",
      ])
        assert.ok(!(secretName in (doc.services[n]!.environment ?? {})));
    }
    // The store's `environment:` is absent entirely — its whole credential
    // is the env_file; the one-shot keeps only the two NON-secret values.
    assert.equal(doc.services["hello-s3"]!.environment, undefined);
    assert.deepEqual(doc.services["hello-s3-init"]!.environment, {
      AWS_DEFAULT_REGION: "auto",
      AWS_EC2_METADATA_DISABLED: "true",
    });
    for (const [n, svc] of Object.entries(doc.services))
      if (n.endsWith("-s3") || n.endsWith("-s3-init"))
        assert.ok(!(svc.env_file ?? []).some((x) => x.includes("compose.env")));
    // The password is a value in s3.env, never a compose `environment:` entry
    // or `${…}` interpolation (the init script names the VARIABLE, which
    // the sidecar reads from its env_file).
    assert.ok(!JSON.stringify(doc).includes('ROOT_SECRET_ACCESS_KEY":'));
    assert.ok(!JSON.stringify(doc).includes("${"));
    assert.ok(!JSON.stringify(doc).includes("FACTORY_S3_SECRET_ACCESS_KEY"));
    // What the writer puts in s3.env: the ONE root pair, under the gateway's
    // names and the CLI's — one file, two programs.
    assert.equal(
      renderS3EnvFile("s3-$x'y"),
      `# The object store sidecars' root credential — written by the orchestrator container engine; 0600.\nROOT_ACCESS_KEY_ID='factory'\nROOT_SECRET_ACCESS_KEY="s3-$$x'y"\nAWS_ACCESS_KEY_ID='factory'\nAWS_SECRET_ACCESS_KEY="s3-$$x'y"\n`,
    );
    assert.throws(() => renderS3EnvFile(""), { message: /cannot be empty/ });
  });

  it("a pod provision stages s3.env 0600 beside compose.env, reuses the secret the host already holds, and removes a member's s3.env when its file drops the service", async () => {
    const entries = () => {
      const [hello, other, notes] = defaultPodEntries();
      return [
        {
          ...hello!,
          text: memberFile(
            3000,
            "web",
            {},
            {
              ports: { web: { public: true, auth: "none", default: true } },
              services: {
                s3: { exports: { secretAccessKey: "S3_SECRET" } },
              },
            },
          ),
        },
        other!,
        notes!,
      ];
    };
    const fresh = await containerFake();
    await provisionPod(podInputFor(fresh, { entries: entries() }), fresh.deps);
    const a = findScript(fresh, "pod-selected=");
    assert.equal(
      heredocFile(a, "/opt/factory/containers/dev-alice/hello/s3.env.tmp"),
      `# The object store sidecars' root credential — written by the orchestrator container engine; 0600.\nROOT_ACCESS_KEY_ID='factory'\nROOT_SECRET_ACCESS_KEY='${SECRET}'\nAWS_ACCESS_KEY_ID='factory'\nAWS_SECRET_ACCESS_KEY='${SECRET}'\n`,
    );
    assert.ok(
      a.includes(
        "install_mv '/opt/factory/containers/dev-alice/hello/s3.env' && M=1",
      ),
      a,
    );
    assert.ok(!a.includes("/other/s3.env.tmp"), a);
    assert.ok(
      a.includes(
        "if [ -f '/opt/factory/containers/dev-alice/other/s3.env' ]; then rm -f",
      ),
      a,
    );
    assert.ok(
      heredocFile(
        a,
        "/opt/factory/containers/dev-alice/hello/env.tmp",
      ).includes(`S3_SECRET='${SECRET}'`),
    );
    // The compose names the two sidecars on net, reading s3.env.
    const compose = heredocFile(
      a,
      "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml.tmp",
    );
    assert.ok(compose.includes("hello-s3-init:"), compose);
    assert.ok(
      compose.includes("/opt/factory/containers/dev-alice/hello/s3.env"),
      compose,
    );
    assert.ok(!compose.includes(SECRET), compose);

    const kept = await containerFake({
      hostS3Secrets: { hello: "secret-from-the-host" },
    });
    await provisionPod(podInputFor(kept, { entries: entries() }), kept.deps);
    const state = findScript(kept, "pod-record-begin");
    assert.ok(
      state.includes(
        `if [ -f '/opt/factory/containers/dev-alice/hello/s3.env' ]; then printf 'pod-s3-secret=%s:%s\\n' 'hello' "$(sed -n 's/^ROOT_SECRET_ACCESS_KEY=//p'`,
      ),
      state,
    );
    const b = findScript(kept, "pod-selected=");
    assert.ok(
      heredocFile(
        b,
        "/opt/factory/containers/dev-alice/hello/s3.env.tmp",
      ).includes("ROOT_SECRET_ACCESS_KEY='secret-from-the-host'"),
    );
    assert.ok(
      heredocFile(
        b,
        "/opt/factory/containers/dev-alice/hello/env.tmp",
      ).includes("S3_SECRET='secret-from-the-host'"),
    );
    assert.ok(!b.includes(SECRET), b);
  });

  it("the schema: an export bucket must be declared, a bucket is listed once, a bucket name is an S3 name, and an export name in two sets is refused", async () => {
    const base = containerConfigInput();
    const run = async (s3: unknown) => {
      const doc = structuredClone(base) as unknown as {
        services: Record<string, unknown>;
      };
      doc.services.s3 = s3;
      return ContainerConfigSchema.safeParse(doc);
    };
    const ok = await run({ exports: { endpoint: "S3_ENDPOINT" } });
    assert.equal(ok.success, true);

    const undeclared = await run({
      buckets: ["uploads"],
      exports: { buckets: { BUCKET: "avatars" } },
    });
    assert.equal(undeclared.success, false);
    assert.ok(
      (undeclared.success
        ? ""
        : undeclared.error.issues.map((i) => i.message).join("\n")
      ).includes("bucket `avatars` is not in services.s3.buckets"),
    );

    const twice = await run({ buckets: ["uploads", "uploads"] });
    assert.equal(twice.success, false);
    assert.ok(
      (twice.success
        ? ""
        : twice.error.issues.map((i) => i.message).join("\n")
      ).includes("bucket `uploads` is listed twice"),
    );

    const bad = await run({ buckets: ["Uploads_Dir"] });
    assert.equal(bad.success, false);
    assert.ok(
      (bad.success
        ? ""
        : bad.error.issues.map((i) => i.message).join("\n")
      ).includes("a bucket name is 3–63 lowercase"),
    );

    const collide = await run({ exports: { buckets: { NODE_ENV: "app" } } });
    assert.equal(collide.success, false);
    const collision = collide.success
      ? undefined
      : collide.error.issues.find(
          (issue) =>
            issue.path.join(".") === "services.s3.exports.buckets.NODE_ENV",
        );
    assert.ok(
      collision?.message?.includes("`NODE_ENV` is already declared"),
      collision?.message,
    );
    assert.ok(collision?.message?.includes("env.static"), collision?.message);
  });
});
