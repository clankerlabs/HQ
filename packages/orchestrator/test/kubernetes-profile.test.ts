import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { renderTemplate } from "../src/init.js";
import { initHost, HOST_PROFILES } from "../src/init-host.js";
import { profileById, profilesOf } from "../src/profiles.js";
import { machineProvider } from "../src/providers/machine/index.js";
import { buildContext } from "../src/providers/context.js";
import {
  declareKubeHost,
  definitionObjects,
  frontDoorObjects,
  hostNamespaceObject,
  HTTPS_CONTAINER_PORT,
  type KubeHostFacts,
} from "../src/runtime/kubernetes/host.js";
import {
  exposureOf,
  planFrontDoor,
  type KubeStageDeps,
} from "../src/runtime/kubernetes/stage.js";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
import type { OpenStackArgs, StackHandle } from "../src/host/engine.js";
import { installMocks, runProgram } from "./helpers/host-pulumi-mock.js";
import { objectsYaml } from "./helpers/kube-pods.js";
import { REPO_ROOT } from "./helpers/specs.js";
import { hermeticStateEnv } from "./helpers/state-env.js";

/** The folders every stage of this file keeps its state in: its own, gone when the file ends. */
const STATE_ENV = hermeticStateEnv();

/**
 * THE `kubernetes` PROFILE: a cluster you already have, reached with your kubeconfig. The host spec the profile
 * writes (`templates/hosts/kubernetes.yml.tpl`) is the profile's shape and passes the schema in every variant
 * `init host` writes; the machine seam answers for it without creating anything; the front door of such a host
 * is declared with the load balancer and the TLS the spec names, and the host's stage names every object it
 * will make, by its own name (golden). The kubernetes runtime is not built in this release, so `init host` refuses
 * the profile with the reason; the tests that write a file build the runtime for their own duration, as the
 * doctor's tests do. `UPDATE_GOLDEN=1` rewrites the golden files.
 */

/** Whether the kubernetes runtime counts as built, for the tests that write the profile's file. */
let mockKubernetesBuilt = false;
jest.mock("../src/runtime/index.js", () => {
  const real = jest.requireActual<typeof import("../src/runtime/index.js")>(
    "../src/runtime/index.js",
  );
  let built: ReturnType<typeof real.runtimeOf> | undefined;
  const runtimeOf = (spec: Parameters<typeof real.runtimeOf>[0]) => {
    if (spec.runtime !== "kubernetes" || !mockKubernetesBuilt)
      return real.runtimeOf(spec);
    built ??= {
      ...real.runtimeOf(spec),
      built: true,
      notBuilt: undefined,
    };
    return built;
  };
  return {
    ...real,
    runtimeOf,
    assertRuntimeBuilt: (
      spec: Parameters<typeof real.assertRuntimeBuilt>[0],
    ) => {
      const r = runtimeOf(spec);
      if (!r.built) throw new Error(`host ${spec.id}: ${r.notBuilt}`);
    },
  };
});

const GOLDEN_DIR = path.join(__dirname, "fixtures", "golden");
function golden(name: string, text: string): void {
  const file = path.join(GOLDEN_DIR, name);
  if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
  expect(text).toBe(fs.readFileSync(file, "utf8"));
}

const TEMPLATE = fs.readFileSync(
  path.join(
    REPO_ROOT,
    "packages/orchestrator/templates/hosts/kubernetes.yml.tpl",
  ),
  "utf8",
);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "kubernetes-profile-"));

const CONTEXT = "arn:aws:eks:eu-west-1:123456789012:cluster/dev";

/** What `init host --profile kubernetes` is given, minimum. */
const MINIMUM = {
  profile: "kubernetes",
  id: "eks",
  context: CONTEXT,
  zone: "dev.example.com",
} as const;

function written(extra: Record<string, unknown> = {}): {
  spec: HostSpec;
  text: string;
  next: string[];
} {
  const dir = tmp();
  const r = initHost({ dir, ...MINIMUM, ...extra });
  expect(r.errors).toEqual([]);
  return {
    spec: r.spec!,
    text: fs.readFileSync(path.join(dir, r.written[0]!), "utf8"),
    next: r.next,
  };
}

