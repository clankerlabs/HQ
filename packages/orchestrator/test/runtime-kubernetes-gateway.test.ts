import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import * as yaml from "yaml";
import type {
  ExportedResource,
  OpenStackArgs,
  StackHandle,
} from "../src/host/engine.js";
import { brokerFor } from "../src/container/broker.js";
import { buildGatewayModel } from "../src/pod/gateway.js";
import { runtimeOf } from "../src/runtime/index.js";
import { describeStep } from "../src/runtime/compose/stage.js";
import {
  gatewayAuth,
  gatewayOrigin,
  renderGateway,
} from "../src/runtime/kubernetes/gateway.js";
import {
  declareKubeHost,
  type KubeHostFacts,
} from "../src/runtime/kubernetes/host.js";
import {
  gatewayClaim,
  gatewaySnapshotObject,
} from "../src/runtime/kubernetes/snapshot.js";
import {
  applyFrontDoor,
  applyKubePod,
  kubeGatewayCredentials,
  kubeHostFacts,
  removeFrontDoor,
} from "../src/runtime/kubernetes/stage.js";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
import { installMocks, runProgram } from "./helpers/host-pulumi-mock.js";
import {
  GATEWAY_SECRET_CANARIES,
  kindGatewayHost,
  kindGatewayValues,
} from "./helpers/kube-gateway.js";
import { aliceModel, objectsYaml, KUBE_HOST } from "./helpers/kube-pods.js";
import { hermeticStateEnv } from "./helpers/state-env.js";

/** The folders every stage of this file keeps its state in: its own, gone when the file ends. */
const STATE_ENV = hermeticStateEnv();

/**
 * THE GATEWAY ON A CLUSTER: the portable gateway model as the objects of the host's stack, in the host's
 * namespace beside Traefik. The rendering is golden (`gateway.kubernetes.yaml`, and the preview of the
 * stack's resources), checked against the API's schemas in the network lane
 * (`runtime-kubernetes.net.test.ts`); the program runs under the provider's mocks, and the stage and
 * the seams the verbs ask run against fakes. `UPDATE_GOLDEN=1` rewrites the golden files.
 */
const GOLDEN_DIR = path.join(__dirname, "fixtures", "golden");
function golden(name: string, text: string): void {
  const file = path.join(GOLDEN_DIR, name);
  if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
  expect(text).toBe(fs.readFileSync(file, "utf8"));
}

const spec = kindGatewayHost();
const values = kindGatewayValues(spec);
const model = buildGatewayModel(spec, values);
const credentials = kubeGatewayCredentials(spec, values);
const cluster = { kubeconfig: "/home/alice/.kube/config", context: "kind-hq" };
const objects = renderGateway({ model, credentials });

const find = (kind: string, name: string) => {
  const hit = objects.find((o) => o.kind === kind && o.metadata.name === name);
  if (!hit) throw new Error(`no ${kind}/${name}`);
  return hit;
};

interface PodSpecJson {
  enableServiceLinks: boolean;
  automountServiceAccountToken: boolean;
  securityContext: Record<string, unknown>;
  containers: {
    name: string;
    image: string;
    ports: { name: string; containerPort: number }[];
    envFrom: unknown[];
    env: { name: string; value: string }[];
    volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[];
    securityContext: Record<string, unknown>;
    resources: Record<string, unknown>;
    startupProbe: unknown;
    readinessProbe: unknown;
    livenessProbe: unknown;
  }[];
  volumes: Record<string, unknown>[];
}
const podSpec = (): PodSpecJson =>
  (
    find("StatefulSet", "gateway").spec as {
      template: { spec: PodSpecJson };
    }
  ).template.spec;

