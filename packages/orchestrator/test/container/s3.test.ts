import { spawnSync } from "node:child_process";
import * as yaml from "yaml";
import { provision, provisionPod } from "../../src/container/lifecycle.js";
import { composeDocument, podComposeDocument } from "../helpers/compose.js";
import {
  S3_IMAGE,
  S3_INIT_IMAGE,
  s3InitScript,
  s3ServerScript,
} from "../../src/pod/build.js";
import {
  renderS3EnvFile,
  s3Endpoint,
  s3Exports,
} from "../../src/container/env.js";
import { renderRoutes } from "../../src/container/routes.js";
import { podPaths } from "../../src/container/layout.js";
import { planContainer, planPod } from "../../src/plan.js";
import { ContainerConfigSchema } from "../../src/schema/container-config.js";
import { acmeHost, memberFile, podRead } from "../helpers/pod-read.js";
import { containerConfigInput } from "../helpers/container-config.js";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  loadInput,
  podInputFor,
} from "./helpers.js";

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
    expect(Object.keys(none.services as object)).toEqual(["app"]);
    expect(Object.keys(none.volumes as object)).not.toContain("s3-data");

    const doc = composeDocument({
      ...base,
      manifest: withS3(input, { buckets: ["uploads", "avatars"] }).manifest,
    });
    expect(Object.keys(doc.services as object)).toEqual([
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
    expect(services.s3).toEqual({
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
    expect(services["s3-init"]).toMatchObject({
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
    expect(server).not.toMatch(/\$/);
    expect(server).toContain("mkdir -p /data/buckets");
    expect(server).toContain(
      "exec /usr/local/bin/versitygw --port=:9000 --region=auto posix /data/buckets",
    );
    expect(server).not.toContain("9001");
    for (const name of Object.values(CREDS)) expect(server).not.toContain(name);
    // No restart policy on the one-shot: it exits 0 and stays exited until the next `up`.
    expect(services["s3-init"]!.restart).toBeUndefined();
    const entrypoint = services["s3-init"]!.entrypoint as string[];
    expect(entrypoint.slice(0, 2)).toEqual(["/bin/sh", "-ec"]);
    const script = entrypoint[2]!;
    // Compose interpolates the entrypoint string before the shell runs it:
    // every shell `$` must be `$$` (nothing left for compose to read from
    // the engine's environment), and what compose hands the shell parses.
    expect(script.replace(/\$\$/g, "")).not.toMatch(/\$/);
    const interpolated = script.replace(/\$\$/g, "$");
    shParses(interpolated);
    expect(interpolated).toContain('[ "$i" -lt 60 ]');
    // Path-style, loopback, and a create that a second `up` does not fail on.
    expect(script).toContain(
      "until aws --endpoint-url http://localhost:9000 s3api list-buckets",
    );
    for (const b of ["uploads", "avatars"])
      expect(script).toContain(
        `aws --endpoint-url http://localhost:9000 s3api head-bucket --bucket ${b} >/dev/null 2>&1 || aws --endpoint-url http://localhost:9000 s3api create-bucket --bucket ${b} >/dev/null`,
      );
    expect(Object.keys(doc.volumes as object)).toContain("s3-data");
    // Both images are pinned to an immutable versioned tag AND its digest.
    expect(S3_IMAGE).toMatch(
      /^ghcr\.io\/versity\/versitygw:v[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$/,
    );
    expect(S3_INIT_IMAGE).toMatch(
      /^public\.ecr\.aws\/aws-cli\/aws-cli:[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$/,
    );
    // Nothing reaches for MinIO any more: it cannot be pulled.
    for (const s of [JSON.stringify(doc), server, script])
      expect(s.toLowerCase()).not.toContain("minio");
    // The plan carries the sixth key beside the five legacy ones.
    expect(
      planContainer(withS3(input, {}).manifest, input.spec, "alice", input.zone)
        .volumes,
    ).toEqual([
      "repo-data",
      "postgres-data",
      "tailscale-state",
      "ssh-keys",
      "docker-data",
      "s3-data",
    ]);
    // The service without a minted secret is a bug, not a silent empty password.
    expect(() =>
      composeDocument({
        ...base,
        reservedNames: ["FACTORY_USER"],
        manifest: withS3(input, {}).manifest,
      }),
    ).toThrow("no FACTORY_S3_SECRET_ACCESS_KEY was minted");
    // The init script never takes a name the schema would not: the bucket
    // list is argv in a shell line.
    expect(() => s3InitScript(["ok", "no;rm -rf /"])).toThrow(
      "is not a bucket name",
    );
  });

  it("exports the loopback endpoint, the fixed key id, the minted secret and each bucket under the manifest's names", async () => {
    const input = await loadInput("engineer", "alice");
    const m = withS3(input, {
      buckets: ["uploads"],
      exports: FULL_EXPORTS,
    }).manifest;
    const plan = { portHostnames: {} };
    expect(s3Exports(m, "sek", plan)).toEqual([
      {
        name: "R2_ENDPOINT",
        value: "http://localhost:9000",
        source: "services",
      },
      { name: "R2_ACCESS_KEY_ID", value: "factory", source: "services" },
      { name: "R2_SECRET_ACCESS_KEY", value: "sek", source: "services" },
      { name: "R2_BUCKET_NAME", value: "uploads", source: "services" },
    ]);
    expect(() => s3Exports(m, undefined, plan)).toThrow("no secret was minted");
    expect(s3Exports(input.manifest, undefined, plan)).toEqual([]);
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
    expect(plan.portHostnames.s3).toBe("s3-dev-alice.acme.example");
    expect(s3Endpoint(published, plan)).toBe(
      "https://s3-dev-alice.acme.example",
    );
    expect(s3Exports(published, "sek", plan)[0]).toEqual({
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
    expect(router).toBeDefined();
    expect(
      Object.values(routes.http.services).some((svc) =>
        svc.loadBalancer.servers.some(
          (x) => x.url === "http://dev-alice-app-1:9000",
        ),
      ),
    ).toBe(true);
    // Loopback in the compose regardless: the sidecar never binds anything else.
    const doc = composeDocument({
      manifest: published,
      plan,
      containerDir: "/opt/factory/containers/dev-alice",
      reservedNames: ["FACTORY_S3_SECRET_ACCESS_KEY"],
    }) as {
      services: Record<string, { network_mode?: string; ports?: unknown }>;
    };
    expect(doc.services.s3!.network_mode).toBe("service:app");
    expect(doc.services.s3!.ports).toBeUndefined();
    // A plan that rendered no hostname for the port is a bug, not a loopback fallback.
    expect(() => s3Endpoint(published, { portHostnames: {} })).toThrow(
      "rendered no hostname",
    );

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
    expect(await run({ name: "s3", port: 9000, public: true }, "s3")).toBe(
      "ok",
    );
    expect(await run(undefined, "s3")).toContain(
      "`s3` is not a declared port — services.s3.public names the public port (on 9000)",
    );
    expect(await run({ name: "s3", port: 9001, public: true }, "s3")).toContain(
      "port `s3` is 9001; the store listens on 9000",
    );
    expect(await run({ name: "s3", port: 9000 }, "s3")).toContain(
      "port `s3` is private — services.s3.public needs `public: true`",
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
    expect(d.success).toBe(false);
    expect(
      d.success ? "" : d.error.issues.map((i) => i.message).join("\n"),
    ).toContain(
      "port `s3` is the default port — the apex answers with the app, not the store",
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
    expect(r.env.file.map((e) => e.name)).toEqual(
      expect.arrayContaining([
        "S3_ENDPOINT",
        "S3_ACCESS_KEY_ID",
        "S3_SECRET_ACCESS_KEY",
        "S3_BUCKET",
      ]),
    );
    const script = findScript(f, "docker-compose.dev-alice.yml");
    const dir = "/opt/factory/containers/dev-alice";
    const compose = heredocFile(script, `${dir}/docker-compose.dev-alice.yml`);
    expect(compose).not.toContain(SECRET);
    expect(compose).toContain(
      "ROOT_SECRET_ACCESS_KEY: ${FACTORY_S3_SECRET_ACCESS_KEY:-}",
    );
    expect(compose).toContain(
      "AWS_SECRET_ACCESS_KEY: ${FACTORY_S3_SECRET_ACCESS_KEY:-}",
    );
    const doc = yaml.parse(compose.replace(/^#.*\n/gm, "")) as {
      services: Record<string, unknown>;
    };
    expect(Object.keys(doc.services)).toEqual(["app", "s3", "s3-init"]);
    const envFile = heredocFile(script, `${dir}/env`);
    expect(envFile).toContain(`S3_SECRET_ACCESS_KEY='${SECRET}'`);
    expect(envFile).toContain("S3_ENDPOINT='http://localhost:9000'");
    expect(envFile).toContain("S3_ACCESS_KEY_ID='factory'");
    expect(envFile).toContain("S3_BUCKET='uploads'");
    const composeEnv = heredocFile(script, `${dir}/compose.env`);
    expect(composeEnv).toContain(`FACTORY_S3_SECRET_ACCESS_KEY='${SECRET}'`);
    for (const line of f.logs) expect(line).not.toContain(SECRET);
    // The base fixture (no services.s3) mints nothing.
    const plain = await containerFake();
    const p = await provision(plain.input, plain.deps);
    expect(p.env.reserved.map((e) => e.name)).not.toContain(
      "FACTORY_S3_SECRET_ACCESS_KEY",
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
    expect(Object.keys(doc.services)).toEqual([
      "net",
      "hello",
      "hello-s3",
      "hello-s3-init",
      "other",
    ]);
    for (const n of ["hello-s3", "hello-s3-init"])
      expect(doc.services[n]!.network_mode).toBe("service:net");
    expect(doc.services["hello-s3"]!.volumes).toEqual(["hello-s3-data:/data"]);
    expect(doc.services["hello-s3-init"]!.depends_on).toEqual(["hello-s3"]);
    expect(Object.keys(doc.volumes)).toContain("hello-s3-data");
    expect(Object.keys(doc.volumes)).not.toContain("other-s3-data");
    expect(pod.members.map((m) => m.volumes)).toEqual([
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
    ]);
    // Both sidecars read s3.env and nothing else; the pair is in no environment block.
    for (const n of ["hello-s3", "hello-s3-init"]) {
      expect(doc.services[n]!.env_file).toEqual([
        "/opt/factory/containers/dev-alice/hello/s3.env",
      ]);
      for (const secretName of [
        "ROOT_SECRET_ACCESS_KEY",
        "AWS_SECRET_ACCESS_KEY",
      ])
        expect(doc.services[n]!.environment ?? {}).not.toHaveProperty(
          secretName,
        );
    }
    // The store's `environment:` is absent entirely — its whole credential
    // is the env_file; the one-shot keeps only the two NON-secret values.
    expect(doc.services["hello-s3"]!.environment).toBeUndefined();
    expect(doc.services["hello-s3-init"]!.environment).toEqual({
      AWS_DEFAULT_REGION: "auto",
      AWS_EC2_METADATA_DISABLED: "true",
    });
    for (const [n, svc] of Object.entries(doc.services))
      if (n.endsWith("-s3") || n.endsWith("-s3-init"))
        expect(svc.env_file ?? []).not.toContainEqual(
          expect.stringContaining("compose.env"),
        );
    // The password is a value in s3.env, never a compose `environment:` entry
    // or `${…}` interpolation (the init script names the VARIABLE, which
    // the sidecar reads from its env_file).
    expect(JSON.stringify(doc)).not.toContain('ROOT_SECRET_ACCESS_KEY":');
    expect(JSON.stringify(doc)).not.toContain("${");
    expect(JSON.stringify(doc)).not.toContain("FACTORY_S3_SECRET_ACCESS_KEY");
    // What the writer puts in s3.env: the ONE root pair, under the gateway's
    // names and the CLI's — one file, two programs.
    expect(renderS3EnvFile("s3-$x'y")).toBe(
      `# The object store sidecars' root credential — written by the orchestrator container engine; 0600.\nROOT_ACCESS_KEY_ID='factory'\nROOT_SECRET_ACCESS_KEY="s3-$$x'y"\nAWS_ACCESS_KEY_ID='factory'\nAWS_SECRET_ACCESS_KEY="s3-$$x'y"\n`,
    );
    expect(() => renderS3EnvFile("")).toThrow("cannot be empty");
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
    expect(
      heredocFile(a, "/opt/factory/containers/dev-alice/hello/s3.env.tmp"),
    ).toBe(
      `# The object store sidecars' root credential — written by the orchestrator container engine; 0600.\nROOT_ACCESS_KEY_ID='factory'\nROOT_SECRET_ACCESS_KEY='${SECRET}'\nAWS_ACCESS_KEY_ID='factory'\nAWS_SECRET_ACCESS_KEY='${SECRET}'\n`,
    );
    expect(a).toContain(
      "install_mv '/opt/factory/containers/dev-alice/hello/s3.env' && M=1",
    );
    expect(a).not.toContain("/other/s3.env.tmp");
    expect(a).toContain(
      "if [ -f '/opt/factory/containers/dev-alice/other/s3.env' ]; then rm -f",
    );
    expect(
      heredocFile(a, "/opt/factory/containers/dev-alice/hello/env.tmp"),
    ).toContain(`S3_SECRET='${SECRET}'`);
    // The compose names the two sidecars on net, reading s3.env.
    const compose = heredocFile(
      a,
      "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml.tmp",
    );
    expect(compose).toContain("hello-s3-init:");
    expect(compose).toContain("/opt/factory/containers/dev-alice/hello/s3.env");
    expect(compose).not.toContain(SECRET);

    const kept = await containerFake({
      hostS3Secrets: { hello: "secret-from-the-host" },
    });
    await provisionPod(podInputFor(kept, { entries: entries() }), kept.deps);
    const state = findScript(kept, "pod-record-begin");
    expect(state).toContain(
      `if [ -f '/opt/factory/containers/dev-alice/hello/s3.env' ]; then printf 'pod-s3-secret=%s:%s\\n' 'hello' "$(sed -n 's/^ROOT_SECRET_ACCESS_KEY=//p'`,
    );
    const b = findScript(kept, "pod-selected=");
    expect(
      heredocFile(b, "/opt/factory/containers/dev-alice/hello/s3.env.tmp"),
    ).toContain("ROOT_SECRET_ACCESS_KEY='secret-from-the-host'");
    expect(
      heredocFile(b, "/opt/factory/containers/dev-alice/hello/env.tmp"),
    ).toContain("S3_SECRET='secret-from-the-host'");
    expect(b).not.toContain(SECRET);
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
    expect(ok.success).toBe(true);

    const undeclared = await run({
      buckets: ["uploads"],
      exports: { buckets: { BUCKET: "avatars" } },
    });
    expect(undeclared.success).toBe(false);
    expect(
      undeclared.success
        ? ""
        : undeclared.error.issues.map((i) => i.message).join("\n"),
    ).toContain("bucket `avatars` is not in services.s3.buckets");

    const twice = await run({ buckets: ["uploads", "uploads"] });
    expect(twice.success).toBe(false);
    expect(
      twice.success ? "" : twice.error.issues.map((i) => i.message).join("\n"),
    ).toContain("bucket `uploads` is listed twice");

    const bad = await run({ buckets: ["Uploads_Dir"] });
    expect(bad.success).toBe(false);
    expect(
      bad.success ? "" : bad.error.issues.map((i) => i.message).join("\n"),
    ).toContain("a bucket name is 3–63 lowercase");

    const collide = await run({ exports: { buckets: { NODE_ENV: "app" } } });
    expect(collide.success).toBe(false);
    const collision = collide.success
      ? undefined
      : collide.error.issues.find(
          (issue) =>
            issue.path.join(".") === "services.s3.exports.buckets.NODE_ENV",
        );
    expect(collision?.message).toContain("`NODE_ENV` is already declared");
    expect(collision?.message).toContain("env.static");
  });
});
