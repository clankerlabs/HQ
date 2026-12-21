import { describe, it, expect, beforeAll } from "@jest/globals";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import * as yaml from "yaml";
import { renderTemplate } from "../src/init.js";
import { buildContext } from "../src/providers/context.js";
import {
  declareKindHost,
  kindArch,
  kindCluster,
  kindConfig,
  kindDownloads,
  kindResourceNames,
  KIND_BINARY_CREATE,
  KIND_BINARY_DELETE,
  KIND_CLUSTER_CREATE,
  KIND_CLUSTER_DELETE,
} from "../src/providers/machine/kind.js";
import {
  KIND_ASSETS,
  KIND_NODE_IMAGE,
  KIND_VERSION,
} from "../src/providers/machine/kind-pin.js";
import {
  declareMachineImages,
  KIND_LOAD,
} from "../src/runtime/compose/images.js";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
import {
  installMocks,
  resolve,
  runProgram,
} from "./helpers/host-pulumi-mock.js";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * `machine.provider: kind` (the `kind` profile): the host is a kind cluster the engine makes in this
 * machine's Docker. The cluster is a step of the host's stack, two Command resources (kind's binary from
 * its release, checked against the pin; the cluster, made when none exists and refused when one of
 * its name runs something else), so a preview names it and `host down` deletes it. Each script runs
 * here against fakes of `curl`, `docker` and `kind` that record what they were asked.
 */

const TEMPLATE = fs.readFileSync(
  path.join(REPO_ROOT, "packages/orchestrator/templates/hosts/kind.yml.tpl"),
  "utf8",
);

/** The spec `init host --profile kind` writes, rendered from the template as init host fills it. */
function kindSpec(port?: string): HostSpec {
  const text = renderTemplate(TEMPLATE, {
    id: "local",
    app: "local-host",
    port,
  });
  return HostSpecSchema.parse(yaml.parse(text));
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "kind-machine-"));

describe("the kind profile's host spec", () => {
  it("is a kind cluster on this machine, run with Kubernetes, reached over its API, names under localhost", () => {
    const spec = kindSpec();
    expect(spec.machine.provider).toBe("kind");
    expect(spec.machine.kind).toBeUndefined();
    expect(spec.runtime).toBe("kubernetes");
    expect(spec.transport.provider).toBe("kube");
    expect(spec.ingress.provider).toBe("none");
    expect(spec.access.provider).toBe("none");
    expect(spec.dns).toMatchObject({
      provider: "manual",
      zones: ["localhost"],
    });
    expect(spec.state.orchestrator?.backend).toBe("file");
    expect(spec.image?.namespace).toBe("localhost/hq");
    expect(spec.gateway).toBeUndefined();
    expect(kindSpec("8080").machine.kind).toEqual({ port: 8080 });
  });

  it("refuses kind with another runtime or transport, and kube on a server the engine creates", () => {
    const base = yaml.parse(
      renderTemplate(TEMPLATE, { id: "local", app: "local-host" }),
    ) as Record<string, unknown>;
    const issues = (over: Record<string, unknown>) =>
      (HostSpecSchema.safeParse({ ...base, ...over }).error?.issues ?? []).map(
        (i) => `${i.path.join(".")}: ${i.message}`,
      );
    expect(issues({ runtime: "compose" })).toContainEqual(
      expect.stringMatching(/^runtime: `machine\.provider: kind` makes/),
    );
    expect(
      issues({
        machine: { provider: "hetzner" },
        dns: { provider: "manual", zones: ["dev.example.com"] },
        image: { namespace: "ghcr.io/acme" },
      }),
    ).toContainEqual(
      expect.stringMatching(
        /^machine\.provider: `transport\.provider: kube` reaches a cluster/,
      ),
    );
  });
});