describe("the profile", () => {
  it("is one word of the table: an existing cluster, run with Kubernetes, reached over its API", () => {
    const p = profileById("kubernetes");
    expect(p).toMatchObject({
      machine: ["existing"],
      runtime: "kubernetes",
      transport: "kube",
    });
    expect(HOST_PROFILES).toContain("kubernetes");
    expect(p.checks).toEqual(["kube", "tailscale", "secrets"]);
  });

  it("is refused with the reason while pods on a cluster are not built, and nothing is written", () => {
    const dir = tmp();
    const r = initHost({ dir, ...MINIMUM });
    expect(r.ok).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain(
      "--profile kubernetes: pods on a cluster (`runtime: kubernetes`) are not built in this release",
    );
    expect(fs.existsSync(path.join(dir, "hosts"))).toBe(false);
  });
});

describe("the host spec the profile writes", () => {
  beforeAll(() => {
    mockKubernetesBuilt = true;
  });
  afterAll(() => {
    mockKubernetesBuilt = false;
  });

  it("an example validates: a cluster you have, no machine, the context quoted, names under your zone, nothing exposed by default", () => {
    const { spec, text } = written();
    expect(profilesOf(spec).map((p) => p.id)).toEqual(["kubernetes"]);
    expect(spec).toMatchObject({
      id: "eks",
      machine: { provider: "existing" },
      runtime: "kubernetes",
      transport: {
        provider: "kube",
        kube: { context: CONTEXT, allowExecPlugins: false },
      },
      ingress: { provider: "none" },
      dns: { provider: "manual", zones: ["dev.example.com"] },
      access: { provider: "none" },
      secrets: { provider: "orchestrator" },
    });
    expect(spec.state.orchestrator?.backend).toBe("file");
    expect(spec.ingress.cluster).toBeUndefined();
    expect(spec.gateway).toBeUndefined();
    // The context is a quoted scalar: an ARN or a URL is a legal name.
    expect(text).toContain(`context: ${JSON.stringify(CONTEXT)}`);
    // The file names no vendor and no credential.
    expect(text).not.toMatch(/secret:|hcloud|cloudflare/);
  });

  it("--load-balancer, --tls-secret and --cert-issuer write the front door's exposure, and only that", () => {
    const lb = written({ loadBalancer: true });
    expect(lb.spec.ingress.cluster).toEqual({ loadBalancer: true });
    const own = written({ loadBalancer: true, tlsSecret: "wild-tls" });
    expect(own.spec.ingress.cluster).toEqual({
      loadBalancer: true,
      tls: { secretName: "wild-tls" },
    });
    expect(own.text).toContain("No issuer named: the Secret is yours");
    const cm = written({ certIssuer: "letsencrypt-dns" });
    expect(cm.spec.ingress.cluster).toEqual({
      loadBalancer: false,
      tls: {
        secretName: "hq-tls",
        certManager: { issuer: "letsencrypt-dns", kind: "cluster-issuer" },
      },
    });
    expect(cm.text).not.toContain("No issuer named");
    for (const v of [lb, own, cm]) expect(v.spec.ingress.provider).toBe("none");
  });

  it("the shipped example IS its output (examples/.hq/hosts/kubernetes.yml), and it validates with the example fleet", () => {
    const { text, spec } = written({
      id: "acme-eks",
      context: "acme-dev",
      zone: "example.dev",
      loadBalancer: true,
      certIssuer: "letsencrypt-dns",
      gateway: true,
      gatewayTag: "v1.24.0",
      imageNamespace: "ghcr.io/acme",
      imageSigner: "acme/hq@main",
    });
    expect(profilesOf(spec).map((p) => p.id)).toEqual(["kubernetes"]);
    const file = path.join(
      REPO_ROOT,
      "examples",
      ".hq",
      "hosts",
      "kubernetes.yml",
    );
    if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
  });

  it("--allow-exec-plugins, --state s3|r2, --gateway and the private images are written as the other server profiles write them", () => {
    expect(
      written({ allowExecPlugins: true }).spec.transport.kube?.allowExecPlugins,
    ).toBe(true);
    const s3 = written({ state: "s3", region: "eu-west-1" });
    expect(s3.spec.state.orchestrator).toMatchObject({
      backend: "s3",
      region: "eu-west-1",
    });
    const r2 = written({ state: "r2", account: "a1".repeat(16) });
    expect(r2.spec.state.orchestrator?.backend).toBe("r2");
    const gw = written({
      gateway: true,
      gatewayTag: "v1.2.3",
      imageNamespace: "ghcr.io/acme",
      imageSigner: "acme/hq@main",
      privateImages: true,
    });
    expect(gw.spec.gateway).toMatchObject({
      host: "api.dev.example.com",
      imageTag: "v1.2.3",
    });
    expect(gw.spec.image).toMatchObject({
      namespace: "ghcr.io/acme",
      pull: { tokenFrom: "secret:ghcrPullToken" },
    });
  });

  it("lists what is left for a person: the check of the kubeconfig, the plan that names every object, the certificate, the record", () => {
    const own = written({ loadBalancer: true, tlsSecret: "hq-tls" }).next;
    expect(own.join("\n")).toContain(
      `kubeconfig reaches it with the context \`${CONTEXT}\``,
    );
    expect(own.join("\n")).toContain("`orchestrator plan host eks`");
    expect(own.join("\n")).toContain(
      "kubectl -n eks-system create secret tls hq-tls",
    );
    expect(own.join("\n")).toContain(
      "the load balancer's, once the cloud gives it one",
    );
    const cm = written({ certIssuer: "le" }).next.join("\n");
    expect(cm).toContain("cert-manager and the ClusterIssuer `le`");
    expect(cm).not.toContain("create secret tls");
    expect(written().next.join("\n")).toContain("what you put in front of it");
  });

  it("refuses what belongs to another profile, a missing context or zone, and a name a cluster does not take", () => {
    const errors = (o: Record<string, unknown>) =>
      initHost({ dir: tmp(), ...MINIMUM, ...o }).errors;
    expect(errors({ context: undefined })).toContain(
      "--context is required for --profile kubernetes",
    );
    expect(errors({ zone: undefined })[0]).toContain("--zone is required");
    expect(errors({ address: "203.0.113.7", email: "a@example.com" })).toEqual([
      "--email belongs to the profiles with a server: --profile kubernetes creates none, and reaches the cluster's API with your kubeconfig",
      "--address belongs to the profiles with a server: --profile kubernetes creates none, and reaches the cluster's API with your kubeconfig",
    ]);
    expect(errors({ port: "8080" })).toContain(
      "--port belongs to --profile docker or kind",
    );
    expect(errors({ tlsSecret: "Not A Name" })[0]).toContain(
      "--tls-secret `Not A Name` is not a name a cluster takes",
    );
    expect(errors({ context: "two\nlines" })[0]).toContain(
      "is not a kubeconfig context name",
    );
    // The cluster's flags belong to this profile alone.
    const other = initHost({
      dir: tmp(),
      profile: "docker",
      context: "x",
      loadBalancer: true,
      certIssuer: "le",
    });
    expect(other.errors).toEqual([
      "--context belongs to --profile kubernetes",
      "--load-balancer belongs to --profile kubernetes",
      "--cert-issuer belongs to --profile kubernetes",
    ]);
  });
});

