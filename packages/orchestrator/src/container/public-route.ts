import { messageOf } from "@clankerlabs/common/core/values";
import type { ContainerPlan, PodPlan } from "../plan/plan.ts";
import { portAuth } from "../pod/routes.ts";
import { ingressProvider } from "../providers/ingress/index.ts";
import { machineProvider } from "../providers/machine/index.ts";
import { podGateDefaults } from "../schema/gateway-config.ts";
import type { HostSpec } from "../schema/host.ts";
import { isLoopbackName, webOrigin } from "../schema/origin.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { servesOnTailnet } from "../schema/tailnet.ts";
import {
  type PodVerifyMember,
  type VerifyDeps,
  VerifyError,
} from "./verify-result.ts";

const PUBLIC_PROBE_ATTEMPTS = 30;

const PUBLIC_PROBE_DELAY_MS = 5_000;

/**
 * The PUBLIC half of the gate, run after `publishContainerDns`: the default
 * hostname, through the tunnel, must answer HTTP 200 at `health` (or `/`).
 * Skipped with a warning when nothing public can answer — no tunnel ingress
 * on the host, or a private default port.
 *
 * The pod form probes the apex at the SELECTED member's `health` for its
 * default port — the same rule (only the default port carries `health` and
 * is probed; a member's other public names are routed, not probed).
 */
export type PublicRouteArgs = {
  spec: HostSpec;
  result: { publicStatus?: number | undefined; warnings: string[] };
  deps: Pick<VerifyDeps, "fetch" | "sleep" | "log">;
} & (
  | { manifest: ResolvedManifest; plan: ContainerPlan }
  | { pod: PodPlan; member: PodVerifyMember }
);

/** Is this name answered on this machine's loopback (a `*.localhost` name of a host that is this machine)? */
function servedOnLoopback(spec: HostSpec, hostname: string): boolean {
  return (
    isLoopbackName(hostname) &&
    machineProvider(spec).webBind(spec) !== undefined
  );
}

export async function verifyPublicRoute<R extends PublicRouteArgs["result"]>(
  c: PublicRouteArgs & { result: R },
): Promise<R & { publicStatus?: number | undefined }> {
  const { spec, result, deps } = c;
  const [hostname, def] =
    "pod" in c
      ? [c.pod.apex, c.member.manifest.ports.find((p) => p.default)!]
      : [c.plan.hostname, c.manifest.ports.find((p) => p.default)!];
  const warn = (w: string) => {
    result.warnings.push(w);
    deps.log(`::warning::${w}`);
  };
  // A host that is this machine answers its `*.localhost` names on its own loopback: probed there,
  // the way a browser on the machine opens them (the engine's fetch, host/loopback-fetch.ts).
  const onLoopback = servedOnLoopback(spec, hostname);
  if (!ingressProvider(spec).publishesNames && !onLoopback) {
    warn(
      `host ${spec.id} has no public ingress — public probe of ${hostname} skipped`,
    );
    return result;
  }
  if (!def.public) {
    warn(
      `ports[${def.name}] is not public — public probe of ${hostname} skipped`,
    );
    return result;
  }
  const url = `${webOrigin(spec, hostname)}${def.health ?? "/"}`;
  const manifest = "pod" in c ? c.member.manifest : c.manifest;
  try {
    result.publicStatus = await publicProbe(url, deps, {
      gate:
        portAuth(manifest, def) === "github"
          ? { appOrigin: podGateDefaults(spec).appOrigin }
          : undefined,
    });
  } catch (error) {
    if (
      !(error instanceof VerifyError) ||
      spec.dns.provider !== "manual" ||
      onLoopback
    ) {
      throw error;
    }
    // Nobody publishes the names on a `manual` host: the commonest cause of a silent probe is that the record is not there yet.
    const records = spec.dns.zones.map((z) => `*.${z}`).join(", ");
    throw new VerifyError(
      `${error.message} — dns is manual on this host: check the wildcard record(s) ${records} point at the server (\`host up\` printed the exact record)`,
    );
  }
  return result;
}

/**
 * The gate sends every browser to `<app origin>/auth/pod`, and the app is
 * NOT something the host runs: on a host set up from scratch it may not
 * exist yet, and then nobody can open a gated name. One GET of the app's
 * public `/login` after a provision with gated ports; anything but 200 is a
 * `::warning::` naming the step that deploys it. Never a failure: the pod
 * itself is up, and the app is a separate deployment.
 */