describe("the gateway's objects on a cluster", () => {
  it("the golden rendering: values, credentials, claim, Service, policy, workload and one route per name", () => {
    expect(objects.map((o) => `${o.kind}/${o.metadata.name}`)).toEqual([
      "ConfigMap/gateway-env",
      "Secret/gateway-secrets",
      "PersistentVolumeClaim/gateway-data",
      "Service/gateway",
      "NetworkPolicy/gateway",
      "StatefulSet/gateway",
      "HTTPRoute/gateway",
      "HTTPRoute/gateway-app",
    ]);
    golden("gateway.kubernetes.yaml", objectsYaml(objects));
  });

  it("every object is in the host's namespace and carries the recommended labels", () => {
    for (const o of objects) {
      expect(o.metadata.namespace).toBe("local-system");
      expect(o.metadata.labels).toMatchObject({
        "app.kubernetes.io/name": "gateway",
        "app.kubernetes.io/managed-by": "hq",
        "app.kubernetes.io/part-of": KUBE_HOST,
      });
    }
  });

  it("the plain values are one ConfigMap read whole, so nothing in a value is ever expanded; no credential is among them", () => {
    const cm = find("ConfigMap", "gateway-env") as unknown as {
      data: Record<string, string>;
    };
    expect(cm.data).toEqual(model.env);
    expect(cm.data.GATEWAY_PUBLIC_ORIGIN).toBe("http://gateway.localhost");
    expect(podSpec().containers[0]!.envFrom).toEqual([
      { configMapRef: { name: "gateway-env" } },
    ]);
    // The App's id and the sign-in client's id are public; every value that is a credential is not here.
    for (const v of Object.values(GATEWAY_SECRET_CANARIES))
      if (v.includes("LEAK-CANARY"))
        expect(JSON.stringify(cm)).not.toContain(v.trim());
  });

  it("each credential is a key of the Secret, a file at /run/secrets named by NAME_FILE; no value is in the Pod spec", () => {
    const secret = find("Secret", "gateway-secrets") as unknown as {
      stringData: Record<string, string>;
    };
    expect(Object.keys(secret.stringData)).toEqual(
      model.credentials.map((c) => c.file),
    );
    expect(secret.stringData.gateway_github_app_key).toBe(
      GATEWAY_SECRET_CANARIES.gatewayAppPrivateKey,
    );
    // An optional credential the host holds none of is an empty file, so the mount never lacks a key.
    expect(secret.stringData.gateway_connect_key).toBe(
      GATEWAY_SECRET_CANARIES.gatewayConnectKey ?? "",
    );
    const c = podSpec().containers[0]!;
    expect(c.env).toEqual(
      model.credentials.map((x) => ({
        name: `${x.env}_FILE`,
        value: `/run/secrets/${x.file}`,
      })),
    );
    const outside = JSON.stringify(objects.filter((o) => o.kind !== "Secret"));
    for (const [k, v] of Object.entries(GATEWAY_SECRET_CANARIES))
      if (v.includes("LEAK-CANARY"))
        expect(`${k}: ${outside.includes(v)}`).toBe(`${k}: false`);
    expect(podSpec().volumes).toContainEqual({
      name: "credentials",
      secret: { secretName: "gateway-secrets", defaultMode: 0o440 },
    });
    expect(c.volumeMounts).toContainEqual({
      name: "credentials",
      mountPath: "/run/secrets",
      readOnly: true,
    });
  });

  it("runs as the image's user with every capability dropped and nothing gained, and no Service link over the image's own GATEWAY_PORT", () => {
    const p = podSpec();
    // A Service named `gateway` would put GATEWAY_PORT=tcp://… and GATEWAY_HOST in the container.
    expect(p.enableServiceLinks).toBe(false);
    expect(p.automountServiceAccountToken).toBe(false);
    expect(p.securityContext).toEqual({
      runAsNonRoot: true,
      runAsUser: 10001,
      runAsGroup: 10001,
      fsGroup: 10001,
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(p.containers[0]!.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    });
    expect(p.containers[0]!.resources).toEqual({
      requests: { cpu: "100m", memory: "512Mi" },
      limits: { memory: "2048Mi" },
    });
  });

  it("one replica whose /data is a claim, the one place the data is, and the image's own health route is every probe", () => {
    const set = find("StatefulSet", "gateway").spec as {
      replicas: number;
      serviceName: string;
    };
    expect(set.replicas).toBe(1);
    expect(set.serviceName).toBe("gateway");
    const c = podSpec().containers[0]!;
    expect(c.image).toBe("ghcr.io/acme/factory-gateway:v1.0.0");
    expect(c.volumeMounts).toContainEqual({
      name: "data",
      mountPath: "/data",
    });
    expect(podSpec().volumes).toContainEqual({
      name: "data",
      persistentVolumeClaim: { claimName: "gateway-data" },
    });
    expect(find("PersistentVolumeClaim", "gateway-data").spec).toEqual({
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: "10Gi" } },
    });
    expect(
      renderGateway({ model, credentials, volumeSize: "50Gi" }).find(
        (o) => o.kind === "PersistentVolumeClaim",
      )!.spec,
    ).toMatchObject({ resources: { requests: { storage: "50Gi" } } });
    for (const probe of [c.startupProbe, c.readinessProbe, c.livenessProbe])
      expect(probe).toMatchObject({
        httpGet: { path: "/healthz", port: "api" },
      });
  });

  it("a Service for both ports, a route for each name on the host's Gateway, no forward-auth, and only the front door and the host's pods let in", () => {
    expect(
      (find("Service", "gateway").spec as { ports: unknown[] }).ports,
    ).toEqual([
      { name: "api", port: 8787, targetPort: "api", protocol: "TCP" },
      { name: "app", port: 8788, targetPort: "app", protocol: "TCP" },
    ]);
    const route = (name: string) =>
      find("HTTPRoute", name).spec as {
        parentRefs: Record<string, string>[];
        hostnames: string[];
        rules: { backendRefs: { name: string; port: number }[] }[];
      };
    expect(route("gateway").hostnames).toEqual(["gateway.localhost"]);
    expect(route("gateway").rules[0]!.backendRefs).toEqual([
      { name: "gateway", port: 8787 },
    ]);
    expect(route("gateway-app").hostnames).toEqual(["app.localhost"]);
    expect(route("gateway-app").rules[0]!.backendRefs).toEqual([
      { name: "gateway", port: 8788 },
    ]);
    expect(route("gateway").parentRefs).toEqual([
      {
        group: "gateway.networking.k8s.io",
        kind: "Gateway",
        name: "hq",
        namespace: "local-system",
      },
    ]);
    expect(JSON.stringify(route("gateway"))).not.toContain("ExtensionRef");
    expect(find("NetworkPolicy", "gateway").spec).toMatchObject({
      policyTypes: ["Ingress"],
      ingress: [
        {
          from: [
            {
              podSelector: {
                matchLabels: { "app.kubernetes.io/name": "traefik" },
              },
            },
          ],
          ports: [
            { protocol: "TCP", port: 8787 },
            { protocol: "TCP", port: 8788 },
          ],
        },
        {
          from: [
            {
              namespaceSelector: {
                matchLabels: { "app.kubernetes.io/part-of": KUBE_HOST },
              },
            },
          ],
          ports: [{ protocol: "TCP", port: 8787 }],
        },
      ],
    });
  });

  it("a host that does not serve the app has one port and one route", () => {
    const plain = kindGatewayHost({}, { app: false });
    const m = buildGatewayModel(plain, kindGatewayValues(plain));
    const o = renderGateway({
      model: m,
      credentials: kubeGatewayCredentials(plain, kindGatewayValues(plain)),
    });
    expect(o.filter((x) => x.kind === "HTTPRoute")).toHaveLength(1);
    expect(
      (o.find((x) => x.kind === "Service")!.spec as { ports: unknown[] }).ports,
    ).toHaveLength(1);
  });

  it("the Pod rolls when a value or a credential changes, and not otherwise", () => {
    const sha = (o: typeof objects) =>
      (
        o.find((x) => x.kind === "StatefulSet")!.spec as {
          template: { metadata: { annotations: Record<string, string> } };
        }
      ).template.metadata.annotations["net.clanker.factory/env-sha256"];
    const base = sha(objects);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(sha(renderGateway({ model, credentials }))).toBe(base);
    expect(
      sha(
        renderGateway({
          model: { ...model, env: { ...model.env, GATEWAY_ADMIT: "all" } },
          credentials,
        }),
      ),
    ).not.toBe(base);
    expect(
      sha(
        renderGateway({
          model,
          credentials: { ...credentials, gateway_broker_secret: "rotated" },
        }),
      ),
    ).not.toBe(base);
    // The hash is the only trace of a credential in the Pod spec, and it is one-way.
    expect(base).not.toBe(
      createHash("sha256")
        .update(credentials.gateway_broker_secret!)
        .digest("hex"),
    );
  });

  it("a required credential that was not resolved is refused, and a gateway cluster node is not built here", () => {
    const { gateway_github_app_key: _k, ...missing } = credentials;
    expect(() => renderGateway({ model, credentials: missing })).toThrow(
      /GATEWAY_GITHUB_APP_KEY .*was not resolved/,
    );
    expect(() =>
      renderGateway({
        model: { ...model, ports: { ...model.ports, cluster: 7000 } },
        credentials,
      }),
    ).toThrow(/a node of a gateway cluster .* run it on a machine/);
  });
});

