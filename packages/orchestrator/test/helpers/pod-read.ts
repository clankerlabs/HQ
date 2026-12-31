import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { z } from "zod";
import type { FleetRead, FleetRepoResolved } from "../../src/fleet/read.ts";
import { parseDevcontainer } from "../../src/fleet/parse-devcontainer.ts";
import { applyAllow, FleetAllowSchema } from "../../src/schema/allow.ts";
import { grantFor } from "./allow.ts";
import {
  assignSshPorts,
  PodSchema,
  type FleetPod,
} from "../../src/schema/fleet.ts";
import { HostSpecSchema, type HostSpec } from "../../src/schema/host.ts";

/**
 * A hand-built POD read for the pure pod functions —
 * `fleetCrossCheck` and `planPod` — from dev-container TEXTS: each text
 * goes through the real devcontainer.json seam (so `declaredHostnames`,
 * `hostRequirements` and every refusal behave as on a fetched file), the
 * host is the `acme-hel1` fixture (tunnel ingress, zone `acme.example`,
 * cpx22: 2 vCPU / 4 GiB / 80 GiB), and ssh ports follow the fleet-wide
 * positional rule.
 */
const ACME_HOST = path.join(
  import.meta.dirname,
  "..",
  "fixtures",
  "manifests",
  "hosts",
  "acme-hel1.yml",
);

export function acmeHost(): HostSpec {
  return HostSpecSchema.parse(yaml.parse(fs.readFileSync(ACME_HOST, "utf8")));
}

export interface PodEntry {
  /** `owner/name`. */
  slug: string;
  /** The dev-container file; omit for a workspace entry. */
  text?: string | undefined;
  /** The compose files it names, by their path in the repository. */
  files?: Record<string, string> | undefined;
  ref?: string | undefined;
  sha?: string | undefined;
  sshPort?: number | undefined;
  /** `repos[].pod.sibling`; default true. */
  sibling?: boolean | undefined;
  /** `repos[].pod.isolated`: the member runs in its own network namespace. */
  isolated?: boolean | undefined;
  /** `repos[].pod.start` (default `auto`); `clone` makes a container-file entry a workspace clone. */
  start?: "auto" | "on-demand" | "clone" | undefined;
  enabled?: boolean | undefined;
  /** `repos[].allow`: what the fleet file grants this entry. Default for a test entry: exactly what its file asks for (a test that is about the grant says it, `{}` included). */
  allow?: z.input<typeof FleetAllowSchema> | undefined;
  /** `repos[].owner`: the team that owns the entry. */
  owner?: string | undefined;
  /** Per-entry `access` (the `tailscale` block matters for the pod warning; `github` overrides the owner-org default). */
  access?:
    | {
        tailscale?: { hostname: string };
        github?: { org?: string; users?: string[] };
      }
    | undefined;
}

export interface PodReadOptions {
  pod?: Partial<{
    hostnames: {
      default: string;
      port: string;
      portScope?: "shared" | "member";
    };
    tailscale: { hostname: string };
    default: string;
    sudo: "full" | "narrow" | "none";
    tailnet: "deny" | "allow";
    limits: { pids?: number; memory?: string; cpus?: number };
    siblings: boolean;
    maxMembers: number;
    enforceBudget: boolean;
  }>;
  host?: HostSpec;
}

/** The smallest member file: one labelled public default port on `port`, optional extras merged in. */
export function memberFile(
  port: number,
  label: string,
  extra: Record<string, unknown> = {},
  orchestrator: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    image: `ghcr.io/acme/${label}:factory`,
    forwardPorts: [port],
    portsAttributes: { [String(port)]: { label } },
    ...extra,
    customizations: {
      orchestrator: {
        // The test hosts run no gateway (the sign-in gate), so a public port is
        // published deliberately: `auth: none` (validate refuses it otherwise).
        ports: { [label]: { public: true, default: true, auth: "none" } },
        // The proxy is on by default; these fixtures test the pod's shape,
        // so they opt out (container/egress.test.ts covers the default).
        egress: { proxy: { enabled: false } },
        ...orchestrator,
        // Each member's image is one its own repository builds on the engine's.
        image: {
          base: "ghcr.io/clankerlabs/factory-base:5",
          ...(orchestrator.image as Record<string, unknown> | undefined),
        },
      },
    },
  });
}