describe("what the schema holds of a cluster's front door", () => {
  const base = (): Record<string, unknown> =>
    yaml.parse(
      renderTemplate(TEMPLATE, {
        id: "eks",
        zone: "dev.example.com",
        context: JSON.stringify(CONTEXT),
        app: "eks-host",
        stateFile: "1",
        imageNamespace: "ghcr.io/acme",
        imageSigner: "acme/hq@main",
      }),
    ) as Record<string, unknown>;
  const issues = (over: Record<string, unknown>) =>
    (HostSpecSchema.safeParse({ ...base(), ...over }).error?.issues ?? []).map(
      (i) => `${i.path.join(".")}: ${i.message}`,
    );

  it("takes the profile's own file", () => {
    expect(issues({})).toEqual([]);
  });

  it("a cluster is reached through its own Gateway: the ingress that fronts a machine's Traefik is refused, with the way out", () => {
    expect(
      issues({
        ingress: { provider: "direct", tls: { email: "a@example.com" } },
      }),
    ).toContainEqual(
      expect.stringMatching(
        /^ingress\.provider: `runtime: kubernetes` reaches its front door through the cluster, which `ingress\.provider: direct` does not front: use `none`/,
      ),
    );
  });

  it("only `dns.provider: manual` has a record to write on a cluster you have: the address is the load balancer's, not the spec's", () => {
    expect(
      issues({ dns: { provider: "manual", zones: ["dev.example.com"] } }),
    ).toEqual([]);
    for (const provider of ["cloudflare", "route53"])
      expect(
        issues({ dns: { provider, zones: ["dev.example.com"] } }),
      ).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^dns\\.provider: a cluster you already have has no address for \`dns\\.provider: ${provider}\` to write`,
          ),
        ),
      );
  });

  it("`ingress.cluster` belongs to a cluster", () => {
    const compose = {
      machine: { provider: "existing", firewall: { ssh: true } },
      runtime: "compose",
      transport: { provider: "ssh", ssh: { address: "203.0.113.7" } },
      ingress: { provider: "none", cluster: { loadBalancer: true } },
    };
    expect(issues(compose)).toContainEqual(
      expect.stringMatching(
        /^ingress\.cluster: `ingress\.cluster` is how a cluster's front door is reached/,
      ),
    );
  });

  it("an issuer asks for a certificate for the zones, so a host with none is refused; a name a cluster does not take is refused", () => {
    expect(
      issues({
        dns: { provider: "manual", zones: [] },
        ingress: {
          provider: "none",
          cluster: { tls: { certManager: { issuer: "le" } } },
        },
      }),
    ).toContainEqual(
      expect.stringMatching(
        /^ingress\.cluster\.tls\.certManager: `certManager` asks/,
      ),
    );
    expect(
      issues({
        ingress: {
          provider: "none",
          cluster: { tls: { secretName: "Hq TLS" } },
        },
      }).join("\n"),
    ).toContain("a Secret's name");
    expect(
      issues({
        ingress: {
          provider: "none",
          cluster: { tls: { certManager: { issuer: "le", kind: "Issuer" } } },
        },
      }).join("\n"),
    ).toContain("ingress.cluster.tls.certManager.kind");
  });
});

