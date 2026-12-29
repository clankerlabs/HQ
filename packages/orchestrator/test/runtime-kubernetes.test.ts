import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import * as yaml from "yaml";
import type {
  ExportedResource,
  OpenStackArgs,
  StackHandle,
} from "../src/host/engine.js";
import {
  egressHosts,
  readDockerfiles,
  readProviderPlugins,
} from "../src/egress/hosts.js";
import { readImageSources } from "../src/egress/sources.js";
import { initHost } from "../src/init-host.js";
import { KUBERNETES_PROVIDER_PACKAGES } from "../src/infra/workdir.js";
import type { PodModel } from "../src/pod/model.js";
import { runtimeOf } from "../src/runtime/index.js";
import { describeStep } from "../src/runtime/compose/stage.js";
import {
  declareKubeHost,
  definitionObjects,
  frontDoorObjects,
  hostNamespaceObject,
  type KubeHostFacts,
} from "../src/runtime/kubernetes/host.js";
import {
  podNamespace,
  SECRETS_ANNOTATION,
} from "../src/runtime/kubernetes/names.js";
import { CLUSTER_PINS, fetchPinned } from "../src/runtime/kubernetes/pins.js";
import { declareKubePod } from "../src/runtime/kubernetes/program.js";
import {
  addressParts,
  fixedAddresses,
  fixedValues,
  METADATA_RANGES,
  parseEnvFile,
  podGroups,
  renderPod,
  type KubeObject,
  type KubePodInput,
} from "../src/runtime/kubernetes/render.js";
import {
  applyFrontDoor,
  applyKubePod,
  kubeClusterOf,
  kubeHostFacts,
  removeFrontDoor,
  removeKubePod,
} from "../src/runtime/kubernetes/stage.js";
import { kubeconfigOf } from "../src/transport/kubeconfig.js";
import {
  describeStatus,
  podStatus,
  statusPaths,
} from "../src/runtime/kubernetes/status.js";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../src/schema/host.js";
import { installMocks, runProgram } from "./helpers/host-pulumi-mock.js";
import {
  aliceModel,
  isolatedModel,
  KUBE_HOST,
  objectsYaml,
  secretsFor,
} from "./helpers/kube-pods.js";
import { REPO_ROOT } from "./helpers/specs.js";
import { hermeticStateEnv } from "./helpers/state-env.js";

/** The folders every stage of this file keeps its state in: its own, gone when the file ends. */
const STATE_ENV = hermeticStateEnv();

/**
 * THE KUBERNETES RUNTIME: the portable pod model as a cluster's objects, declared as the pod's own
 * stage. The rendering of alice's baseline pod (and of her pod with the egress proxy and an isolated
 * member) is golden, and a network test checks both against the API's schemas (kubeconform,
 * `runtime-kubernetes.net.test.ts`). The program runs under the provider's mocks; the stages run
 * against a fake automation. `UPDATE_GOLDEN=1` rewrites the golden files.
 */
const GOLDEN_DIR = path.join(__dirname, "fixtures", "golden");
const GATEWAY = { namespace: `${KUBE_HOST}-system` };
const AUTH: KubePodInput["auth"] = {
  url: "http://gateway.local-system.svc:8080/auth/verify",
  service: { namespace: `${KUBE_HOST}-system`, name: "gateway", port: 8080 },
};

function golden(name: string, text: string): void {
  const file = path.join(GOLDEN_DIR, name);
  if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
  expect(text).toBe(fs.readFileSync(file, "utf8"));
}

const render = (
  model: PodModel,
  over: Partial<KubePodInput> = {},
  files: Record<string, string> = {},
  ips: Record<string, string> = {},
): KubeObject[] =>
  renderPod(
    {
      host: KUBE_HOST,
      model,
      secrets: secretsFor(model, files),
      gateway: GATEWAY,
      ...over,
    },
    fixedValues(ips),
  );

const find = (objects: KubeObject[], kind: string, name: string) => {
  const hit = objects.find((o) => o.kind === kind && o.metadata.name === name);
  if (!hit)
    throw new Error(
      `no ${kind}/${name}; have ${objects.map((o) => `${o.kind}/${o.metadata.name}`).join(", ")}`,
    );
  return hit;
};

interface PodSpecJson {
  runtimeClassName?: string;
  dnsPolicy?: string;
  dnsConfig?: { nameservers: string[] };
  initContainers?: Record<string, unknown>[];
  containers: Record<string, unknown>[];
  volumes?: Record<string, unknown>[];
}
const podSpec = (o: KubeObject): PodSpecJson =>
  (o.spec as { template: { spec: PodSpecJson } }).template.spec;

const ISOLATED_IPS = {
  egress: "10.96.7.2",
  lab: "10.96.7.10",
  net: "10.96.7.1",
};