describe("the cluster", () => {
  it("is hq-<id>, its kubeconfig and kind's binary in the host's folder, never ~/.kube", () => {
    const c = kindCluster(kindSpec(), "/data/hq/hosts/local");
    expect(c).toEqual({
      name: "hq-local",
      context: "kind-hq-local",
      kubeconfig: "/data/hq/hosts/local/kubeconfig",
      binary: `/data/hq/hosts/local/bin/kind-${KIND_VERSION}`,
      port: 80,
      nodeImage: KIND_NODE_IMAGE,
    });
    expect(kindCluster(kindSpec("8080"), "/d").port).toBe(8080);
    expect(
      kindCluster(kindSpec(), undefined).kubeconfig.startsWith(
        path.join(os.homedir(), ".kube"),
      ),
    ).toBe(false);
  });

  it("publishes the node's web port on the loopback alone, and labels the node for the ingress", () => {
    const config = JSON.parse(kindConfig({ name: "hq-local", port: 8080 })) as {
      kind: string;
      apiVersion: string;
      name: string;
      networking: { apiServerAddress: string };
      nodes: {
        role: string;
        labels: Record<string, string>;
        extraPortMappings: Record<string, unknown>[];
      }[];
    };
    expect(config.kind).toBe("Cluster");
    expect(config.apiVersion).toBe("kind.x-k8s.io/v1alpha4");
    expect(config.name).toBe("hq-local");
    expect(config.networking.apiServerAddress).toBe("127.0.0.1");
    expect(config.nodes).toHaveLength(1);
    expect(config.nodes[0]!.role).toBe("control-plane");
    expect(config.nodes[0]!.labels).toEqual({ "ingress-ready": "true" });
    expect(config.nodes[0]!.extraPortMappings).toEqual([
      {
        containerPort: 80,
        hostPort: 8080,
        listenAddress: "127.0.0.1",
        protocol: "TCP",
      },
    ]);
  });
});