describe("the host's stack under the provider's mocks", () => {
  beforeAll(() => installMocks("hq-host", "local-front-door"));

  const facts = (gateway = true): KubeHostFacts => ({
    id: KUBE_HOST,
    cluster,
    frontDoor: fs.readFileSync(
      path.join(__dirname, "..", "host", "k8s", "front-door.yaml"),
      "utf8",
    ),
    traefikImage: "traefik:v3.3.7@sha256:abc",
    crds: [],
    ...(gateway ? { gateway: { model } } : {}),
  });

  it("declares the gateway beside the front door, every object by its own name: the golden preview", async () => {
    const { run, outputs } = await runProgram(async () => ({
      objects: declareKubeHost(facts(), credentials),
    }));
    const lines = run.resources.map((r) => `create ${r.type} ${r.name}`).sort();
    golden("gateway.kubernetes.preview.txt", `${lines.join("\n")}\n`);
    expect(outputs.objects).toEqual(
      expect.arrayContaining([
        "Namespace/local-system",
        "StatefulSet/gateway",
        "PersistentVolumeClaim/gateway-data",
        "HTTPRoute/gateway-app",
      ]),
    );
    // The credentials are the stack's secrets: the Secret's data is one in the state.
    expect(run.byName("gateway-secrets").type).toBe(
      "kubernetes:core/v1:Secret",
    );
  });

  it("keeps the claim and its namespace when the stack is removed; a stack with no gateway removes its namespace", async () => {
    const withGateway = await runProgram(async () => ({
      objects: declareKubeHost(facts(), credentials),
    }));
    const retained = withGateway.run.resources
      .filter((r) => r.retainOnDelete)
      .map((r) => r.name)
      .sort();
    expect(retained).toEqual(["gateway-data", "local-system"]);
    const without = await runProgram(async () => ({
      objects: declareKubeHost(facts(false)),
    }));
    expect(without.run.resources.filter((r) => r.retainOnDelete)).toEqual([]);
    expect(without.run.resources.map((r) => r.name)).not.toContain("gateway");
  });

  it("what the stack keeps is declared through the provider that adopts: the next `host up` meets the kept claim and namespace instead of failing on `already exists`", async () => {
    const { run } = await runProgram(async () => ({
      objects: declareKubeHost(facts(), credentials),
    }));
    const providerOf = (name: string) => run.byName(name).provider;
    // The retained objects, and only they, name the upserting provider.
    for (const name of ["local-system", "gateway-data"])
      expect(providerOf(name)).toContain("::adopt::");
    expect(run.byName("adopt").inputs).toMatchObject({
      upsertExistingObjects: "true",
    });
    for (const r of run.resources.filter(
      (x) =>
        x.type.startsWith("kubernetes:") &&
        !["local-system", "gateway-data"].includes(x.name) &&
        !x.type.includes("CustomResourceDefinition"),
    ))
      expect([r.name, r.provider.includes("::adopt::")]).toEqual([
        r.name,
        false,
      ]);
    // Without a gateway nothing is kept, so nothing adopts.
    const bare = await runProgram(async () => ({
      objects: declareKubeHost(facts(false)),
    }));
    expect(bare.run.resources.map((r) => r.name)).not.toContain("adopt");
  });
});