describe("alice's baseline pod on a cluster", () => {
  it("renders to golden objects (pod-dev-alice.kubernetes.yaml)", () => {
    golden(
      "pod-dev-alice.kubernetes.yaml",
      objectsYaml(render(aliceModel(), { auth: AUTH })),
    );
  });

  it("is one namespace, labelled, with the members as containers of ONE Pod", () => {
    const objects = render(aliceModel());
    const ns = podNamespace(KUBE_HOST, "dev-alice");
    expect(ns).toBe("local-dev-alice");
    for (const o of objects) {
      expect(o.metadata.labels).toMatchObject({
        "app.kubernetes.io/managed-by": "hq",
        "app.kubernetes.io/part-of": KUBE_HOST,
        "app.kubernetes.io/instance": "dev-alice",
      });
      if (o.kind !== "Namespace") expect(o.metadata.namespace).toBe(ns);
    }
    const sets = objects.filter((o) => o.kind === "StatefulSet");
    expect(sets.map((s) => s.metadata.name)).toEqual(["net"]);
    expect((sets[0]!.spec as { replicas: number }).replicas).toBe(1);
    const spec = podSpec(sets[0]!);
    // `net` is waited for healthy: a native sidecar with its health as the startup probe; the Redis
    // the REST proxy waits for is one too.
    const init = spec.initContainers!.map((c) => [
      c.name,
      c.restartPolicy,
      "startupProbe" in c,
    ]);
    expect(init).toEqual([
      ["net", "Always", true],
      ["hello-redis", "Always", false],
    ]);
    expect(spec.containers.map((c) => c.name)).toEqual([
      "hello",
      "hello-redis-rest",
      "other",
    ]);
  });

  it("repo-data and every named volume is a claim of the namespace", () => {
    const objects = render(aliceModel());
    const claims = objects.filter((o) => o.kind === "PersistentVolumeClaim");
    expect(claims.map((c) => c.metadata.name)).toEqual(aliceModel().volumes);
    expect(claims.map((c) => c.metadata.name)).toContain("hello-repo-data");
    for (const c of claims)
      expect(c.metadata.annotations).toEqual({
        "pulumi.com/skipAwait": "true",
      });
    const sized = render(aliceModel(), { volumeSize: "40Gi" }).find(
      (o) => o.kind === "PersistentVolumeClaim",
    )!;
    expect(sized.spec).toMatchObject({
      resources: { requests: { storage: "40Gi" } },
    });
  });

  it("puts no secret value in a Pod spec: env files and references are Secrets", () => {
    const model = aliceModel();
    const secrets = secretsFor(model);
    const objects = render(model);
    const specs = JSON.stringify(
      objects.filter((o) => o.kind === "StatefulSet"),
    );
    expect(specs).not.toContain("FACTORY_USER=alice");
    expect(specs).not.toContain("value-of-");
    const hello = podSpec(find(objects, "StatefulSet", "net")).containers.find(
      (c) => c.name === "hello",
    )!;
    expect(hello.envFrom).toEqual([{ secretRef: { name: "hello-env" } }]);
    const env = find(objects, "Secret", "hello-env");
    const file = model.containers.find((c) => c.name === "hello")!.envFiles[0]!;
    expect(env.stringData).toEqual(
      Object.fromEntries(parseEnvFile(secrets[`file:${file.path}`]!)),
    );
  });

  it("a read-only file is a key of the container's files Secret; a writable host folder is the Pod's scratch", () => {
    const objects = render(aliceModel());
    const net = podSpec(find(objects, "StatefulSet", "net"));
    const hello = net.containers.find((c) => c.name === "hello")!;
    expect(hello.volumeMounts).toEqual(
      expect.arrayContaining([
        {
          name: "hello-files",
          mountPath: "/opt/factory/manifest.json",
          subPath: "manifest.json",
          readOnly: true,
        },
        {
          name: "hello-files",
          mountPath: "/opt/factory/env/env.txt",
          subPath: "env.txt",
          readOnly: true,
        },
      ]),
    );
    expect(net.volumes).toEqual(
      expect.arrayContaining([
        { name: "host-opt-factory-dynamic", emptyDir: {} },
        { name: "hello-files", secret: { secretName: "hello-files" } },
        {
          name: "hello-repo-data",
          persistentVolumeClaim: { claimName: "hello-repo-data" },
        },
      ]),
    );
  });

  it("refuses a file the stage was given no contents for", () => {
    const model = aliceModel();
    const secrets = secretsFor(model);
    const manifest = Object.keys(secrets).find((k) =>
      k.endsWith("/hello/manifest.json"),
    )!;
    delete secrets[manifest];
    expect(() =>
      renderPod(
        { host: KUBE_HOST, model, secrets, gateway: GATEWAY },
        fixedValues({}),
      ),
    ).toThrow(
      /the hello container reads .*\/hello\/manifest\.json, and the stage was given no contents for it/,
    );
  });

  it("each route is a port of its Pod's Service and an HTTPRoute on the host's Gateway, gated when the host is", () => {
    const objects = render(aliceModel(), { auth: AUTH });
    const svc = find(objects, "Service", "net");
    expect(
      (svc.spec as { ports: { port: number }[] }).ports.map((p) => p.port),
    ).toEqual(expect.arrayContaining([3000, 4321, 4400]));
    const routes = objects.filter((o) => o.kind === "HTTPRoute");
    expect(routes.map((r) => r.metadata.name)).toEqual([
      "hello-web",
      "other-site",
      "other-docs",
    ]);
    const web = routes[0]!.spec as {
      parentRefs: Record<string, unknown>[];
      rules: {
        filters?: unknown[];
        backendRefs: Record<string, unknown>[];
        matches: unknown[];
      }[];
    };
    expect(web.parentRefs).toEqual([
      {
        group: "gateway.networking.k8s.io",
        kind: "Gateway",
        name: "hq",
        namespace: "local-system",
      },
    ]);
    expect(web.rules[0]!.backendRefs).toEqual([{ name: "net", port: 3000 }]);
    expect(web.rules[0]!.filters).toEqual([
      {
        type: "ExtensionRef",
        extensionRef: {
          group: "traefik.io",
          kind: "Middleware",
          name: "pod-auth",
        },
      },
    ]);
    // The sign-in callback goes to the gateway, past the middleware.
    expect(web.rules[1]).toEqual({
      matches: [{ path: { type: "PathPrefix", value: "/.cn/auth/" } }],
      backendRefs: [{ name: "gateway", namespace: "local-system", port: 8080 }],
    });
    expect(find(objects, "Middleware", "pod-auth").spec).toEqual({
      forwardAuth: {
        address: AUTH!.url,
        trustForwardHeader: true,
        authResponseHeaders: ["X-Forwarded-User"],
      },
    });
    // A host whose routes are not gated: no middleware, no filter, no grant.
    const open = render(aliceModel());
    expect(open.some((o) => o.kind === "Middleware")).toBe(false);
    expect(open.some((o) => o.kind === "ReferenceGrant")).toBe(false);
    expect(JSON.stringify(open)).not.toContain("ExtensionRef");
  });

  it("the sign-in callback reaches the gateway in the host's namespace only because that namespace grants it", () => {
    const objects = render(aliceModel(), { auth: AUTH });
    const ns = podNamespace(KUBE_HOST, "dev-alice");
    const grant = find(objects, "ReferenceGrant", ns);
    expect(grant.metadata.namespace).toBe("local-system");
    expect(grant.spec).toEqual({
      from: [
        {
          group: "gateway.networking.k8s.io",
          kind: "HTTPRoute",
          namespace: ns,
        },
      ],
      to: [{ group: "", kind: "Service", name: "gateway" }],
    });
    // Every cross-namespace backend of a route is one a grant in its namespace covers.
    for (const r of objects.filter((o) => o.kind === "HTTPRoute")) {
      const refs = (
        r.spec as {
          rules: { backendRefs: { name: string; namespace?: string }[] }[];
        }
      ).rules.flatMap((x) => x.backendRefs);
      for (const b of refs.filter((x) => x.namespace !== undefined)) {
        expect(b.namespace).toBe(grant.metadata.namespace);
        expect(
          (grant.spec as { to: { name: string }[] }).to.map((t) => t.name),
        ).toContain(b.name);
      }
    }
  });

  it("egress: default deny, the namespace itself, the front door in, the cluster's DNS and the way out", () => {
    const objects = render(aliceModel());
    const policies = objects.filter((o) => o.kind === "NetworkPolicy");
    expect(policies.map((p) => p.metadata.name)).toEqual([
      "default-deny",
      "within-pod",
      "from-front-door",
      "cluster-dns",
      "way-out",
    ]);
    expect(policies[0]!.spec).toEqual({
      podSelector: {},
      policyTypes: ["Ingress", "Egress"],
    });
    expect(
      JSON.stringify(find(objects, "NetworkPolicy", "from-front-door").spec),
    ).toContain('"kubernetes.io/metadata.name":"local-system"');
  });

  it("the way out is out: the metadata service and the cluster's own ranges are excepted", () => {
    const wayOut = (over: Partial<KubePodInput> = {}) =>
      (
        find(render(aliceModel(), over), "NetworkPolicy", "way-out").spec as {
          egress: { to: { ipBlock: { cidr: string; except: string[] } }[] }[];
        }
      ).egress[0]!.to.map((t) => t.ipBlock);
    expect(wayOut()).toEqual([
      { cidr: "0.0.0.0/0", except: ["169.254.0.0/16"] },
      { cidr: "::/0", except: ["fd00:ec2::254/128", "fe80::/10"] },
    ]);
    expect(METADATA_RANGES.v4).toContain("169.254.0.0/16");
    expect(
      wayOut({
        clusterRanges: ["10.244.0.0/16", "10.96.0.0/12", "fd00:10::/64"],
      }),
    ).toEqual([
      {
        cidr: "0.0.0.0/0",
        except: ["169.254.0.0/16", "10.244.0.0/16", "10.96.0.0/12"],
      },
      {
        cidr: "::/0",
        except: ["fd00:ec2::254/128", "fe80::/10", "fd00:10::/64"],
      },
    ]);
  });

  it("a pod reaches the host's gateway Service, its port alone, even where the way out leaves out the cluster's ranges", () => {
    const gateway = { namespace: "local-system", name: "gateway", port: 8787 };
    const toGateway = (over: Partial<KubePodInput>) =>
      find(render(aliceModel(), over), "NetworkPolicy", "to-gateway").spec;
    const ranges = ["10.244.0.0/16", "10.96.0.0/12"];
    const spec = toGateway({
      auth: {
        url: "http://gateway.local-system.svc:8787/auth/verify",
        service: gateway,
      },
      clusterRanges: ranges,
    });
    expect(spec).toEqual({
      podSelector: {},
      policyTypes: ["Egress"],
      egress: [
        {
          to: [
            {
              namespaceSelector: {
                matchLabels: { "kubernetes.io/metadata.name": "local-system" },
              },
              podSelector: {
                matchLabels: { "app.kubernetes.io/name": "gateway" },
              },
            },
          ],
          ports: [{ protocol: "TCP", port: 8787 }],
        },
      ],
    });
    // A pod on an internal-only network has no way out at all, and still has this rule.
    const internal = aliceModel();
    for (const n of internal.networks) n.internal = true;
    expect(
      find(
        render(internal, { auth: { url: "http://x", service: gateway } }),
        "NetworkPolicy",
        "to-gateway",
      ),
    ).toBeDefined();
    // A host with no gateway has none.
    expect(() => toGateway({})).toThrow(/no NetworkPolicy\/to-gateway/);
  });

  it("a memory and CPU ceiling are the container's requests and limits", () => {
    const model = aliceModel();
    const hello = model.containers.find((c) => c.name === "hello")!;
    hello.limits = { ...hello.limits, memoryMib: 2048, cpus: 1.5 };
    const c = podSpec(
      find(render(model), "StatefulSet", "net"),
    ).containers.find((x) => x.name === "hello")!;
    expect(c.resources).toEqual({
      requests: { memory: "2048Mi", cpu: "1.5" },
      limits: { memory: "2048Mi", cpu: "1.5" },
    });
  });

  it("writes `$(` as `$$(` so the API expands nothing in env, command and args", () => {
    const model = aliceModel();
    const hello = model.containers.find((c) => c.name === "hello")!;
    hello.env = { ...hello.env, SHELLISH: "$(whoami) and $HOME" };
    hello.command = ["sh", "-c", "echo $(date)"];
    const c = podSpec(
      find(render(model), "StatefulSet", "net"),
    ).containers.find((x) => x.name === "hello")!;
    expect(c.env).toEqual(
      expect.arrayContaining([
        { name: "SHELLISH", value: "$$(whoami) and $HOME" },
      ]),
    );
    expect(c.args).toEqual(["sh", "-c", "echo $$(date)"]);
  });
});