describe("the machine seam answers for a cluster you have", () => {
  beforeAll(() => {
    mockKubernetesBuilt = true;
  });
  afterAll(() => {
    mockKubernetesBuilt = false;
  });

  it("creates nothing, owns no machine, has no address of its own and nobody to log in as", () => {
    const { spec } = written({ loadBalancer: true });
    const m = machineProvider(spec);
    expect(m).toMatchObject({
      id: "existing",
      createsServer: false,
      ownsMachine: false,
      ownsFirewall: false,
      onThisMachine: false,
    });
    expect(m.firstBootScript(spec)).toBeUndefined();
    expect(m.staticAddress(spec)).toBeUndefined();
    expect(m.sshUser(spec)).toBe("");
    expect(m.providerKeys(spec)).toEqual([]);
    expect(m.preflightSecrets(spec)).toEqual([]);
    expect(m.cluster(spec)).toBeUndefined();
    expect(m.billing(spec).kind).toBe("none");
  });

  it("declares no resource: its objects are the kubernetes runtime's stages, and the program says so", () => {
    const { spec } = written();
    expect(() =>
      machineProvider(spec).declare(
        buildContext({ spec, secrets: {}, cloudInit: "", zoneIds: {} }),
      ),
    ).toThrow(/has no machine for the host program to declare/);
  });
});

const FRONT_DOOR = fs.readFileSync(
  path.join(__dirname, "..", "host", "k8s", "front-door.yaml"),
  "utf8",
);
const cluster = { kubeconfig: "/home/alice/.kube/config", context: CONTEXT };

