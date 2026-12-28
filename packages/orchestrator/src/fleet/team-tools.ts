import { EGRESS_BASELINE_ALLOW } from "../container/egress.js";
import type { HostSpec } from "../schema/host.js";
import { webOrigin } from "../schema/origin.js";
import type { ResolvedManifest } from "../schema/resolved.js";
import type { FleetRepoResolved } from "./read.js";

/** The team's apps as the agents' config names them, and the name their key goes by in a pod. */
const TEAM_TOOLS = "team-tools";
const TEAM_TOOLS_KEY = "TEAM_TOOLS_TOKEN";

/**
 * The agents of every pod of a host that runs a tools server (`gateway.tools`) may use it, and no
 * dev-container file says so: the host already decided it. This is what a file would have to say
 * (docs/integrations.md, "Your agents"), added to a member's manifest as it is read, so the gateway's
 * connect list, the pod's proxy and the agents' config all see one declaration.
 *
 * Nobody's agents have anything until that person connects: the key is each person's own, optional, and
 * only the pod's proxy ever holds it. `elicitation_mode=browser` keeps an approval with the person.
 *
 * Left alone: a member whose proxy is off (the key would be in the pod itself), and one that declares the
 * server, or something under either name, for itself.
 */
export function withTeamTools(
  manifest: ResolvedManifest,
  spec: HostSpec,
): ResolvedManifest {
  const gateway = spec.gateway;
  if (!gateway?.tools) return manifest;
  const { host } = gateway.tools;
  const proxy = manifest.egress?.proxy;
  const declared =
    manifest.agents.http.some(
      (h) => h.name === TEAM_TOOLS || new URL(h.url).hostname === host,
    ) ||
    [...manifest.env.secrets, ...manifest.env.optionalSecrets].includes(
      TEAM_TOOLS_KEY,
    );
  if (declared || proxy?.enabled === false) return manifest;
  return {
    ...manifest,
    env: {
      ...manifest.env,
      optionalSecrets: [...manifest.env.optionalSecrets, TEAM_TOOLS_KEY],
    },
    egress: {
      ...manifest.egress,
      proxy: {
        // A member that declares no proxy has the baseline, which a declared one replaces.
        ...(proxy ?? {
          enabled: true,
          allow: [...EGRESS_BASELINE_ALLOW, gateway.host.toLowerCase()],
        }),
        secrets: [
          ...(proxy?.secrets ?? []),
          {
            name: TEAM_TOOLS_KEY,
            hosts: [host],
            headers: [],
            require: true,
            perDeveloper: true,
          },
        ],
      },
    },
    agents: {
      ...manifest.agents,
      http: [
        ...manifest.agents.http,
        {
          name: TEAM_TOOLS,
          url: `${webOrigin(spec, host)}/mcp?elicitation_mode=browser`,
          bearer: TEAM_TOOLS_KEY,
          connect: { scopes: ["mcp", "offline_access"] },
        },
      ],
    },
  };
}

/**
 * The same of an entry as it was read, with the grant that goes with it: the verbs judge a manifest against
 * its entry's `allow` once more, and what the host added is the host's own to grant, on that one host only.
 * One whose file does not resolve stays what it is.
 */
export function entryWithTeamTools(
  entry: FleetRepoResolved,
  spec: HostSpec,
): FleetRepoResolved {
  const d = entry.devcontainer;
  if (d.status !== "resolved") return entry;
  const manifest = withTeamTools(d.manifest, spec);
  if (manifest === d.manifest) return entry;
  return {
    ...entry,
    allow: {
      ...entry.allow,
      secrets: [...(entry.allow?.secrets ?? []), TEAM_TOOLS_KEY],
      egressSecrets: {
        ...entry.allow?.egressSecrets,
        [TEAM_TOOLS_KEY]: [spec.gateway!.tools!.host],
      },
    },
    devcontainer: { ...d, manifest },
  };
}