describe("inner Docker on a cluster", () => {
  const withInnerDocker = (): PodModel => {
    const model = isolatedModel().model;
    const lab = model.containers.find((c) => c.name === "lab")!;
    lab.dev = { ...lab.dev!, innerDocker: true };
    return model;
  };

  it("is the cluster's RuntimeClass when it has one", () => {
    const { proxyFile } = isolatedModel();
    const objects = render(
      withInnerDocker(),
      { runtimeClass: "sysbox-runc" },
      { "proxy.yaml": proxyFile },
      ISOLATED_IPS,
    );
    expect(podSpec(find(objects, "StatefulSet", "lab")).runtimeClassName).toBe(
      "sysbox-runc",
    );
    for (const name of ["net", "egress"])
      expect(
        podSpec(find(objects, "StatefulSet", name)).runtimeClassName,
      ).toBeUndefined();
  });

  it("is refused, with the reason, on a cluster with none", () => {
    const { proxyFile } = isolatedModel();
    expect(() =>
      render(withInnerDocker(), {}, { "proxy.yaml": proxyFile }, ISOLATED_IPS),
    ).toThrow(
      "pod dev-alice: lab runs Docker inside its container (`features.innerDocker`), and the cluster has no RuntimeClass for it: install sysbox on the nodes and its RuntimeClass, or turn inner Docker off in the dev-container file",
    );
  });
});

