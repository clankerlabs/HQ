import { posix } from "node:path";
import * as yaml from "yaml";
import { planPod } from "../../src/plan.js";
import { podPaths } from "../../src/container/layout.js";
import {
  EGRESS_MANAGEMENT_PORT,
  podEgress,
  renderProxyConfig,
} from "../../src/container/egress.js";
import { renderNetEnvFile } from "../../src/container/env.js";
import { buildPodModel, type PodModelInput } from "../../src/pod/build.js";
import type { PodModel } from "../../src/pod/model.js";
import type { KubeObject } from "../../src/runtime/kubernetes/render.js";
import { alicePod } from "./alice-pod.js";
import { acmeHost, memberFile, podRead } from "./pod-read.js";

/**
 * The pods the kubernetes runtime's tests render: alice's baseline (`alice-pod.ts`), and alice's pod
 * with the egress proxy and one isolated member (the shape `pod-isolated.test.ts` checks on compose).
 * `secretsFor` gives a stage what a provision gives it: every secret a container names, and the
 * contents of every file it reads (`file:<path>`), the egress proxy's own file rendered for real so
 * its fixed addresses are there to be rewritten.
 */
export const KUBE_HOST = "local";

export function aliceModel(): PodModel {
  return buildPodModel(alicePod().input);
}

const PROXY_ON = {
  egress: { proxy: { enabled: true, allow: ["registry.example.test"] } },
};

export function isolatedModel(): { model: PodModel; proxyFile: string } {
  const web = memberFile(
    3000,
    "web",
    {},
    {
      ...PROXY_ON,
      ports: { web: { public: true, default: true, auth: "none" } },
    },
  );
  const lab = memberFile(
    4321,
    "lab",
    {
      forwardPorts: [4321, 4400],
      portsAttributes: { "4321": { label: "lab" }, "4400": { label: "docs" } },
    },
    {
      ...PROXY_ON,
      ports: {
        lab: { public: true, default: true, auth: "none" },
        docs: { public: true, auth: "none" },
      },
    },
  );
  const read = podRead(
    [
      { slug: "acme/web", text: web },
      { slug: "acme/lab", text: lab, isolated: true },
      { slug: "acme/notes" },
    ],
    { pod: { default: "acme/web" } },
  );
  const spec = acmeHost();
  const pod = planPod(read, "alice", spec);
  const paths = podPaths(spec, pod.project);
  const members = pod.members.map((m) => {
    const r = read.repos.find((x) => x.slug === m.slug)!;
    if (r.kind !== "container" || r.devcontainer.status !== "resolved")
      throw new Error(`fixture member ${m.slug} did not resolve`);
    return {
      member: m,
      manifest: r.devcontainer.manifest,
      paths: paths.member(m.service),
      reservedNames: ["FACTORY_USER", "FACTORY_BROKER_SECRET"],
    };
  });
  const egress = podEgress(
    pod.project,
    members.map((m) => m.manifest),
    { slot: 7 },
  );
  const input: PodModelInput = {
    pod,
    paths,
    netEnvNames: ["FACTORY_USER"],
    members,
    egress,
  };
  return {
    model: buildPodModel(input),
    proxyFile: egress ? renderProxyConfig(egress) : "",
  };
}

/**
 * `net`'s env file as a provision writes it (`renderNetEnvFile`): with the egress proxy on, the Docker
 * addresses of the lockdown, the isolated members' sshd and the management API.
 */
function netEnvOf(model: PodModel): string {
  const net = model.networks.find((n) => n.addressing);
  const holders = new Map<string, string>();
  for (const c of model.containers)
    if (c.network.mode === "own")
      for (const a of c.network.attach)
        if (a.address !== undefined) holders.set(c.name, a.address);
  const proxyIp = holders.get("egress");
  if (!net?.addressing || proxyIp === undefined) return "FACTORY_USER=alice\n";
  const jump = model.containers
    .filter((c) => c.role === "member" && holders.has(c.name))
    .map((c) => `${holders.get(c.name)}:${c.dev?.sshPort ?? 22}`);
  return renderNetEnvFile(
    "alice",
    { proxyIp, subnet: net.addressing.subnet },
    {
      managementUrl: `http://${proxyIp}:${EGRESS_MANAGEMENT_PORT}`,
      managementPort: EGRESS_MANAGEMENT_PORT,
      managementKey: "k".repeat(24),
    },
    jump,
  );
}

/** What a provision gives the pod's stage: a value for every secret named, every file's contents. */
export function secretsFor(
  model: PodModel,
  files: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of model.containers) {
    for (const f of c.envFiles)
      out[`file:${f.path}`] =
        c.role === "net"
          ? netEnvOf(model)
          : `FACTORY_USER=alice\nFROM_${c.name.replace(/\W/g, "_").toUpperCase()}=1\n`;
    for (const m of c.mounts)
      if ("hostPath" in m.source && m.readOnly) {
        const p = m.source.hostPath;
        const given = Object.entries(files).find(([suffix]) =>
          p.endsWith(suffix),
        );
        if (given) out[`file:${p}`] = given[1];
        else if (posix.extname(p) === "")
          // A folder: what the engine wrote in it, one file per name.
          out[`file:${p}/${posix.basename(p)}.txt`] = `# in ${p}\n`;
        else out[`file:${p}`] = `# ${p}\n`;
      }
    for (const v of Object.values(c.env))
      if (typeof v !== "string") out[v.secret] = `value-of-${v.secret}`;
  }
  return out;
}

/** The objects as one YAML stream, the API's YAML (1.1: `yes` is quoted), no anchors. */
export function objectsYaml(objects: readonly KubeObject[]): string {
  return objects
    .map((o) =>
      yaml.stringify(o, { version: "1.1", aliasDuplicateObjects: false }),
    )
    .join("---\n");
}