/** The host spec of the cluster profile with its front door exposed, as `init host` writes it. */
function exposedSpec(extra: Record<string, unknown>): HostSpec {
  mockKubernetesBuilt = true;
  try {
    return written(extra).spec;
  } finally {
    mockKubernetesBuilt = false;
  }
}

const facts = (spec: HostSpec): KubeHostFacts => ({
  id: spec.id,
  cluster,
  frontDoor: FRONT_DOOR,
  traefikImage: "traefik:v3.3.7@sha256:abc",
  crds: [],
  ...(exposureOf(spec) ? { exposure: exposureOf(spec)! } : {}),
});

const names = (objects: { kind: string; metadata: { name: string } }[]) =>
  objects.map((o) => `${o.kind}/${o.metadata.name}`);

/**
 * The names of every resource definition in the two pinned files (Gateway API v1.2.1, Traefik v3.3.7). The
 * network lane (`runtime-kubernetes.net.test.ts`) downloads each pinned file and proves this list is exactly
 * what the bytes declare; the tests here need no network, so they declare one definition for each name.
 */
const PINNED_CRD_NAMES: string[] = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures", "pinned-crd-names.json"),
    "utf8",
  ),
);
const pinnedCrdTexts = (): string[] => [
  PINNED_CRD_NAMES.map((name) =>
    yaml.stringify({
      apiVersion: "apiextensions.k8s.io/v1",
      kind: "CustomResourceDefinition",
      metadata: { name },
      spec: {
        group: name.slice(name.indexOf(".") + 1),
        names: { kind: name, plural: name.slice(0, name.indexOf(".")) },
        scope: "Namespaced",
        versions: [],
      },
    }),
  ).join("---\n"),
];

describe("exposure from the spec", () => {
  it("nothing is exposed unless the spec says so", () => {
    expect(exposureOf(exposedSpec({}))).toBeUndefined();
  });

  it("a load balancer, a Secret of its own, or cert-manager's Certificate for `*.<zone>` of each zone", () => {
    expect(exposureOf(exposedSpec({ loadBalancer: true }))).toEqual({
      loadBalancer: true,
    });
    expect(exposureOf(exposedSpec({ tlsSecret: "wild-tls" }))).toEqual({
      loadBalancer: false,
      tls: { secretName: "wild-tls" },
    });
    expect(exposureOf(exposedSpec({ certIssuer: "le" }))).toEqual({
      loadBalancer: false,
      tls: {
        secretName: "hq-tls",
        certificate: {
          issuer: { name: "le", kind: "ClusterIssuer" },
          dnsNames: ["*.dev.example.com"],
        },
      },
    });
  });
});

describe("the front door of a host with no exposure is the one every cluster host had", () => {
  it("a Service inside the cluster, one entry point, one listener, no Certificate", () => {
    const spec = exposedSpec({});
    const objects = frontDoorObjects(facts(spec));
    const svc = objects.find((o) => o.kind === "Service")!;
    expect((svc.spec as { type: string }).type).toBe("ClusterIP");
    expect(names(objects)).not.toContain("Certificate/hq-tls");
    const gateway = objects.find((o) => o.kind === "Gateway")!;
    expect((gateway.spec as { listeners: unknown[] }).listeners).toHaveLength(
      1,
    );
  });
});