describe("alice's pod with the egress proxy and an isolated member", () => {
  const rendered = () => {
    const { model, proxyFile } = isolatedModel();
    return render(model, {}, { "proxy.yaml": proxyFile }, ISOLATED_IPS);
  };

  it("renders to golden objects (pod-dev-alice-isolated.kubernetes.yaml)", () => {
    golden("pod-dev-alice-isolated.kubernetes.yaml", objectsYaml(rendered()));
  });

  it("an isolated member and the egress proxy are each their own Pod", () => {
    const { model } = isolatedModel();
    expect(podGroups(model).map((g) => g.owner.name)).toEqual([
      "net",
      "lab",
      "egress",
    ]);
    expect(
      rendered()
        .filter((o) => o.kind === "StatefulSet")
        .map((o) => o.metadata.name),
    ).toEqual(["net", "lab", "egress"]);
  });

  it("a fixed address is its holder's Service: resolvers name the cluster IP, the holder binds every address", () => {
    const { model } = isolatedModel();
    expect([...fixedAddresses(model)]).toEqual([
      ["172.16.7.10", "lab"],
      ["172.16.7.2", "egress"],
    ]);
    const objects = rendered();
    for (const name of ["net", "lab"]) {
      const spec = podSpec(find(objects, "StatefulSet", name));
      expect(spec.dnsPolicy).toBe("None");
      expect(spec.dnsConfig).toEqual({ nameservers: [ISOLATED_IPS.egress] });
    }
    const proxy = yaml.parse(
      (
        find(objects, "Secret", "egress-files").stringData as Record<
          string,
          string
        >
      )["proxy.yaml"]!,
    ) as { dns: { proxy_ip: string }; management: { listen: string } };
    expect(proxy.dns.proxy_ip).toBe(ISOLATED_IPS.egress);
    expect(proxy.management.listen).toBe("0.0.0.0:9091");
    const svc = find(objects, "Service", "egress").spec as {
      ports: { name: string; port: number; protocol: string }[];
    };
    expect(svc.ports.map((p) => `${p.name}/${p.protocol}`)).toEqual([
      "dns-udp/UDP",
      "dns-tcp/TCP",
      "p80/TCP",
      "p443/TCP",
      "p9091/TCP",
    ]);
  });

  it("no Docker address survives: net's lockdown names the proxy's Service, and every file and env of the pod with it", () => {
    const { model } = isolatedModel();
    const objects = rendered();
    const netEnv = find(objects, "Secret", "net-env").stringData as Record<
      string,
      string
    >;
    expect(netEnv).toMatchObject({
      FACTORY_EGRESS_PROXY_IP: ISOLATED_IPS.egress,
      // The egress network's range has no counterpart: the proxy's Service is the one place to reach.
      FACTORY_EGRESS_SUBNET: `${ISOLATED_IPS.egress}/32`,
      FACTORY_POD_JUMP_TARGETS: expect.stringMatching(
        new RegExp(`^${ISOLATED_IPS.lab.replace(/\./g, "\\.")}:\\d+$`),
      ),
      FACTORY_EGRESS_MANAGEMENT_URL: `http://${ISOLATED_IPS.egress}:9091`,
    });
    const docker = [...fixedAddresses(model).keys()];
    const subnet = model.networks.find((n) => n.addressing)!.addressing!.subnet;
    const text = JSON.stringify(objects);
    for (const a of [...docker, subnet])
      expect(text).not.toContain(a.replace(/\/\d+$/, ""));
    expect(objectsYaml(objects)).not.toMatch(/172\.16\.7\./);
    // An env literal is read the same way, with `$(` still written so nothing is expanded.
    const withLiteral = structuredClone(model);
    withLiteral.containers.find((c) => c.name === "lab")!.env.PROXY_AT =
      `http://${docker[1]}:3128 $(x)`;
    const lab = podSpec(
      find(
        render(withLiteral, {}, { "proxy.yaml": "" }, ISOLATED_IPS),
        "StatefulSet",
        "lab",
      ),
    ).containers[0]!;
    expect(lab.env).toEqual(
      expect.arrayContaining([
        { name: "PROXY_AT", value: `http://${ISOLATED_IPS.egress}:3128 $$(x)` },
      ]),
    );
  });

  it("only what the model lets out gets out; the isolated member resolves through the proxy alone", () => {
    const objects = rendered();
    const selected = (name: string) =>
      (
        find(objects, "NetworkPolicy", name).spec as {
          podSelector: { matchExpressions: { values: string[] }[] };
        }
      ).podSelector.matchExpressions[0]!.values;
    expect(selected("cluster-dns")).toEqual(["egress"]);
    expect(selected("way-out")).not.toContain("lab");
    expect(selected("way-out")).toContain("egress");
  });

  it("splits a text at the fixed addresses it names", () => {
    const addresses = new Map([
      ["172.16.7.2", "egress"],
      ["172.16.7.10", "lab"],
    ]);
    expect(
      addressParts("dns 172.16.7.2 and 172.16.7.10:4321", addresses),
    ).toEqual([
      "dns ",
      { serviceIp: "egress" },
      " and ",
      { serviceIp: "lab" },
      ":4321",
    ]);
    // Its holder binds the port on every address of its Pod.
    expect(
      addressParts("listen: 172.16.7.2:9091", addresses, "egress"),
    ).toEqual(["listen: 0.0.0.0:9091"]);
    // Not a longer address that starts or ends with one.
    expect(addressParts("172.16.7.20 1172.16.7.2", addresses)).toEqual([
      "172.16.7.20 1172.16.7.2",
    ]);
  });

  it("refuses a Service with no port for an address another container names", () => {
    const { model, proxyFile } = isolatedModel();
    const lab = model.containers.find((c) => c.name === "lab")!;
    lab.dev = { ...lab.dev!, ports: [] };
    delete (lab.dev as { sshPort?: number }).sshPort;
    model.routes = model.routes.filter((r) => r.container !== "lab");
    expect(() =>
      render(model, {}, { "proxy.yaml": proxyFile }, ISOLATED_IPS),
    ).toThrow(
      /lab holds 172\.16\.7\.10, which another container names, and has no port/,
    );
  });
});

