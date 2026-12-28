import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { validateFile } from "./validate.js";
import type { HostSpec } from "./schema/host.js";
import { servesOnTailnet, tailnetAppOrigin } from "./schema/tailnet.js";
import {
  appHostname,
  clusterBucketUrl,
  clusterIdentity,
  hostServesApp,
  identityKeyRef,
} from "./schema/gateway-config.js";
import {
  assessKeyExchange,
  podDeviceMatcher,
} from "./container/key-exchange.js";
import type { TailscaleCli } from "./host/tailnet.js";
import { gatewayTunnelDoctorLine } from "./host/gateway-tunnel.js";
import {
  readiness,
  renderReadiness,
  type ReadinessProbes,
  type ReadinessReport,
} from "./readiness.js";
import {
  BASE_IMAGE_REF,
  REPLICA,
  ENGINE_REPOSITORY_PATTERN,
  baseImageRef,
  hostReliesOnReplicaNamespace,
} from "./replica.js";

/**
 * `orchestrator doctor [factory.yml] [--host <id>] [--json]`: the
 * SKEW report — where the pins in this checkout have drifted from what is
 * live. Read-only, and nothing here opens a stack or a host. Without `--host` it is offline; with `--host` the
 * readiness section probes this machine and reads the vendor's API (below).
 *
 *   engine      this checkout's sha, and whether it is a release tag
 *   caller      every `uses: <engineRepository>/.github/workflows/…@<sha>`
 *               and `orchestrator_ref:` in .github/workflows/ of the CALLER's
 *               checkout, and whether the two agree (docs/quickstart.md:
 *               they must be one sha)
 *   base image  the image the fleet/manifest runs vs the engine's own
 *               `factory-base:<major>` (a container built FROM an older
 *               major runs an entrypoint this engine no longer speaks)
 *   gateway   `gateway.imageTag` on the host spec (always an exact
 *               release tag — rollback is the previous one)
 *   host        the host spec's id, provider and zones, and every
 *               `secret:NAME` it resolves, written or by default (names only, never values)
 *   connection  a fleet with a pod: whether this device's connection to the pod's device uses the
 *               hybrid post-quantum key exchange, read from the local `tailscale status --json`
 *               (a read of this device's own client; nothing is started and no host is opened,
 *               and a machine without Tailscale adds no finding)
 *   readiness   with `--host`: the checks of the host's profile (readiness.ts), the one part that probes:
 *               programs on this machine, a TCP connect, and reads no vendor bills for, 10 s each
 *
 * The verdicts are `ok`, `warn` or `skew`; the exit code is 1 on any skew, or on a required readiness
 * line that is missing or failed, so a CI step can gate on it: on the skew alone without `--host`, and with
 * `--host` only from a runner that can carry the host's profile (on its tailnet, for a host reached over one).
 */
export interface DoctorFinding {
  area:
    | "engine"
    | "caller"
    | "image"
    | "gateway"
    | "host"
    | "fleet"
    | "repo"
    | "layout"
    | "engine-range"
    | "state"
    | "static"
    | "hostnames"
    | "workflow"
    | "dependency"
    | "secrets"
    | "edges"
    | "replicas"
    | "connection";
  level: "ok" | "warn" | "skew";
  message: string;
  /** The files a disagreement is between (`repo doctor`): both of them. */
  files?: string[];
}

export interface DoctorReport {
  findings: DoctorFinding[];
  ok: boolean;
  /** `--host`: what the host's profile needs, checked (readiness.ts). A required line that is missing or failed makes the report not ok. */
  readiness?: ReadinessReport;
  /** Present under `--strict`: the warnings that were counted as failures. */
  strict?: { warnings: number };
}

const REPLICA_BASE_IMAGE = BASE_IMAGE_REF;

function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