describe("the stage", () => {
  const urn = (type: string, name: string) =>
    `urn:pulumi:local-front-door::hq-host::${type}::${name}`;

  function fake(resources: ExportedResource[]) {
    const calls: { op: string; stage: string; args?: OpenStackArgs }[] = [];
    const lines: string[] = [];
    const automation = {
      open: async (args: OpenStackArgs): Promise<StackHandle> => {
        const stage = args.entry.stage;
        calls.push({ op: "open", stage, args });
        return {
          preview: async () => ({ steps: [], summary: {} }),
          up: async () => ({}),
          refresh: async () => undefined,
          destroy: async () => {
            calls.push({ op: "destroy", stage });
            return { steps: [] };
          },
          outputs: async () => ({}),
          hostConfig: async () => undefined,
          export: async () => ({ resources }),
        };
      },
    };
    return {
      calls,
      lines,
      deps: {
        automation,
        env: { ...STATE_ENV },
        fetch: async () => {
          throw new Error("no network in this test");
        },
        log: (l: string) => lines.push(l),
      },
    };
  }

  const pinned = async (url: string) => ({
    ok: true,
    status: 200,
    text: async () => `# ${url}\n`,
  });

  it("the facts hold the gateway's model, never a credential; the credentials are the stage's secrets, by file name", async () => {
    // The pinned definitions are checked against their digests on the runner: a fake for them fails first.
    await expect(
      kubeHostFacts(spec, cluster, pinned, { gateway: { values } }),
    ).rejects.toThrow(/is not the pinned file/);
    const t = fake([]);
    const f: KubeHostFacts = {
      id: KUBE_HOST,
      cluster,
      frontDoor: "",
      traefikImage: "traefik",
      crds: [],
      gateway: { model },
    };
    await applyFrontDoor(spec, t.deps, f, credentials);
    const open = t.calls.find((c) => c.op === "open")!;
    expect(open.stage).toBe("local-front-door");
    expect(open.args!.entry).toMatchObject({
      exportName: "orchestratorKubeFrontDoor",
      input: f,
      secrets: credentials,
    });
    expect(JSON.stringify(open.args!.entry.input)).not.toContain("LEAK-CANARY");
    expect(Object.keys(credentials)).toEqual(
      model.credentials.map((c) => c.file),
    );
  });

  it("host down keeps the gateway's claim and the namespace around it, and says so beside what it deletes", async () => {
    const held: ExportedResource[] = [
      ["kubernetes:core/v1:Namespace", "local-system"],
      ["kubernetes:core/v1:PersistentVolumeClaim", "gateway-data"],
      ["kubernetes:apps/v1:StatefulSet", "gateway"],
      ["kubernetes:core/v1:Secret", "gateway-secrets"],
      ["kubernetes:apps/v1:Deployment", "traefik"],
    ].map(([type, name]) => ({ type: type!, urn: urn(type!, name!) }));
    const dry = fake(held);
    const steps = await removeFrontDoor(spec, dry.deps, cluster, {
      dryRun: true,
    });
    expect(steps.map(describeStep)).toEqual([
      "keep namespace local-system",
      "keep persistentvolumeclaim gateway-data",
      "delete statefulset gateway",
      "delete secret gateway-secrets",
      "delete deployment traefik",
    ]);
    expect(dry.calls.some((c) => c.op === "destroy")).toBe(false);
    const down = fake(held);
    await removeFrontDoor(spec, down.deps, cluster);
    expect(down.calls.some((c) => c.op === "destroy")).toBe(true);
  });

  it("a pod's routes are gated by the gateway's Service when the host has a gateway, and by nothing when it has none", async () => {
    const t = fake([]);
    await applyKubePod(spec, t.deps, {
      model: aliceModel(),
      cluster,
      keepVolumes: true,
      secrets: {},
    });
    expect(
      t.calls.find((c) => c.op === "open")!.args!.entry.input,
    ).toMatchObject({
      auth: {
        url: "http://gateway.local-system.svc:8787/auth/verify",
        service: { namespace: "local-system", name: "gateway", port: 8787 },
      },
    });
    const bare = fake([]);
    const noGateway = HostSpecSchema.parse({ ...spec, gateway: undefined });
    await applyKubePod(noGateway, bare.deps, {
      model: aliceModel(),
      cluster,
      keepVolumes: true,
      secrets: {},
    });
    expect(
      bare.calls.find((c) => c.op === "open")!.args!.entry.input,
    ).not.toHaveProperty("auth");
    expect(gatewayAuth(spec)).toEqual({
      url: "http://gateway.local-system.svc:8787/auth/verify",
      service: { namespace: "local-system", name: "gateway", port: 8787 },
    });
  });
});