describe("the pod's stage under the provider's mocks", () => {
  beforeAll(() => installMocks("hq-host", "local-dev-alice"));

  const cluster = {
    kubeconfig: "/home/alice/.kube/config",
    context: "kind-hq",
  };

  it("declares every object with the Kubernetes provider: the golden preview (pod-dev-alice.kubernetes.preview.txt)", async () => {
    const model = aliceModel();
    const { run, outputs } = await runProgram(async () =>
      declareKubePod(
        {
          host: KUBE_HOST,
          model,
          cluster,
          keepVolumes: true,
          gateway: GATEWAY,
          auth: AUTH,
        },
        secretsFor(model),
      ),
    );
    // Sorted: the order resources reach the monitor follows when their inputs resolve.
    const lines = run.resources.map((r) => `create ${r.type} ${r.name}`).sort();
    golden("pod-dev-alice.kubernetes.preview.txt", `${lines.join("\n")}\n`);
    expect(outputs.namespace).toBe("local-dev-alice");
    const inputs = run.byName("cluster").inputs;
    expect(inputs).toMatchObject({
      kubeconfig: cluster.kubeconfig,
      context: "kind-hq",
    });
    // A cluster that does not answer fails the run: it never empties the state (an expired token, a VPN down).
    expect(inputs).not.toHaveProperty("deleteUnreachable");
    expect(inputs).not.toHaveProperty("upsertExistingObjects");
  });

  it("drops what the stage holds only for a cluster the caller says is gone", async () => {
    const model = aliceModel();
    const { run } = await runProgram(async () =>
      declareKubePod(
        {
          host: KUBE_HOST,
          model,
          cluster: { ...cluster, gone: true },
          keepVolumes: false,
          gateway: GATEWAY,
        },
        secretsFor(model),
      ),
    );
    expect(run.byName("cluster").inputs).toMatchObject({
      deleteUnreachable: "true",
    });
  });

  it("a workload follows the Secrets it reads: a changed value replaces the Pod, an unchanged one does not", async () => {
    const model = aliceModel();
    const annotation = async (over: Record<string, string> = {}) => {
      const secrets = { ...secretsFor(model), ...over };
      const { run } = await runProgram(async () =>
        declareKubePod(
          {
            host: KUBE_HOST,
            model,
            cluster,
            keepVolumes: true,
            gateway: GATEWAY,
          },
          secrets,
        ),
      );
      const net = run.byName("net").inputs as {
        spec: {
          template: { metadata: { annotations: Record<string, string> } };
        };
      };
      return net.spec.template.metadata.annotations[SECRETS_ANNOTATION];
    };
    const base = await annotation();
    expect(base).toMatch(/hello-env=[0-9a-f]{8}/);
    expect(base).toMatch(/hello-files=[0-9a-f]{8}/);
    // Versions, never what the Secrets hold.
    expect(base).not.toContain("value-of-");
    expect(await annotation()).toBe(base);
    const secretName = model.containers
      .flatMap((c) => Object.values(c.env))
      .find((v) => typeof v !== "string") as { secret: string } | undefined;
    const file = model.containers
      .flatMap((c) => c.envFiles)
      .find((f) => f.path.includes("/hello/"))!;
    // An env file that changes.
    expect(
      await annotation({ [`file:${file.path}`]: "FACTORY_USER=bob\n" }),
    ).not.toBe(base);
    // A secret by reference that changes (the pod's own, when it names one).
    if (secretName)
      expect(await annotation({ [secretName.secret]: "rotated" })).not.toBe(
        base,
      );
  });

  it("keeps the namespace and the claims on removal when the pod keeps its volumes", async () => {
    const model = aliceModel();
    for (const keep of [true, false]) {
      const { run } = await runProgram(async () =>
        declareKubePod(
          {
            host: KUBE_HOST,
            model,
            cluster,
            keepVolumes: keep,
            gateway: GATEWAY,
          },
          secretsFor(model),
        ),
      );
      for (const r of run.resources) {
        const data =
          r.type === "kubernetes:core/v1:Namespace" ||
          r.type === "kubernetes:core/v1:PersistentVolumeClaim";
        expect([r.name, r.retainOnDelete]).toEqual([r.name, data && keep]);
      }
    }
  });

  it("only the volumes: the namespace and the claims, nothing else", async () => {
    const model = aliceModel();
    const { run, outputs } = await runProgram(async () =>
      declareKubePod(
        {
          host: KUBE_HOST,
          model: { ...model, containers: [], routes: [] },
          cluster,
          keepVolumes: true,
          gateway: GATEWAY,
          only: "volumes",
        },
        {},
      ),
    );
    expect(
      new Set(
        run.resources
          .map((r) => r.type)
          .filter((t) => !t.startsWith("pulumi:providers:")),
      ),
    ).toEqual(
      new Set([
        "kubernetes:core/v1:Namespace",
        "kubernetes:core/v1:PersistentVolumeClaim",
      ]),
    );
    expect(outputs.objects).toHaveLength(1 + model.volumes.length);
  });

  it("a value that names a fixed address carries the Service's cluster IP once it exists", async () => {
    const { model, proxyFile } = isolatedModel();
    const { run } = await runProgram(async () =>
      declareKubePod(
        {
          host: KUBE_HOST,
          model,
          cluster,
          keepVolumes: true,
          gateway: GATEWAY,
        },
        secretsFor(model, { "proxy.yaml": proxyFile }),
      ),
    );
    const net = run.byName("net");
    const nameservers = (
      net.inputs as {
        spec: { template: { spec: { dnsConfig: { nameservers: string[] } } } };
      }
    ).spec.template.spec.dnsConfig.nameservers;
    expect(nameservers).toHaveLength(1);
    expect(nameservers[0]).toMatch(/^10\.96\.0\.\d+$/);
    expect(nameservers[0]).not.toBe("172.16.7.2");
    // Every Secret's data is a secret of the state: the mock sees the value, the monitor the marker.
    expect(run.byName("egress-files").type).toBe("kubernetes:core/v1:Secret");
  });
});

