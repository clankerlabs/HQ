import { shellQuote } from "../host/shell.js";
import { containerProxy, machineEgress, proxyEnv } from "../pod/egress.js";
import type { PodMachineEgress } from "../pod/build.js";
import type { ContainerEngineId, HostSpec } from "../schema/host.js";
import { defaultGatewayProbe } from "../runtime/compose/engine.js";
import { quoteComposeEnvValue } from "./env.js";
import { machineEgressPaths, type MachineEgressPaths } from "./layout.js";
import { dq, heredoc } from "./script-text.js";

/**
 * The machine's egress for one provision (pod/egress.ts): what the pod model gets, and what the
 * script writes on the host. Read from the host spec's `egress`, else, on a host that is this
 * machine, from the variables the engine runs with. Absent: the machine reaches the internet itself.
 */
export interface ProvisionMachineEgress {
  model: PodMachineEgress;
  paths: MachineEgressPaths;
  /** `proxy.env`: the proxy's standard variables. */
  env?: string | undefined;
  /** The CA file on the host, copied by path (its content never passes through the engine). */
  caSource?: string | undefined;
  /**
   * The port of a proxy on the machine's loopback, which a container dials at the machine's
   * bridge address (`MACHINE_HOST_NAME`): the script asks the host that something listens THERE,
   * since a proxy bound to 127.0.0.1 alone is out of every container's reach.
   */
  loopbackProxyPort?: number | undefined;
  /** The engine whose default network the machine's name resolves to (`runtime/compose/engine.ts`). */
  engine?: ContainerEngineId | undefined;
}

export function provisionMachineEgress(
  spec: HostSpec,
  env: Readonly<Record<string, string | undefined>>,
): ProvisionMachineEgress | undefined {
  const m = machineEgress(spec, env);
  const proxy = containerProxy(m);
  if (!proxy && !m.caFile) return undefined;
  const paths = machineEgressPaths(spec);
  return {
    model: {
      ...(proxy ? { proxy, envFile: paths.env } : {}),
      ...(m.caFile ? { caFile: paths.ca } : {}),
    },
    paths,
    ...(proxy
      ? {
          env: [
            "# The machine's proxy, as a container dials it — written by the orchestrator container engine; 0600.",
            ...Object.entries(proxyEnv(proxy)).map(
              ([k, v]) => `${k}=${quoteComposeEnvValue(v)}`,
            ),
            "",
          ].join("\n"),
        }
      : {}),
    ...(m.caFile ? { caSource: m.caFile } : {}),
    ...(proxy?.viaMachine ? { loopbackProxyPort: proxyPort(proxy.url) } : {}),
    ...(spec.containerEngine ? { engine: spec.containerEngine } : {}),
  };
}

function proxyPort(url: string): number {
  const u = new URL(url);
  return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
}

/**
 * The check a proxy on the machine's loopback owes: a container reaches the machine at the engine's
 * default network's gateway (`host-gateway`; Docker's `bridge`, Podman's `podman`), and a proxy that listens on 127.0.0.1 alone does not answer
 * there. Said at provision, naming the address, instead of as a build or a clone that hangs. Linux
 * only (Docker Desktop's machine name is not the bridge); skipped when the bridge has no address.
 */
function loopbackProxyCheck(
  port: number,
  engine: ContainerEngineId | undefined,
): string {
  return `if [ "$(uname -s)" = Linux ]; then
  BRIDGE_IP=$(${defaultGatewayProbe(engine)})
  if [ -n "$BRIDGE_IP" ] && ! ( exec 3<>"/dev/tcp/$BRIDGE_IP/${port}" ) 2>/dev/null; then
    echo "::error::the machine's proxy listens on this machine's loopback (port ${port}) and nothing answers at $BRIDGE_IP:${port}, the address a container dials it at: make the proxy listen on that address too (a container cannot reach 127.0.0.1 of the machine)" >&2
    exit 1
  fi
fi
`;
}

/**
 * Writes the machine's egress files on the host: the proxy's variables (0600) and a copy of the
 * CA, each replaced only when it changed (compose recreates a container whose `env_file` changed).
 * Nothing is removed: another pod's compose file may still name them.
 */
export function machineEgressScript(
  e: ProvisionMachineEgress | undefined,
): string {
  if (!e) return "";
  const q = shellQuote;
  const { paths } = e;
  const parts = [
    `# The machine's egress (pod/egress.ts): its proxy's variables and a copy of its CA.
mkdir -p ${q(paths.dir)}
chmod 0755 ${q(paths.dir)}
`,
  ];
  if (e.env !== undefined)
    parts.push(`(
umask 077
${heredoc(`${paths.env}.tmp`, e.env, "0600")}if cmp -s ${q(`${paths.env}.tmp`)} ${q(paths.env)}; then rm -f ${q(`${paths.env}.tmp`)}; else mv -f ${q(`${paths.env}.tmp`)} ${q(paths.env)}; fi
)
`);
  if (e.loopbackProxyPort !== undefined)
    parts.push(loopbackProxyCheck(e.loopbackProxyPort, e.engine));
  if (e.caSource !== undefined)
    parts.push(`[ -f ${q(e.caSource)} ] || { echo "::error::the machine's CA file ${dq(e.caSource)} is not on the host (egress.caFile, or SSL_CERT_FILE where the engine runs on it)" >&2; exit 1; }
install -m 0644 -- ${q(e.caSource)} ${q(`${paths.ca}.tmp`)}
if cmp -s ${q(`${paths.ca}.tmp`)} ${q(paths.ca)}; then rm -f ${q(`${paths.ca}.tmp`)}; else mv -f ${q(`${paths.ca}.tmp`)} ${q(paths.ca)}; fi
`);
  return parts.join("");
}