/** The grant a test entry carries: the one it names, else what its own file asks for. */
function grantOf(e: PodEntry) {
  if (e.allow !== undefined) return FleetAllowSchema.parse(e.allow);
  if (e.text === undefined) return undefined;
  try {
    return grantFor(e.text);
  } catch {
    return undefined; // a file that does not read has nothing to grant
  }
}

export function podRead(
  entries: PodEntry[],
  opts: PodReadOptions = {},
): FleetRead {
  const host = opts.host ?? acmeHost();
  const pod: FleetPod = PodSchema.parse(opts.pod ?? {});
  const fleetRepos = entries.map((e) => ({
    url: `https://github.com/${e.slug}`,
    ref: e.ref ?? "main",
    devcontainer:
      e.text === undefined
        ? (false as const)
        : (".devcontainer/devcontainer.json" as const),
    access: {
      github: e.access?.github ?? { org: e.slug.split("/")[0]! },
      ssh: { keySource: "github-keys" as const },
      ...(e.access?.tailscale ? { tailscale: e.access.tailscale } : {}),
    },
    enabled: e.enabled ?? true,
    ...(grantOf(e) ? { allow: grantOf(e) } : {}),
    ...(e.owner ? { owner: e.owner } : {}),
    pod: {
      sibling: e.sibling ?? true,
      ...(e.sshPort !== undefined ? { sshPort: e.sshPort } : {}),
      ...(e.start !== undefined ? { start: e.start } : {}),
      ...(e.isolated ? { isolated: true } : {}),
    },
  }));
  const ports = assignSshPorts({ repos: fleetRepos });
  const repos: FleetRepoResolved[] = [];
  const skipped: string[] = [];
  for (const e of entries) {
    if (e.enabled === false) {
      skipped.push(e.slug);
      continue;
    }
    const sha = e.sha ?? "a".repeat(40);
    const url = `https://github.com/${e.slug}`;
    if (e.text === undefined || e.start === "clone") {
      repos.push({
        kind: "workspace",
        url,
        slug: e.slug,
        ref: e.ref ?? "main",
        sha,
        devcontainerPath: "",
        devcontainerText: "",
        devcontainer: { status: "workspace", errors: [], warnings: [] },
        ...(e.owner ? { owner: e.owner } : {}),
      });
      continue;
    }
    repos.push({
      kind: "container",
      url,
      slug: e.slug,
      ref: e.ref ?? "main",
      sha,
      devcontainerPath: ".devcontainer/devcontainer.json",
      devcontainerText: e.text,
      // judged against the entry's grant exactly as the fleet reader does
      devcontainer: applyAllow(
        parseDevcontainer({
          text: e.text,
          slug: e.slug,
          sha,
          path: ".devcontainer/devcontainer.json",
          ...(e.files ? { files: new Map(Object.entries(e.files)) } : {}),
          access: fleetRepos.find((r) => r.url === url)!.access,
          url,
          hostRef: "./hosts/acme-hel1.yml",
        }),
        grantOf(e),
        e.slug,
      ),
      ...(grantOf(e) ? { allow: grantOf(e) } : {}),
      sshPort: ports.get(e.slug)!,
      sibling: e.sibling ?? true,
      ...(e.owner ? { owner: e.owner } : {}),
      ...(e.isolated ? { isolated: true as const } : {}),
      ...(e.start === "on-demand" ? { start: "on-demand" as const } : {}),
    });
  }
  return {
    fleet: {
      version: 1,
      host: "./hosts/acme-hel1.yml",
      repos: fleetRepos,
      sync: {},
      integrations: [],
      pod,
    },
    host: { spec: host, source: "test" },
    repos,
    skipped,
    pod,
  };
}