describe("the pin", () => {
  it("names kind's own release assets, each with a SHA-256, and the node image by digest", () => {
    expect(KIND_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
    for (const [arch, a] of Object.entries(KIND_ASSETS)) {
      expect(a.url).toBe(
        `https://github.com/kubernetes-sigs/kind/releases/download/${KIND_VERSION}/kind-linux-${arch}`,
      );
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(KIND_NODE_IMAGE).toMatch(
      /^kindest\/node:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/,
    );
  });

  it("maps this machine's processor to kind's asset, and refuses one kind does not publish", () => {
    expect(kindArch("x64")).toBe("amd64");
    expect(kindArch("arm64")).toBe("arm64");
    expect(() => kindArch("ppc64")).toThrow(/amd64 and arm64.*ppc64/);
    expect(kindDownloads("x64")).toEqual([
      {
        url: KIND_ASSETS.amd64.url,
        why: `the kind binary (${KIND_VERSION}, amd64) the host's cluster is made with`,
      },
    ]);
    expect(kindDownloads().map((d) => d.url)).toEqual([
      KIND_ASSETS.amd64.url,
      KIND_ASSETS.arm64.url,
    ]);
  });
});

/** Runs a script with fakes first on PATH; each fake appends its argv to `calls`. */
function runWithFakes(
  script: string,
  env: Record<string, string>,
  fakes: Record<string, string>,
  stdin = "",
): { status: number | null; stderr: string; calls: string } {
  const dir = tmp();
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const calls = path.join(dir, "calls");
  fs.writeFileSync(calls, "");
  for (const [name, body] of Object.entries(fakes))
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/bash\necho "${name} $*" >> ${JSON.stringify(calls)}\n${body}\n`,
      { mode: 0o755 },
    );
  const r = spawnSync("bash", ["-c", script], {
    input: stdin,
    encoding: "utf8",
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: dir,
      ...env,
    },
  });
  return {
    status: r.status,
    stderr: r.stderr,
    calls: fs.readFileSync(calls, "utf8"),
  };
}

describe("kind's binary", () => {
  const content = "#!/bin/sh\necho kind v0\n";
  const sha = createHash("sha256").update(content).digest("hex");
  const release = path.join(tmp(), "kind-release");
  fs.writeFileSync(release, content);
  /** Copies the "release" to the file `-o` names. */
  const curl = `out=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; *) shift;; esac; done; cp ${JSON.stringify(release)} "$out"`;

  it("is fetched, checked against the pin and put in place; a second run fetches nothing", () => {
    const dir = tmp();
    const env = {
      KIND: path.join(dir, "bin", "kind-v0"),
      URL: "https://example.invalid/kind",
      SHA256: sha,
    };
    const first = runWithFakes(KIND_BINARY_CREATE, env, { curl });
    expect(first.status).toBe(0);
    expect(first.calls).toMatch(
      /^curl -fsSL --retry 3 -o .*kind-v0\.next https:\/\/example\.invalid\/kind$/m,
    );
    expect(fs.readFileSync(env.KIND, "utf8")).toBe(content);
    expect(fs.statSync(env.KIND).mode & 0o777).toBe(0o755);
    const again = runWithFakes(KIND_BINARY_CREATE, env, { curl });
    expect(again.status).toBe(0);
    expect(again.calls).toBe("");
    expect(runWithFakes(KIND_BINARY_DELETE, env, {}).status).toBe(0);
    expect(fs.existsSync(env.KIND)).toBe(false);
  });

  it("installs nothing when the download does not have the pinned checksum", () => {
    const dir = tmp();
    const env = {
      KIND: path.join(dir, "bin", "kind-v0"),
      URL: "https://example.invalid/kind",
      SHA256: "0".repeat(64),
    };
    const r = runWithFakes(KIND_BINARY_CREATE, env, { curl });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "does not have the pinned SHA-256 " +
        "0".repeat(64) +
        ": nothing was installed",
    );
    expect(fs.readdirSync(path.join(dir, "bin"))).toEqual([]);
  });
});

describe("the cluster's step", () => {
  const env = (dir: string) => ({
    KIND: "kind",
    NAME: "hq-local",
    HOST: "local",
    IMAGE: KIND_NODE_IMAGE,
    WEB: "127.0.0.1:80",
    KUBECONFIG: path.join(dir, "kubeconfig"),
  });
  /** A Docker that reports `cgroup` and, for the node, `image` on `web`. */
  const docker = (cgroup: string, image = "", web = "") =>
    [
      'case "$1" in',
      '  info) case "$*" in *CgroupVersion*) echo ' + cgroup + " ;; esac ;;",
      `  inspect) echo ${JSON.stringify(image)} ;;`,
      `  port) echo ${JSON.stringify(web)} ;;`,
      "esac",
    ].join("\n");
  const kind = (clusters: string) =>
    `case "$1" in get) printf '%s\\n' ${JSON.stringify(clusters)} ;; esac`;

  it("refuses a machine whose Docker is on cgroup v1, before kind is asked anything", () => {
    const r = runWithFakes(KIND_CLUSTER_CREATE, env(tmp()), {
      docker: docker("1"),
      kind: kind(""),
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "the kind node's kubelet runs only on cgroup v2, and this machine's Docker reports cgroup 1",
    );
    expect(r.calls).not.toMatch(/^kind /m);
  });

  it("makes the cluster when none of its name exists, with the pinned image and the config on stdin", () => {
    const dir = tmp();
    const r = runWithFakes(
      KIND_CLUSTER_CREATE,
      env(dir),
      { docker: docker("2"), kind: kind("other") },
      kindConfig({ name: "hq-local", port: 80 }),
    );
    expect(r.status).toBe(0);
    expect(r.calls).toContain(
      `kind create cluster --name hq-local --image ${KIND_NODE_IMAGE} --kubeconfig ${dir}/kubeconfig --wait 5m --config -`,
    );
  });

  it("keeps a cluster that is the one the spec makes, writing its kubeconfig again", () => {
    const dir = tmp();
    const r = runWithFakes(KIND_CLUSTER_CREATE, env(dir), {
      docker: docker("2", KIND_NODE_IMAGE, "127.0.0.1:80"),
      kind: kind("hq-local"),
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain(
      `kind export kubeconfig --name hq-local --kubeconfig ${dir}/kubeconfig`,
    );
    expect(r.calls).not.toMatch(/create cluster|delete cluster/);
  });

  it("refuses a cluster of its name that runs another image or port, and never makes it again", () => {
    for (const [image, web] of [
      ["kindest/node:v1.30.0", "127.0.0.1:80"],
      [KIND_NODE_IMAGE, "127.0.0.1:8080"],
    ] as const) {
      const r = runWithFakes(KIND_CLUSTER_CREATE, env(tmp()), {
        docker: docker("2", image, web),
        kind: kind("hq-local"),
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        `the kind cluster hq-local runs ${image} on ${web}, and host local makes it with ${KIND_NODE_IMAGE} on 127.0.0.1:80: \`hq host down --host local\` deletes it`,
      );
      expect(r.calls).not.toMatch(/create cluster|delete cluster|export/);
    }
  });

  it("is deleted with the stage, its kubeconfig with it", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "kubeconfig"), "x");
    const r = runWithFakes(KIND_CLUSTER_DELETE, env(dir), { kind: "" });
    expect(r.status).toBe(0);
    expect(r.calls).toBe(
      `kind delete cluster --name hq-local --kubeconfig ${dir}/kubeconfig\n`,
    );
    expect(fs.existsSync(path.join(dir, "kubeconfig"))).toBe(false);
  });

  it("every script is valid bash", () => {
    for (const s of [
      KIND_BINARY_CREATE,
      KIND_BINARY_DELETE,
      KIND_CLUSTER_CREATE,
      KIND_CLUSTER_DELETE,
      KIND_LOAD,
    ])
      expect(spawnSync("bash", ["-n"], { input: s }).status).toBe(0);
  });
});