describe("the front door of an exposed host", () => {
  const spec = exposedSpec({
    loadBalancer: true,
    certIssuer: "letsencrypt-dns",
  });
  const objects = frontDoorObjects(facts(spec));
  const find = (kind: string, name: string) => {
    const hit = objects.find(
      (o) => o.kind === kind && o.metadata.name === name,
    );
    if (!hit) throw new Error(`no ${kind}/${name}`);
    return hit;
  };

  it("the golden rendering", () => {
    golden("front-door.cluster.kubernetes.yaml", objectsYaml(objects));
  });

  it("the Service is a load balancer on 80 and 443; Traefik listens on a second entry point the Service's 443 reaches", () => {
    const svc = find("Service", "traefik").spec as {
      type: string;
      ports: { name: string; port: number; targetPort: string }[];
    };
    expect(svc.type).toBe("LoadBalancer");
    expect(svc.ports.map((p) => [p.name, p.port, p.targetPort])).toEqual([
      ["web", 80, "web"],
      ["websecure", 443, "websecure"],
    ]);
    const c = (
      find("Deployment", "traefik").spec as {
        template: {
          spec: {
            containers: {
              args: string[];
              ports: { name: string; containerPort: number }[];
            }[];
          };
        };
      }
    ).template.spec.containers[0]!;
    expect(c.args).toContain(
      `--entryPoints.websecure.address=:${HTTPS_CONTAINER_PORT}`,
    );
    expect(c.ports).toContainEqual({
      name: "websecure",
      containerPort: HTTPS_CONTAINER_PORT,
      protocol: "TCP",
    });
  });

  it("plain HTTP is redirected to the HTTPS port: a public address never serves a route in cleartext", () => {
    const args = (list: typeof objects) =>
      (
        list.find((o) => o.kind === "Deployment")!.spec as {
          template: { spec: { containers: { args: string[] }[] } };
        }
      ).template.spec.containers[0]!.args;
    expect(args(objects)).toEqual(
      expect.arrayContaining([
        "--entryPoints.web.http.redirections.entryPoint.to=:443",
        "--entryPoints.web.http.redirections.entryPoint.scheme=https",
      ]),
    );
    // No TLS, no HTTPS to send anyone to.
    const lb = frontDoorObjects(facts(exposedSpec({ loadBalancer: true })));
    const plain = frontDoorObjects(facts(exposedSpec({})));
    for (const list of [lb, plain])
      expect(args(list).filter((a) => a.includes("redirections"))).toEqual([]);
  });

  it("the Gateway's HTTPS listener terminates with the one Secret, and takes routes from the host's own pods alone", () => {
    const { listeners } = find("Gateway", "hq").spec as {
      listeners: {
        name: string;
        port: number;
        protocol: string;
        tls?: unknown;
        allowedRoutes: unknown;
      }[];
    };
    const https = listeners.find((l) => l.name === "websecure")!;
    expect(https).toMatchObject({
      protocol: "HTTPS",
      port: HTTPS_CONTAINER_PORT,
      tls: {
        mode: "Terminate",
        certificateRefs: [{ group: "", kind: "Secret", name: "hq-tls" }],
      },
    });
    expect(https.allowedRoutes).toEqual(listeners[0]!.allowedRoutes);
    expect(JSON.stringify(https.allowedRoutes)).toContain(
      '"app.kubernetes.io/part-of":"local"'.replace("local", "eks"),
    );
  });

  it("cert-manager's Certificate keeps that Secret for `*.<zone>`, by the issuer the spec names, in the host's namespace", () => {
    expect(find("Certificate", "hq-tls")).toMatchObject({
      apiVersion: "cert-manager.io/v1",
      metadata: {
        namespace: "eks-system",
        labels: { "app.kubernetes.io/part-of": "eks" },
      },
      spec: {
        secretName: "hq-tls",
        dnsNames: ["*.dev.example.com"],
        issuerRef: {
          group: "cert-manager.io",
          kind: "ClusterIssuer",
          name: "letsencrypt-dns",
        },
      },
    });
  });

  it("a Secret of your own: the listener names it and the engine declares no Certificate", () => {
    const own = frontDoorObjects(
      facts(exposedSpec({ loadBalancer: true, tlsSecret: "wild-tls" })),
    );
    expect(names(own)).not.toContain("Certificate/wild-tls");
    expect(names(own).filter((n) => n.startsWith("Secret/"))).toEqual([]);
    expect(JSON.stringify(own.find((o) => o.kind === "Gateway"))).toContain(
      '"name":"wild-tls"',
    );
  });

  it("plain HTTP when only the load balancer is asked for: no second entry point, no HTTPS listener", () => {
    const lb = frontDoorObjects(facts(exposedSpec({ loadBalancer: true })));
    const svc = lb.find((o) => o.kind === "Service")!.spec as {
      type: string;
      ports: unknown[];
    };
    expect(svc.type).toBe("LoadBalancer");
    expect(svc.ports).toHaveLength(1);
    expect(
      (lb.find((o) => o.kind === "Gateway")!.spec as { listeners: unknown[] })
        .listeners,
    ).toHaveLength(1);
  });
});