describe("the host's front door", () => {
  beforeAll(() => installMocks("hq-host", "local-front-door"));

  const facts = (hostPort?: number): KubeHostFacts => ({
    id: KUBE_HOST,
    cluster: { kubeconfig: "/k" },
    frontDoor: fs.readFileSync(
      path.join(REPO_ROOT, "packages/orchestrator/host/k8s/front-door.yaml"),
      "utf8",
    ),
    traefikImage: "traefik:v3.8.3@sha256:abc",
    ...(hostPort !== undefined ? { hostPort } : {}),
    crds: [],
  });

  it("fills in the host's names, labels each object and binds the web port to the node's when asked", () => {
    const objects = frontDoorObjects(facts(80));
    expect(objects.map((o) => `${o.kind}/${o.metadata.name}`)).toEqual([
      "ServiceAccount/traefik",
      "ClusterRole/local-system-traefik",
      "ClusterRoleBinding/local-system-traefik",
      "Deployment/traefik",
      "Service/traefik",
      "GatewayClass/local-system",
      "Gateway/hq",
    ]);
    const text = JSON.stringify(objects);
    expect(text).not.toMatch(/HQ_[A-Z_]+/);
    for (const o of objects)
      expect(o.metadata.labels).toMatchObject({
        "app.kubernetes.io/managed-by": "hq",
        "app.kubernetes.io/part-of": KUBE_HOST,
      });
    const deploy = find(objects, "Deployment", "traefik");
    const traefik = podSpec(deploy).containers[0]! as {
      image: string;
      ports: { name: string; hostPort?: number }[];
    };
    expect(traefik.image).toBe("traefik:v3.8.3@sha256:abc");
    expect(traefik.ports.find((p) => p.name === "web")!.hostPort).toBe(80);
    expect(
      frontDoorObjects(facts())
        .filter((o) => o.kind === "Deployment")
        .map((o) => JSON.stringify(o)),
    ).not.toContain("hostPort");
    // Routes attach from the host's pods alone.
    expect(JSON.stringify(find(objects, "Gateway", "hq").spec)).toContain(
      '"app.kubernetes.io/part-of":"local"',
    );
    expect(hostNamespaceObject(KUBE_HOST).metadata.name).toBe("local-system");
  });

  const CRD = (name: string, withStatus = true) =>
    yaml.stringify({
      apiVersion: "apiextensions.k8s.io/v1",
      kind: "CustomResourceDefinition",
      metadata: { name },
      spec: {
        group: "x.test",
        names: { kind: "X", plural: "xs" },
        scope: "Namespaced",
        versions: [],
      },
      ...(withStatus ? { status: { conditions: [] } } : {}),
    });

  it("the definitions are the cluster's, not the host's: adopted when present, kept when the stage goes", async () => {
    const texts = [`${CRD("xs.x.test")}---\n${CRD("ys.x.test")}`];
    // The API server's own status block is not part of what a definition declares.
    expect(
      definitionObjects(texts).map((o) => [o.metadata.name, "status" in o]),
    ).toEqual([
      ["xs.x.test", false],
      ["ys.x.test", false],
    ]);
    expect(() =>
      definitionObjects([
        "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: x\n",
      ]),
    ).toThrow(
      /holds Namespace x, and the front door declares resource definitions alone/,
    );
    // The Gateway API's release file carries an admission policy of its own, which is the cluster owner's
    // to add: left out by its name, while any other policy is still refused.
    const policy = (kind: string, name: string) =>
      `---\napiVersion: admissionregistration.k8s.io/v1\nkind: ${kind}\nmetadata:\n  name: ${name}\n`;
    const guard = "safe-upgrades.gateway.networking.k8s.io";
    expect(
      definitionObjects([
        CRD("xs.x.test") +
          policy("ValidatingAdmissionPolicy", guard) +
          policy("ValidatingAdmissionPolicyBinding", guard),
      ]).map((o) => o.metadata.name),
    ).toEqual(["xs.x.test"]);
    expect(() =>
      definitionObjects([policy("ValidatingAdmissionPolicy", "other")]),
    ).toThrow(/holds ValidatingAdmissionPolicy other/);
    const { run, outputs } = await runProgram(async () => ({
      objects: declareKubeHost({ ...facts(), crds: texts }),
    }));
    const defs = run.resources.filter((r) =>
      r.type.endsWith(":CustomResourceDefinition"),
    );
    expect(defs.map((r) => r.name)).toEqual(["xs.x.test", "ys.x.test"]);
    for (const d of defs) expect(d.retainOnDelete).toBe(true);
    // Their provider adopts a definition another host (or the cluster) already holds; the host's own objects' does not.
    expect(run.byName("definitions").inputs).toMatchObject({
      upsertExistingObjects: "true",
    });
    expect(run.byName("cluster").inputs).not.toHaveProperty(
      "upsertExistingObjects",
    );
    expect(run.resources.some((r) => r.type.includes("ConfigGroup"))).toBe(
      false,
    );
    // The host's own objects are not kept: they go with the stage.
    for (const r of run.resources.filter(
      (x) => x.type === "kubernetes:apps/v1:Deployment",
    ))
      expect(r.retainOnDelete).toBe(false);
    expect((outputs.objects as string[]).slice(0, 2)).toEqual([
      "CustomResourceDefinition/xs.x.test",
      "CustomResourceDefinition/ys.x.test",
    ]);
  });

  it("the definitions it needs are pinned files, refused when the bytes differ", async () => {
    const ok = (text: string) => async () => ({
      ok: true,
      status: 200,
      text: async () => text,
    });
    const pin = {
      url: "https://example.test/x.yaml",
      sha256: "",
      why: "a test file",
    };
    pin.sha256 = createHash("sha256").update("kind: X\n").digest("hex");
    await expect(fetchPinned(pin, ok("kind: X\n"))).resolves.toBe("kind: X\n");
    await expect(fetchPinned(pin, ok("kind: Y\n"))).rejects.toThrow(
      /a test file: https:\/\/example\.test\/x\.yaml is not the pinned file/,
    );
    await expect(
      fetchPinned(pin, async () => ({
        ok: false,
        status: 404,
        text: async () => "",
      })),
    ).rejects.toThrow(/answered 404/);
    for (const p of CLUSTER_PINS) {
      expect(p.url).toMatch(/^https:\/\//);
      expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("the stages, as the verbs drive them", () => {
  const spec = HostSpecSchema.parse({
    id: KUBE_HOST,
    namePrefix: KUBE_HOST,
    machine: { provider: "existing" },
    runtime: "kubernetes",
    transport: { provider: "kube" },
    ingress: { provider: "none" },
    access: { provider: "none" },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
  } as HostSpecInput);
  const STAGE = "local-dev-alice";
  const cluster = { kubeconfig: "/k" };
  const urn = (type: string, name: string) =>
    `urn:pulumi:${STAGE}::hq-host::${type}::${name}`;
  const held: ExportedResource[] = [
    ["pulumi:pulumi:Stack", `hq-host-${STAGE}`],
    ["pulumi:providers:kubernetes", "cluster"],
    ["kubernetes:core/v1:Namespace", STAGE],
    ["kubernetes:core/v1:PersistentVolumeClaim", "hello-repo-data"],
    ["kubernetes:core/v1:Service", "net"],
    ["kubernetes:core/v1:Secret", "hello-env"],
    ["kubernetes:apps/v1:StatefulSet", "net"],
    ["kubernetes:gateway.networking.k8s.io/v1:HTTPRoute", "hello-web"],
  ].map(([type, name]) => ({ type: type!, urn: urn(type!, name!) }));

  function fake(resources: ExportedResource[]) {
    const calls: { op: string; stage: string; args?: OpenStackArgs }[] = [];
    const lines: string[] = [];
    const automation = {
      open: async (args: OpenStackArgs): Promise<StackHandle> => {
        const stage = args.entry.stage;
        calls.push({ op: "open", stage, args });
        return {
          preview: async () => {
            calls.push({ op: "preview", stage });
            return {
              steps: [
                ["create", "kubernetes:apps/v1:StatefulSet", "urn:x::net"],
              ],
              summary: {},
            };
          },
          up: async () => {
            calls.push({ op: "up", stage, args });
            return {};
          },
          refresh: async () => {
            calls.push({ op: "refresh", stage });
          },
          destroy: async () => {
            calls.push({ op: "destroy", stage });
            return { steps: [] };
          },
          outputs: async () => ({}),
          hostConfig: async () => undefined,
          export: async () => {
            calls.push({ op: "export", stage });
            return { resources };
          },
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

  it("provision applies the pod's stage, `<host>-<pod>`, with the Kubernetes provider alone and the secrets apart", async () => {
    const t = fake([]);
    const model = aliceModel();
    const r = await applyKubePod(spec, t.deps, {
      model,
      cluster,
      keepVolumes: true,
      secrets: { "file:/x": "A=1" },
    });
    expect(r.steps).toHaveLength(1);
    const open = t.calls.find((c) => c.op === "open")!;
    expect(open.stage).toBe(STAGE);
    expect(open.args!.stackName).toMatch(new RegExp(`/${STAGE}$`));
    expect(open.args!.entry).toMatchObject({
      exportName: "orchestratorKubePod",
      providerKeys: ["kubernetes"],
      secrets: { "file:/x": "A=1" },
      input: {
        host: KUBE_HOST,
        cluster,
        keepVolumes: true,
        gateway: { namespace: "local-system" },
      },
    });
    expect(JSON.stringify(open.args!.entry.input)).not.toContain("A=1");
    expect(t.calls.map((c) => c.op)).toEqual([
      "open",
      "export",
      "preview",
      "up",
    ]);
    expect(t.lines.join("\n")).toMatch(
      /stage local-dev-alice: 1 change\(s\): create statefulset net[\s\S]*applied in \d+\.\d s/,
    );
  });

  it("teardown applies the namespace and claims alone, kept, then removes the stage", async () => {
    const t = fake(held);
    const steps = await removeKubePod(spec, t.deps, "dev-alice", cluster, {
      removeVolumes: false,
    });
    expect(steps.map(describeStep)).toEqual([
      `keep namespace ${STAGE}`,
      "keep persistentvolumeclaim hello-repo-data",
      "delete service net",
      "delete secret hello-env",
      "delete statefulset net",
      "delete httproute hello-web",
    ]);
    const up = t.calls.find((c) => c.op === "up")!;
    expect(up.args!.entry.input).toMatchObject({
      keepVolumes: true,
      only: "volumes",
      model: {
        name: "dev-alice",
        volumes: ["hello-repo-data"],
        containers: [],
      },
    });
    // Kept, the stage stops after that apply and still holds the namespace and the claims: the next
    // provision updates them, and `purge` finds them.
    expect(t.calls.map((c) => c.op)).toEqual(["open", "export", "open", "up"]);
    expect(t.lines.join("\n")).toMatch(
      /namespace and claims kept in the stage in/,
    );
  });

  it("teardown, provision, purge: the stage keeps what the cluster keeps, so each step starts from it", async () => {
    // A stage's state as the engine keeps it: what `up` declared, until `destroy`.
    let state: ExportedResource[] = [];
    const log: string[] = [];
    const automation = {
      open: async (args: OpenStackArgs): Promise<StackHandle> => ({
        preview: async () => ({
          steps: [["create", "kubernetes:apps/v1:StatefulSet", "urn:x::net"]],
          summary: {},
        }),
        up: async () => {
          const input = args.entry.input as {
            only?: string;
            model: PodModel;
          };
          state = input.only === "volumes" ? held.filter(isKept) : [...held];
          log.push(input.only === "volumes" ? "up:volumes" : "up:pod");
          return {};
        },
        refresh: async () => {
          log.push("refresh");
        },
        destroy: async () => {
          state = [];
          log.push("destroy");
          return { steps: [] };
        },
        outputs: async () => ({}),
        hostConfig: async () => undefined,
        export: async () => {
          log.push(`export:${state.length}`);
          return { resources: [...state] };
        },
      }),
    };
    const deps = {
      automation,
      env: { ...STATE_ENV },
      fetch: async () => {
        throw new Error("no network in this test");
      },
      log: () => undefined,
    };
    const isKept = (r: ExportedResource) =>
      r.type.endsWith(":Namespace") ||
      r.type.endsWith(":PersistentVolumeClaim") ||
      r.type.startsWith("pulumi:");
    const provision = () =>
      applyKubePod(spec, deps, {
        model: aliceModel(),
        cluster,
        keepVolumes: true,
        secrets: {},
      });

    await provision();
    expect(state.length).toBe(held.length);
    // The default teardown: the workloads go, the namespace and the claims stay the stage's.
    await removeKubePod(spec, deps, "dev-alice", cluster, {
      removeVolumes: false,
    });
    expect(
      state.map((r) => r.type).filter((t) => !t.startsWith("pulumi:")),
    ).toEqual([
      "kubernetes:core/v1:Namespace",
      "kubernetes:core/v1:PersistentVolumeClaim",
    ]);
    expect(log).not.toContain("destroy");
    // The next provision does not start from an empty state (its objects exist on the cluster): the
    // engine reads it and refreshes before it applies.
    log.length = 0;
    await provision();
    expect(log.slice(0, 2)).toEqual([`export:${isKeptCount(held)}`, "refresh"]);
    // A purge after a teardown finds the claims and deletes them.
    await removeKubePod(spec, deps, "dev-alice", cluster, {
      removeVolumes: false,
    });
    log.length = 0;
    const steps = await removeKubePod(spec, deps, "dev-alice", cluster, {
      removeVolumes: true,
    });
    expect(steps.map(describeStep)).toEqual(
      expect.arrayContaining([
        `delete namespace ${STAGE}`,
        "delete persistentvolumeclaim hello-repo-data",
      ]),
    );
    expect(log).toContain("destroy");
    expect(state).toEqual([]);

    function isKeptCount(all: ExportedResource[]): number {
      return all.filter(isKept).length;
    }
  });

  it("purge lets the claims go; a dry run changes nothing", async () => {
    const t = fake(held);
    const steps = await removeKubePod(spec, t.deps, "dev-alice", cluster, {
      removeVolumes: true,
    });
    expect(steps.map(describeStep)).toContain(
      "delete persistentvolumeclaim hello-repo-data",
    );
    expect(t.calls.map((c) => c.op).slice(-2)).toEqual(["up", "destroy"]);
    const dry = fake(held);
    await removeKubePod(spec, dry.deps, "dev-alice", cluster, {
      removeVolumes: true,
      dryRun: true,
    });
    expect(dry.calls.map((c) => c.op)).toEqual(["open", "export"]);
  });

  describe("the kubeconfig", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-kube-"));
    const write = (
      name: string,
      users: unknown[] = [{ name: "u", user: { token: "t" } }],
    ) => {
      const file = path.join(dir, name);
      fs.writeFileSync(
        file,
        yaml.stringify({
          apiVersion: "v1",
          kind: "Config",
          "current-context": "kind-hq",
          contexts: [
            { name: "kind-hq", context: { cluster: "c", user: "u" } },
            { name: "other", context: { cluster: "c", user: "v" } },
          ],
          users,
        }),
      );
      return file;
    };

    it("is the one file of the standard KUBECONFIG, else ~/.kube/config, and refused without one", () => {
      const file = write("config");
      expect(kubeconfigOf({ KUBECONFIG: file })).toBe(file);
      fs.mkdirSync(path.join(dir, "home", ".kube"), { recursive: true });
      fs.copyFileSync(file, path.join(dir, "home", ".kube", "config"));
      expect(kubeconfigOf({ HOME: path.join(dir, "home") })).toBe(
        path.join(dir, "home", ".kube", "config"),
      );
      expect(() =>
        kubeconfigOf({ KUBECONFIG: path.join(dir, "nope") }),
      ).toThrow(
        /no kubeconfig to reach the cluster with: .*nope \(KUBECONFIG\) does not exist/,
      );
      expect(() => kubeconfigOf({ HOME: path.join(dir, "empty") })).toThrow(
        /set KUBECONFIG, or write ~\/\.kube\/config/,
      );
    });

    it("refuses a list of files, which kubectl merges and the engine does not", () => {
      const a = write("a");
      const b = write("b");
      expect(() =>
        kubeconfigOf({ KUBECONFIG: `${a}${path.delimiter}${b}` }),
      ).toThrow(
        /KUBECONFIG lists 2 files and the engine reads one: merge them/,
      );
      // One name with a trailing separator is still one file.
      expect(kubeconfigOf({ KUBECONFIG: `${a}${path.delimiter}` })).toBe(a);
    });

    it("refuses a context that signs in by running a program or a plugin, unless the host allows it", () => {
      const exec = write("exec", [
        {
          name: "u",
          user: { exec: { command: "aws", args: ["eks", "get-token"] } },
        },
      ]);
      expect(() => kubeconfigOf({ KUBECONFIG: exec })).toThrow(
        /the context kind-hq of .* runs the program `aws` to sign in \(`exec`\), which the engine would run inside its stage: allow it with `transport\.kube\.allowExecPlugins: true`/,
      );
      expect(kubeconfigOf({ KUBECONFIG: exec }, { allowExec: true })).toBe(
        exec,
      );
      const plugin = write("plugin", [
        { name: "u", user: { "auth-provider": { name: "gcp" } } },
      ]);
      expect(() => kubeconfigOf({ KUBECONFIG: plugin })).toThrow(
        /signs in with the `gcp` auth plugin \(`auth-provider`\)/,
      );
      // The check is of the context the host names, not of every user in the file.
      const mixed = write("mixed", [
        { name: "u", user: { token: "t" } },
        { name: "v", user: { exec: { command: "x" } } },
      ]);
      expect(kubeconfigOf({ KUBECONFIG: mixed })).toBe(mixed);
      expect(() =>
        kubeconfigOf({ KUBECONFIG: mixed }, { context: "other" }),
      ).toThrow(/the context other of .* runs the program `x`/);
    });

    it("names its context: the host's, else the file's current one, refused when there is none", () => {
      const file = write("ctx");
      expect(() =>
        kubeconfigOf({ KUBECONFIG: file }, { context: "missing" }),
      ).toThrow(/has no context missing/);
      const bare = path.join(dir, "bare");
      fs.writeFileSync(bare, "apiVersion: v1\nkind: Config\n");
      expect(() => kubeconfigOf({ KUBECONFIG: bare })).toThrow(
        /has no current context, and the host names none \(`transport\.kube\.context`\)/,
      );
    });

    it("is what a host's cluster is: the file and the context its transport names", () => {
      const file = write("host");
      const named = HostSpecSchema.parse({
        ...spec,
        transport: {
          provider: "kube",
          kube: { context: "other", allowExecPlugins: true },
        },
      } as HostSpecInput);
      expect(kubeClusterOf(named, { KUBECONFIG: file })).toEqual({
        kubeconfig: file,
        context: "other",
      });
      expect(kubeClusterOf(spec, { KUBECONFIG: file })).toEqual({
        kubeconfig: file,
      });
      expect(() =>
        HostSpecSchema.parse({
          ...spec,
          transport: { provider: "ssh", kube: {} },
        } as HostSpecInput),
      ).toThrow(/`transport\.kube` belongs to `transport\.provider: kube`/);
    });
  });

  it("host up applies the front door's stage, `<host>-front-door`; host down removes it, a dry run naming each object", async () => {
    const facts: KubeHostFacts = {
      id: KUBE_HOST,
      cluster,
      frontDoor: "",
      traefikImage: "traefik",
      crds: [],
    };
    const t = fake([]);
    await applyFrontDoor(spec, t.deps, facts);
    const open = t.calls.find((c) => c.op === "open")!;
    expect(open.stage).toBe("local-front-door");
    expect(open.args!.entry).toMatchObject({
      exportName: "orchestratorKubeFrontDoor",
      providerKeys: ["kubernetes"],
      input: facts,
    });
    const doorUrn = (type: string, name: string) =>
      `urn:pulumi:local-front-door::hq-host::${type}::${name}`;
    const door: ExportedResource[] = [
      [
        "kubernetes:apiextensions.k8s.io/v1:CustomResourceDefinition",
        "httproutes.gateway.networking.k8s.io",
      ],
      ["kubernetes:core/v1:Namespace", "local-system"],
      ["kubernetes:apps/v1:Deployment", "traefik"],
      ["kubernetes:gateway.networking.k8s.io/v1:Gateway", "hq"],
    ].map(([type, name]) => ({ type: type!, urn: doorUrn(type!, name!) }));
    const dry = fake(door);
    const steps = await removeFrontDoor(spec, dry.deps, cluster, {
      dryRun: true,
    });
    // The resource definitions are the cluster's: `host down` leaves them, and every route of every namespace with them.
    expect(steps.map(describeStep)).toEqual([
      "keep customresourcedefinition httproutes.gateway.networking.k8s.io",
      "delete namespace local-system",
      "delete deployment traefik",
      "delete gateway hq",
    ]);
    expect(dry.calls.map((c) => c.op)).toEqual(["open", "export"]);
    const down = fake(door);
    await removeFrontDoor(spec, down.deps, cluster);
    expect(down.calls.map((c) => c.op)).toEqual(["open", "export", "destroy"]);
  });

  it("the front door's facts are the shipped file and the pinned definitions", async () => {
    const texts = new Map(CLUSTER_PINS.map((p) => [p.url, `# ${p.url}\n`]));
    const bad = kubeHostFacts(spec, cluster, async (url) => ({
      ok: true,
      status: 200,
      text: async () => texts.get(url)!,
    }));
    await expect(bad).rejects.toThrow(/is not the pinned file/);
  });
});

describe("a pod's state, read from the API", () => {
  it("names the two list reads and says what they hold", () => {
    expect(statusPaths(KUBE_HOST, "dev-alice")).toEqual({
      statefulSets: "/apis/apps/v1/namespaces/local-dev-alice/statefulsets",
      pods: "/api/v1/namespaces/local-dev-alice/pods",
    });
    const s = podStatus(
      KUBE_HOST,
      "dev-alice",
      {
        items: [
          {
            metadata: { name: "net" },
            spec: { replicas: 1 },
            status: { readyReplicas: 1 },
          },
          { metadata: { name: "lab" }, spec: { replicas: 1 }, status: {} },
        ],
      },
      {
        items: [
          {
            metadata: { labels: { "app.kubernetes.io/name": "lab" } },
            status: {
              containerStatuses: [
                {
                  name: "lab",
                  ready: false,
                  restartCount: 2,
                  state: { waiting: { reason: "ImagePullBackOff" } },
                },
              ],
            },
          },
        ],
      },
    );
    expect(s.ready).toBe(false);
    expect(describeStatus(s)).toEqual([
      "lab waiting (lab: ImagePullBackOff)",
      "net ready",
    ]);
  });
});

/** A machine host (`init host --profile docker`), its runtime then set to a cluster's. */
function cluster(): HostSpec {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-kube-spec-"));
  const r = initHost({ dir, profile: "docker", id: KUBE_HOST });
  expect(r.ok).toBe(true);
  return r.spec!;
}

describe("the runtime seam", () => {
  it("a cluster's pods need the Kubernetes provider and the pinned definitions, and say so to the egress list", () => {
    const rt = runtimeOf({ runtime: "kubernetes" } as never);
    expect(rt.providerPackages({ runtime: "kubernetes" } as never)).toEqual(
      KUBERNETES_PROVIDER_PACKAGES,
    );
    expect(rt.downloads.map((d) => d.url)).toEqual(
      CLUSTER_PINS.map((p) => p.url),
    );
    expect(rt.built).toBe(false);
    expect(runtimeOf({ runtime: "compose" } as never).downloads).toEqual([]);
  });

  it("the provider's plugin is the stage's; `egress hosts` for a cluster waits, as every verb does, for the runtime to be built", () => {
    const kube = { ...cluster(), runtime: "kubernetes" } as HostSpec;
    const packages = runtimeOf(kube).providerPackages(kube);
    expect(packages).toContain("@pulumi/kubernetes");
    expect(packages).not.toContain("@pulumi/docker");
    expect(() =>
      egressHosts({
        spec: kube,
        sources: readImageSources(REPO_ROOT),
        dockerfiles: readDockerfiles(kube, REPO_ROOT),
        plugins: readProviderPlugins(kube),
      }),
    ).toThrow(/pods on a cluster \(`runtime: kubernetes`\) are not built/);
    // A machine's list names none of the cluster's downloads.
    const machine = cluster();
    const hosts = egressHosts({
      spec: machine,
      sources: readImageSources(REPO_ROOT),
      dockerfiles: readDockerfiles(machine, REPO_ROOT),
      plugins: readProviderPlugins(machine),
    });
    expect(JSON.stringify(hosts)).not.toContain("the runtime:");
  });
});