describe("as resources of the host's stack", () => {
  beforeAll(() => installMocks());

  it("declares the binary, then the cluster, by the names a preview of host down shows", async () => {
    const spec = kindSpec("8080");
    const { outputs, run } = await runProgram(async () => {
      const ctx = buildContext({
        spec,
        secrets: {},
        cloudInit: "",
        zoneIds: {},
      });
      return declareKindHost(ctx, { hostDir: "/h", arch: "arm64" });
    });
    expect(await resolve(outputs.serverIp)).toBe("127.0.0.1");
    expect(kindResourceNames(spec)).toEqual([
      `kind-${KIND_VERSION}`,
      "hq-local",
    ]);
    expect(run.resources.map((r) => r.name)).toEqual(kindResourceNames(spec));
    const binary = run.byName(`kind-${KIND_VERSION}`);
    expect(binary.type).toBe("command:local:Command");
    expect(binary.inputs).toMatchObject({
      create: KIND_BINARY_CREATE,
      delete: KIND_BINARY_DELETE,
      environment: {
        KIND: `/h/bin/kind-${KIND_VERSION}`,
        URL: KIND_ASSETS.arm64.url,
        SHA256: KIND_ASSETS.arm64.sha256,
      },
    });
    const cluster = run.byName("hq-local");
    expect(cluster.inputs).toMatchObject({
      create: KIND_CLUSTER_CREATE,
      delete: KIND_CLUSTER_DELETE,
      environment: {
        KIND: `/h/bin/kind-${KIND_VERSION}`,
        NAME: "hq-local",
        HOST: "local",
        IMAGE: KIND_NODE_IMAGE,
        WEB: "127.0.0.1:8080",
        KUBECONFIG: "/h/kubeconfig",
      },
      stdin: kindConfig({ name: "hq-local", port: 8080 }),
    });
    expect(cluster.inputs.triggers).toBeUndefined();
  });

  it("refuses a spec that is not a kind cluster reached over its API", () => {
    const spec = HostSpecSchema.parse({
      id: "local",
      namePrefix: "local",
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local" },
      ingress: { provider: "none" },
      access: { provider: "none" },
      secrets: { provider: "orchestrator" },
      state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    });
    expect(() =>
      declareKindHost(
        buildContext({ spec, secrets: {}, cloudInit: "", zoneIds: {} }),
      ),
    ).toThrow(/needs `machine\.provider: kind`/);
  });

  it("loads each image built on the machine into the cluster's node, again when the image changes", async () => {
    const { run } = await runProgram(async () => ({
      images: pulumi.output(
        declareMachineImages({
          context: "/src/engine",
          revision: "0123abc",
          images: [
            {
              ref: "localhost/hq/factory-base:3",
              dockerfile: "images/base/Dockerfile",
            },
          ],
          loadInto: { kind: "/h/bin/kind", cluster: "hq-local" },
        }),
      ),
    }));
    const load = run.byName("kind-load-localhost-hq-factory-base-3");
    expect(load.type).toBe("command:local:Command");
    expect(load.inputs).toMatchObject({
      create: KIND_LOAD,
      environment: {
        KIND: "/h/bin/kind",
        CLUSTER: "hq-local",
        REF: "localhost/hq/factory-base:3",
      },
    });
    expect(load.inputs.triggers).toHaveLength(1);

    const { run: plain } = await runProgram(async () => ({
      images: pulumi.output(
        declareMachineImages({
          context: "/src/engine",
          revision: "0123abc",
          images: [
            {
              ref: "localhost/hq/factory-base:3",
              dockerfile: "images/base/Dockerfile",
            },
          ],
        }),
      ),
    }));
    expect(plain.resources.map((r) => r.name)).toEqual([
      "localhost-hq-factory-base-3",
    ]);
  });
});