describe("the plan names every object the host will make", () => {
  beforeAll(() => installMocks("hq-host", "eks-front-door"));
  const spec = exposedSpec({
    loadBalancer: true,
    certIssuer: "letsencrypt-dns",
  });

  it("the host's stack, by object: the golden preview names every front-door object and every resource definition", async () => {
    const withDefinitions = { ...facts(spec), crds: pinnedCrdTexts() };
    const { run, outputs } = await runProgram(async () => ({
      objects: declareKubeHost(withDefinitions, {}),
    }));
    // The stack's own providers are not objects of the cluster; everything else is one.
    const created = run.resources.filter((r) => !r.type.startsWith("pulumi:"));
    const lines = created.map((r) => `create ${r.type} ${r.name}`).sort();
    golden("front-door.cluster.preview.txt", `${lines.join("\n")}\n`);
    // Every document of the front door and every definition of the pinned files is a `create` line.
    const expected = [
      ...definitionObjects(withDefinitions.crds),
      ...frontDoorObjects(withDefinitions),
      hostNamespaceObject(spec.id),
    ].map((o) => `${o.kind}/${o.metadata.name}`);
    expect(
      expected.filter((n) => n.startsWith("CustomResourceDefinition/")),
    ).toHaveLength(PINNED_CRD_NAMES.length);
    const made = created.map((r) => `${r.type.split(":").pop()}/${r.name}`);
    expect(made.length).toBe(expected.length);
    for (const n of expected)
      expect(made).toContain(
        `${n.slice(0, n.indexOf("/"))}/${n.slice(n.indexOf("/") + 1)}`,
      );
    for (const n of outputs.objects as string[])
      expect(created.map((r) => r.name)).toContain(n.slice(n.indexOf("/") + 1));
    expect(outputs.objects).toEqual(
      expect.arrayContaining([
        "Namespace/eks-system",
        "Deployment/traefik",
        "Service/traefik",
        "Gateway/hq",
        "Certificate/hq-tls",
        "CustomResourceDefinition/gateways.gateway.networking.k8s.io",
        "CustomResourceDefinition/middlewares.traefik.io",
      ]),
    );
    expect(run.byName("hq-tls").type).toBe(
      "kubernetes:cert-manager.io/v1:Certificate",
    );
  });

  it("the Certificate is declared through the cluster's provider, as Traefik is: it is not adopted and not kept when the stack goes", async () => {
    const { run } = await runProgram(async () => ({
      objects: declareKubeHost(facts(spec), {}),
    }));
    expect(run.byName("hq-tls").provider).toContain("::cluster::");
    expect(run.byName("hq-tls").retainOnDelete).toBe(false);
  });

  it("`planFrontDoor` opens the host's stage with the exposure in its facts and returns the steps the provider previews, changing nothing", async () => {
    const opened: OpenStackArgs[] = [];
    let up = 0;
    const steps: [string, string, string][] = [
      ["create", "kubernetes:apps/v1:Deployment", "urn::traefik"],
    ];
    const deps: KubeStageDeps = {
      automation: {
        open: async (args: OpenStackArgs): Promise<StackHandle> => {
          opened.push(args);
          return {
            preview: async () => ({ steps, summary: {} }),
            up: async () => {
              up++;
              return {};
            },
            refresh: async () => undefined,
            destroy: async () => ({ steps: [] }),
            outputs: async () => ({}),
            hostConfig: async () => undefined,
            export: async () => ({ resources: [] }),
          };
        },
      },
      env: { ...STATE_ENV },
      fetch: async () => {
        throw new Error("no network in this test");
      },
      log: () => undefined,
    };
    const f = facts(spec);
    expect(await planFrontDoor(spec, deps, f)).toEqual(steps);
    expect(up).toBe(0);
    expect(opened[0]!.entry).toMatchObject({
      stage: "eks-front-door",
      exportName: "orchestratorKubeFrontDoor",
      input: { exposure: f.exposure },
    });
  });
});