describe("what a host with a gateway says to the cluster's pods", () => {
  it("a pod reaches a loopback gateway by its Service, and any other by its public name", () => {
    expect(gatewayOrigin(spec)).toBe("http://gateway.local-system.svc:8787");
    const hosted = kindGatewayHost({
      dns: { provider: "manual", zones: ["acme.example"] },
      gateway: { host: "api.acme.example", imageTag: "v1.0.0" },
    });
    expect(gatewayOrigin(hosted)).toBe("https://api.acme.example");
  });

  it("the broker hands a pod on a cluster the Service, as it hands one on a machine Traefik's name, and probes at the public origin", async () => {
    const urls: string[] = [];
    const b = await brokerFor(
      spec,
      { [spec.gateway!.brokerSecretFrom.replace(/^secret:/, "")]: "s" },
      { login: "alice", subject: async () => "github:42" },
      ["https://github.com/o/a.git"],
      async (url) => {
        urls.push(url);
        return new Response(null, { status: 204 });
      },
    );
    expect(b?.url).toBe(
      "http://gateway.local-system.svc:8787/broker/git-credential",
    );
    expect(urls).toEqual([
      "http://gateway.localhost/broker/git-credential?probe=1&repo=o%2Fa",
    ]);
  });

  it("each runtime answers where the gateway's data is: a Docker volume, or a claim read through its Pod", () => {
    expect(
      runtimeOf({ runtime: "compose" } as HostSpec).gatewayData(spec),
    ).toEqual({ kind: "volume", volume: "gateway_gateway-data" });
    expect(runtimeOf(spec).gatewayData(spec)).toEqual({
      kind: "claim",
      namespace: "local-system",
      claim: "gateway-data",
      workload: "gateway",
      pod: "gateway-0",
      container: "gateway",
      tarball: ["tar", "-C", "/data", "-cf", "-", "."],
    });
    expect(gatewayClaim(spec)).toMatchObject({ pod: "gateway-0" });
    // The Pod the tarball is read through is the one the workload declares.
    const set = yaml.parse(
      objectsYaml(objects.filter((o) => o.kind === "StatefulSet")),
    );
    expect(`${set.metadata.name}-0`).toBe(gatewayClaim(spec).pod);
    expect(set.spec.template.spec.containers[0].name).toBe(
      gatewayClaim(spec).container,
    );
  });

  it("a volume snapshot of the claim, by the cluster's class when one is named", () => {
    expect(gatewaySnapshotObject(spec, "gateway-20261218")).toEqual({
      apiVersion: "snapshot.storage.k8s.io/v1",
      kind: "VolumeSnapshot",
      metadata: {
        name: "gateway-20261218",
        namespace: "local-system",
        labels: {
          "app.kubernetes.io/name": "gateway",
          "app.kubernetes.io/managed-by": "hq",
          "app.kubernetes.io/part-of": "local",
        },
      },
      spec: { source: { persistentVolumeClaimName: "gateway-data" } },
    });
    expect(
      gatewaySnapshotObject(spec, "s", "csi-snapshots").spec,
    ).toMatchObject({ volumeSnapshotClassName: "csi-snapshots" });
  });

  it("a runtime that is not built answers neither", () => {
    const inPlace = { ...spec, runtime: "in-place" } as HostSpec;
    expect(() => runtimeOf(inPlace).gatewayOrigin(inPlace)).toThrow(
      /host local: a developer environment in the sandbox itself/,
    );
    expect(() => runtimeOf(inPlace).gatewayData(inPlace)).toThrow(/not built/);
  });
});