export async function checkAppSignIn(
  spec: Pick<HostSpec, "dns" | "ingress" | "transport" | "gateway">,
  deps: Pick<VerifyDeps, "fetch" | "log">,
): Promise<boolean> {
  // Nothing public answers on a host with no ingress, unless its names are this machine's loopback.
  if (
    spec.ingress.provider === "none" &&
    !(spec.dns.zones[0] && isLoopbackName(spec.dns.zones[0]))
  )
    return true;
  // The app of a tailnet device answers on the tailnet only, and the runner need not be on it.
  if (servesOnTailnet(spec)) return true;
  const { appOrigin } = podGateDefaults(spec);
  const url = `${appOrigin}/login`;
  let answer: string;
  try {
    const res = await deps.fetch(url, { method: "GET", redirect: "manual" });
    if (res.status === 200) {
      deps.log(
        `verify: ${url} → HTTP 200 (the app that signs people in answers)`,
      );
      return true;
    }
    answer = `HTTP ${res.status}`;
  } catch (error) {
    answer = messageOf(error);
  }
  deps.log(
    `::warning::this pod's names are behind the sign-in gate, which sends people to ${appOrigin} to sign in — and ${url} answered ${answer}. Nobody can open them until the app is deployed there (docs/quickstart.md, "4. The app")`,
  );
  return false;
}

/** The answer a GATED route gives through the tunnel: the gate's 302 to the app's sign-in. */
export interface PublicProbeGate {
  /** The app's origin (`GATEWAY_APP_ORIGIN`): a 302 whose Location is `<appOrigin>/auth/pod?…` is the gate working. */
  appOrigin: string;
}

/** `true` when `location` is the pod gate's own redirect (`<app origin>/auth/pod?next=…`). */
export function isGateRedirect(
  gate: PublicProbeGate,
  location: string | null | undefined,
): boolean {
  return (
    typeof location === "string" &&
    location.startsWith(`${gate.appOrigin.replace(/\/+$/, "")}/auth/pod?`)
  );
}

/**
 * GET `url` (redirects never followed) until it answers HTTP 200 — or, with
 * `gate`, the gate's own 302 to the app's sign-in: the route exists, Traefik
 * asked gateway, and the sign-in is on; whether the APP behind it is alive
 * is the in-`net` member health probe's question, which curls it directly
 * (`memberHealthProbeScript`). Any other answer (a 302 elsewhere, a 3xx,
 * 4xx or 5xx) retries; FAIL after the window. Without `gate` (an `auth:
 * none` port) only 200 passes.
 */
export async function publicProbe(
  url: string,
  deps: Pick<VerifyDeps, "fetch" | "sleep" | "log">,
  opts: {
    attempts?: number;
    delayMs?: number;
    gate?: PublicProbeGate | undefined;
  } = {},
): Promise<number> {
  const attempts = opts.attempts ?? PUBLIC_PROBE_ATTEMPTS;
  const delayMs = opts.delayMs ?? PUBLIC_PROBE_DELAY_MS;
  const want = opts.gate
    ? `HTTP 200 or the sign-in gate's 302 to ${opts.gate.appOrigin}/auth/pod`
    : "HTTP 200";
  let last = "no response";
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await deps.fetch(url, { method: "GET", redirect: "manual" });
      if (res.status === 200) {
        deps.log(`verify: ${url} → HTTP ${res.status}`);
        return res.status;
      }
      const location = res.headers?.get("location");
      if (
        opts.gate &&
        res.status === 302 &&
        isGateRedirect(opts.gate, location)
      ) {
        deps.log(
          `verify: ${url} → HTTP 302 to ${location} (the sign-in gate is on)`,
        );
        return res.status;
      }
      last = `HTTP ${res.status}${location ? ` to ${location}` : ""}`;
    } catch (e) {
      last = (e as Error).message;
    }
    deps.log(`verify: ${url} → ${last} (attempt ${i}/${attempts})`);
    if (i < attempts) await deps.sleep(delayMs);
  }
  throw new VerifyError(
    `${url} did not answer ${want} within ${(attempts * delayMs) / 1000}s (last: ${last}) — the default port has no listener, or the tunnel/DNS is not serving the hostname`,
  );
}