/** The caller's pins: every CN `uses:` sha and every `orchestrator_ref:` in its workflows. */
export function callerPins(dir: string): { uses: string[]; refs: string[] } {
  const out = { uses: [] as string[], refs: [] as string[] };
  const wf = path.join(dir, ".github", "workflows");
  if (!fs.existsSync(wf)) return out;
  for (const f of fs.readdirSync(wf)) {
    if (!/\.ya?ml$/.test(f)) continue;
    const text = fs.readFileSync(path.join(wf, f), "utf8");
    for (const m of text.matchAll(
      new RegExp(
        `uses:\\s*${ENGINE_REPOSITORY_PATTERN}/\\.github/workflows/[^@\\s]+@(\\S+)`,
        "gi",
      ),
    ))
      out.uses.push(m[1]!);
    // The release comment beside the pin (`<sha> # v1.2.3`, as quickstart.md and `init workflow` write it) is not the pin.
    for (const m of text.matchAll(
      /^\s*orchestrator_ref:\s*([^\s#]+)[ \t]*(?:#.*)?$/gm,
    ))
      out.refs.push(m[1]!.replace(/^["']|["']$/g, ""));
  }
  return out;
}

/**
 * The connection finding: this device's connection to the pod's device. A machine without a Tailscale
 * client (code 127) has nothing to read and adds nothing.
 */
async function addConnection(
  podDevice: string,
  cli: TailscaleCli,
  add: (
    area: DoctorFinding["area"],
    level: DoctorFinding["level"],
    message: string,
  ) => void,
): Promise<void> {
  const run = await cli.run(["status", "--json"]);
  if (run.code === 127) return;
  const report = assessKeyExchange(run.out, {
    peer: podDevice,
    match: podDeviceMatcher(podDevice),
  });
  add(
    "connection",
    report.state === "hybrid" ? "ok" : "warn",
    `connection: ${report.message}`,
  );
}

interface DoctorOptions {
  file: string;
  root: string;
  hostSpec?: { spec: HostSpec; source: string } | undefined;
  hostRef?: string | undefined;
  /** This device's Tailscale client (`defaultTailscaleCli`; tests inject a fake). Absent: no connection finding. */
  tailscale?: TailscaleCli | undefined;
  /** The readiness probes (`defaultProbes`; tests inject fakes). Absent: no readiness section. */
  readiness?: ReadinessProbes | undefined;
}

/**
 * The skew report, then, for a host, its readiness: the checks of the host's profile (readiness.ts). The
 * readiness section is read even where there is no fleet file yet: a host is checked before its fleet exists.
 */
export async function doctor(opts: DoctorOptions): Promise<DoctorReport> {
  const { report, host } = await skewReport(opts);
  const spec = host ?? opts.hostSpec?.spec;
  if (!opts.readiness || !spec) return report;
  const ready = await readiness(spec, opts.readiness);
  return { ...report, ok: report.ok && ready.ok, readiness: ready };
}

async function skewReport(
  opts: DoctorOptions,
): Promise<{ report: DoctorReport; host?: HostSpec | undefined }> {
  const findings: DoctorFinding[] = [];
  const add = (
    area: DoctorFinding["area"],
    level: DoctorFinding["level"],
    message: string,
  ) => findings.push({ area, level, message });

  // engine
  const sha = git(opts.root, ["rev-parse", "HEAD"]);
  const tag = git(opts.root, ["describe", "--tags", "--exact-match"]);
  const dirty = git(opts.root, [
    "status",
    "--porcelain",
    "--",
    "packages/orchestrator",
  ]);
  if (sha)
    add(
      "engine",
      dirty ? "warn" : "ok",
      `engine ${sha.slice(0, 12)}${tag ? ` (release ${tag})` : " (not a release tag)"}${dirty ? " — packages/orchestrator has uncommitted changes" : ""}`,
    );
  else add("engine", "warn", `engine: ${opts.root} is not a git checkout`);

  // caller: the repo the file lives in (a .devcontainer/ file is one level down)
  const callerDir =
    git(path.dirname(path.resolve(opts.file)), [
      "rev-parse",
      "--show-toplevel",
    ]) ?? path.dirname(path.resolve(opts.file));
  const pins = callerPins(callerDir);
  if (pins.uses.length === 0)
    add(
      "caller",
      "warn",
      `caller: no ${REPLICA.engineRepository} reusable-workflow pin under ${path.join(callerDir, ".github/workflows")} (a host owner's own repo needs none)`,
    );
  else {
    for (const u of pins.uses)
      if (!/^[0-9a-f]{40}$/.test(u))
        add(
          "caller",
          "skew",
          `caller: uses: …@${u} is not a 40-hex sha (a float lets the next release change what provisions this repo)`,
        );
    const set = new Set([...pins.uses, ...pins.refs]);
    if (set.size > 1)
      add(
        "caller",
        "skew",
        `caller: uses: [${pins.uses.join(", ")}] and orchestrator_ref: [${pins.refs.join(", ")}] disagree — pin ONE sha on both (docs/quickstart.md)`,
      );
    else if (sha && !set.has(sha))
      add(
        "caller",
        "warn",
        `caller: pinned to ${[...set][0]!.slice(0, 12)}, this engine is ${sha.slice(0, 12)} — bump deliberately, in a diff`,
      );
    else
      add(
        "caller",
        "ok",
        `caller: pinned to ${[...set][0]!.slice(0, 12)} on uses: and orchestrator_ref:`,
      );
  }

  // No file at all is not a skew of anything: say what to do, once, and
  // stop before the checks that read it.
  if (!fs.existsSync(opts.file)) {
    const name = path.basename(opts.file);
    add(
      "fleet",
      "warn",
      `no \`${name}\` ${opts.file === name ? "here" : `at ${opts.file}`}: this is not an HQ yet. Use the \`setup\` skill (\`.agents/skills/setup\`) or run \`pnpm hq init fleet --help\` to make one`,
    );
    return { report: { findings, ok: true } };
  }

  // the file: fleet / devcontainer, offline
  const r = await validateFile(opts.file, {
    offline: true,
    ...(opts.hostSpec ? { hostSpec: opts.hostSpec } : {}),
    ...(opts.hostRef ? { hostRef: opts.hostRef } : {}),
  });
  if (!r.ok) add("host", "skew", `${opts.file}: ${r.errors.join("; ")}`);
  const host = r.host;

  // base image
  const images: string[] = [];
  if (r.kind === "devcontainer") {
    const m = r.manifest;
    if (m) images.push(m.image.base);
  } else if (r.kind === "fleet") {
    // The fleet's SHAPE: a `pod:` block means every developer
    // holds one pod — a container per member on its own ssh port, a clone
    // per workspace entry — behind one apex and one device; without it,
    // one container per developer per repo. Read from the file alone.
    if (r.fleet) {
      const rows = r.repos ?? [];
      const members = rows.filter((x) => x.kind === "container");
      const workspaces = rows.filter((x) => x.kind === "workspace");
      if (r.fleet.pod)
        add(
          "fleet",
          "ok",
          `fleet: POD (${r.fleet.pod.hostnames.default}, device ${r.fleet.pod.tailscale.hostname}): ${members.length} member(s) [${members.map((m) => `${m.slug} ssh :${m.sshPort ?? "?"}`).join(", ")}], ${workspaces.length} workspace(s)${workspaces.length ? ` [${workspaces.map((w) => w.slug).join(", ")}]` : ""}${r.skipped?.length ? `, ${r.skipped.length} disabled [${r.skipped.join(", ")}]` : ""}; default ${r.fleet.pod.default ?? members[0]?.slug ?? "(none)"}`,
        );
      else
        add(
          "fleet",
          "ok",
          `fleet: single-container (no \`pod:\`): ${rows.length} repo(s) [${rows.map((x) => x.slug).join(", ")}]${r.skipped?.length ? `, ${r.skipped.length} disabled` : ""} — one container per developer per repo, on :22`,
        );
    }
    if (r.fleet?.pod && opts.tailscale)
      await addConnection(r.fleet.pod.tailscale.hostname, opts.tailscale, add);
    // Offline: the entries are not read. Say so rather than guess.
    add(
      "image",
      "warn",
      `image: a fleet's dev-container files are read online; run \`hq validate ${opts.file}\` for each repo's image`,
    );
  }
  // The base image this engine's images are named from: the host's own namespace when it names one.
  const ENGINE_BASE_IMAGE = host?.image?.namespace
    ? baseImageRef(host.image.namespace)
    : REPLICA_BASE_IMAGE;
  for (const base of images) {
    const major = (s: string) => /:(\d+)(?:\.|$)/.exec(s)?.[1];
    if (base === ENGINE_BASE_IMAGE)
      add("image", "ok", `image.base ${base} is this engine's`);
    else if (major(base) && major(base) !== major(ENGINE_BASE_IMAGE))
      add(
        "image",
        "skew",
        `image.base ${base}: major ${major(base)} ≠ this engine's ${major(ENGINE_BASE_IMAGE)} (${ENGINE_BASE_IMAGE}) — the entrypoint contract differs`,
      );
    else add("image", "warn", `image.base ${base} is not ${ENGINE_BASE_IMAGE}`);
  }

  // gateway + host
  if (host) {
    const secrets = new Set<string>();
    const walk = (v: unknown) => {
      if (typeof v === "string" && v.startsWith("secret:"))
        secrets.add(v.slice(7));
      else if (v && typeof v === "object")
        for (const x of Object.values(v as object)) walk(x);
    };
    walk(host);
    add(
      "host",
      "ok",
      `host ${host.id}: ${host.machine.provider} / ingress ${host.ingress.provider} / zones [${host.dns.zones.join(", ")}] / ${secrets.size} secret name(s) referenced, written in the spec or by the schema's default: ${[...secrets].sort().join(", ")}`,
    );
    if (hostReliesOnReplicaNamespace(host))
      add(
        "image",
        "warn",
        `host ${host.id}: no \`image.namespace\`, so its images come from this replica's namespace (${REPLICA.imageNamespace}); set \`image.namespace\` to the registry namespace your own image pipeline pushes to (the default is kept for one release only)`,
      );
    if (host.gateway) {
      const t = host.gateway.imageTag;
      const float = /^\d+(\.\d+)?$/.test(t) || t === "latest";
      add(
        "gateway",
        float ? "warn" : "ok",
        `gateway ${host.gateway.host}: image tag \`${t}\`${float ? " is a FLOAT — a release moves it; rollback is an exact tag" : " (exact)"}`,
      );
      if (hostServesApp(host))
        add(
          "gateway",
          "ok",
          servesOnTailnet(host)
            ? `gateway ${host.gateway.host}: this host serves the web app itself, on the same tailnet device at ${tailnetAppOrigin(host.gateway.host)} (\`gateway.app.serve: host\`) — image tag \`${t}\` must be a release that carries the app, and the tailnet's HTTPS certificates must be switched on`
            : `gateway ${host.gateway.host}: this host serves the web app itself at ${appHostname(host)} (\`gateway.app.serve: host\`) — image tag \`${t}\` must be a release that carries the app, and ${appHostname(host)} ${host.dns.provider === "cloudflare" ? "is pointed at this host by `hq host converge`" : "must resolve to this host"}`,
        );
      if (host.gateway.tools)
        add(
          "gateway",
          "ok",
          `gateway ${host.gateway.host}: this host runs a tools server at https://${host.gateway.tools.host} (\`gateway.tools\`, about 1 GB of memory), and the gateway is its sign-in — image tag \`${t}\` must be a release that knows it, and ${host.gateway.tools.host} ${host.dns.provider === "cloudflare" ? "is pointed at this host by `hq host converge`" : "must resolve to this host"}`,
        );
      const cluster = clusterIdentity(host);
      if (cluster)
        add(
          "gateway",
          "ok",
          `gateway ${host.gateway.host}: a node of a cluster on ${clusterBucketUrl(cluster)} (key \`${cluster.keyRef}\`, port ${host.gateway.cluster?.port}, reached on the tailnet as ${host.gateway.cluster?.advertise ?? host.id}); every host of this gateway must name the same bucket, prefix and key`,
        );
      if (host.gateway.identity) {
        const peers = host.gateway.peers ?? [];
        const boards = Object.keys(host.gateway.boardPeers ?? {});
        add(
          "gateway",
          "ok",
          `gateway ${host.gateway.host}: signs as \`${host.gateway.identity.id}\` among other gateways (key \`${identityKeyRef(host)}\`, experimental); ${peers.length} peer(s) pinned${peers.length ? ` (${peers.map((p) => p.id).join(", ")})` : ""}, ${boards.length} board(s) open to a peer's team; every host of this gateway must name the same identity and key`,
        );
        for (const p of peers)
          if (!p.origin.startsWith("https://"))
            add(
              "gateway",
              "warn",
              `gateway ${host.gateway.host}: the peer ${p.id} has the origin ${p.origin}, which is not https`,
            );
      }
      const tunnelLine = gatewayTunnelDoctorLine(host);
      if (tunnelLine) add("gateway", "ok", tunnelLine);
    } else add("gateway", "ok", `host ${host.id} runs no gateway`);
  }

  return {
    report: { findings, ok: !findings.some((f) => f.level === "skew") },
    host,
  };
}

/**
 * `--strict`: a warning counts as a failure. The findings are unchanged; the
 * report is not `ok`, and says how many warnings made it so.
 */
export function applyStrict(
  report: DoctorReport,
  strict: boolean,
): DoctorReport {
  if (!strict) return report;
  const warnings = report.findings.filter((f) => f.level === "warn").length;
  return { ...report, ok: report.ok && warnings === 0, strict: { warnings } };
}

export function renderDoctor(report: DoctorReport): string {
  const mark = { ok: "ok  ", warn: "warn", skew: "SKEW" } as const;
  const notReady = report.readiness?.lines.filter(
    (l) => l.required && (l.status === "missing" || l.status === "failed"),
  );
  const verdict = report.ok
    ? `doctor: no skew${report.readiness ? `, host ${report.readiness.host} is ready` : ""}`
    : report.findings.some((f) => f.level === "skew")
      ? "doctor: SKEW — see above"
      : notReady?.length
        ? `doctor: host ${report.readiness!.host} is not ready: ${notReady.map((l) => `${l.check} ${l.status}`).join(", ")} — see above`
        : `doctor: --strict, ${report.strict?.warnings ?? 0} warning(s) count as failures — see above`;
  return (
    [
      ...report.findings.map((f) => `${mark[f.level]}  ${f.message}`),
      ...(report.readiness ? [renderReadiness(report.readiness)] : []),
    ].join("\n") + `\n${verdict}\n`
  );
}