describe("the host spec's refusals for a gateway on a cluster", () => {
  const issues = (gateway: Record<string, unknown>): string[] => {
    const base = yaml.parse(yaml.stringify(spec)) as Record<string, unknown>;
    const r = HostSpecSchema.safeParse({
      ...base,
      gateway: { ...(base.gateway as object), ...gateway },
    });
    return r.success
      ? []
      : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  };

  it("takes the gateway of a kind host, and refuses a gateway that runs on another host and a gateway cluster node, each with the reason", () => {
    expect(issues({})).toEqual([]);
    expect(issues({ remote: true }).join("\n")).toMatch(
      /^gateway\.remote: `gateway\.remote` points a host's pods at a gateway that runs on another host/m,
    );
    expect(
      issues({
        cluster: {
          bucket: "s3://acme-hq/",
          endpoint: "https://acct.r2.cloudflarestorage.com",
        },
      }).join("\n"),
    ).toMatch(
      /^gateway\.cluster: `gateway\.cluster` makes this host one node/m,
    );
  });

  it("a machine takes both, as before", () => {
    const machine = HostSpecSchema.safeParse({
      ...yaml.parse(
        fs.readFileSync(
          path.join(
            __dirname,
            "..",
            "..",
            "..",
            "examples",
            ".hq",
            "hosts",
            "acme.yml",
          ),
          "utf8",
        ),
      ),
    });
    expect(machine.success).toBe(true);
  });
});
