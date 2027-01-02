import * as fs from "node:fs";
import * as path from "node:path";
import {
  GATEWAY_SECRETS_PATH,
  TOOLS_CONTAINER,
  TOOLS_PORT,
  gatewaySecretFile,
} from "../schema/gateway-config.ts";
import type { HostSpec } from "../schema/host.ts";
import { webOrigin } from "../schema/origin.ts";
import { shellQuote } from "./shell.ts";

/**
 * The tools server of a host (`gateway.tools`): one container beside the gateway, which is its sign-in
 * (`apps/gateway/src/tools/sign-in.ts`). It is an integration like any other to the rest of HQ
 * (docs/integrations.md); what is special about it is only that the host runs it.
 *
 * IT IS PART OF WHAT THE GATEWAY'S FILES DECLARE: two services of the gateway's Compose file and one
 * router of its route file. So it starts, changes and goes with them, and a host spec without the block
 * leaves nothing to clean up. What must happen in an order happens at its door
 * (`apps/gateway/src/server/tools-door.ts`): it starts once the sign-in answers at its PUBLIC address, on data
 * that was copied first when its version moved. The converge only waits for it (`renderToolsSection`).
 *
 * The router leaves out the two routes no person uses: the first-time setup and the password sign-in, which
 * the gateway asks for over the containers' own network. Everyone else signs in through the gateway.
 *
 * A second router (`tools-links`) sends on the two pages of the server that people are handed a link to, an
 * agent's request and an account to connect: the gateway's `/tools/open` takes them to the app's own screens
 * (`apps/gateway/src/tools/session.ts`).
 */

export const TOOLS_DOOR_CONTAINER = `${TOOLS_CONTAINER}-door`;
/** What a gateway with a tools server runs: all of them, or the files are applied again. */
export const TOOLS_CONTAINERS = [TOOLS_CONTAINER, TOOLS_DOOR_CONTAINER];

export function readToolsCompose(root: string): string {
  return fs.readFileSync(
    path.join(
      root,
      "packages",
      "orchestrator",
      "host",
      "docker-compose.tools.yml",
    ),
    "utf8",
  );
}

/** A top-level block of a Compose file of this folder: its lines, without the key. */
function block(text: string, key: string, file: string): string {
  const found = new RegExp(`^${key}:\\n((?:(?: .*)?\\n)+)`, "m").exec(text);
  if (!found)
    throw new Error(
      `packages/orchestrator/host/${file} has no \`${key}:\` block`,
    );
  return found[1]!.replace(/\n+$/, "\n");
}

/** The gateway's Compose file with the `keys` blocks of another file of this folder added to its own. */
export function mergedCompose(
  gateway: string,
  added: string,
  file: string,
  keys: readonly string[],
): string {
  let out = gateway;
  for (const key of keys) {
    const own = block(out, key, "docker-compose.gateway.yml");
    out = out.replace(
      `${key}:\n${own}`,
      () => `${key}:\n${own}${block(added, key, file)}`,
    );
  }
  return out;
}

/** The gateway's Compose file with the tools server's two services and its volumes in it. */
export function withToolsServices(
  spec: HostSpec,
  gateway: string,
  template: string,
): string {
  const tools = spec.gateway?.tools;
  if (!tools) return gateway;
  const image = /^ {4}image: (\S+)$/m.exec(gateway)?.[1];
  const secret = gatewaySecretFile("GATEWAY_TOOLS_SECRET");
  if (!image || !gateway.includes(`${GATEWAY_SECRETS_PATH}/${secret}`))
    throw new Error(
      "the gateway's Compose file names no image, or not the secret it shares with the tools server",
    );
  let text = template;
  for (const [marker, value] of Object.entries({
    "@@TOOLS_IMAGE@@": tools.image,
    "@@GATEWAY_IMAGE@@": image,
    "@@TOOLS_CONTAINER@@": TOOLS_CONTAINER,
    "@@TOOLS_ORIGIN@@": webOrigin(spec, tools.host),
    "@@TOOLS_DISCOVERY@@": `${webOrigin(spec, spec.gateway!.host)}/sign-in/.well-known/openid-configuration`,
    "@@TOOLS_CALLBACK@@": `${webOrigin(spec, spec.gateway!.host)}/tools/callback`,
    "@@TOOLS_CLIENT_ID@@": tools.host,
    "@@GATEWAY_HOST@@": spec.gateway!.host,
  })) {
    if (!text.includes(marker))
      throw new Error(
        `packages/orchestrator/host/docker-compose.tools.yml has no ${marker} marker to substitute`,
      );
    text = text.split(marker).join(value);
  }
  return mergedCompose(gateway, text, "docker-compose.tools.yml", [
    "services",
    "volumes",
  ]);
}

const RULE_REST =
  "&& !PathPrefix(`/api/auth/self-host/setup`) && !PathPrefix(`/api/auth/sign-in/email`)";

const LINKS =
  "(PathPrefix(`/mcp/approve/`) || PathRegexp(`^/org/[^/]+/connections/[^/]+$`))";

/** The gateway's route file with the tools server's routers and service in it, before the ingress is attached. */
export function withToolsRoute(spec: HostSpec, route: string): string {
  const tools = spec.gateway?.tools;
  if (!tools) return route;
  const middlewares = "\n  middlewares:\n";
  const services = "\n  services:\n";
  if (!route.includes(middlewares) || !route.includes(services))
    throw new Error(
      "packages/orchestrator/host/traefik.gateway.yml has no middlewares or services to add the tools server to",
    );
  const open = `${webOrigin(spec, spec.gateway!.host)}/tools/open`;
  return route
    .replace(
      middlewares,
      () => `
    tools:
      rule: "Host(\`${tools.host}\`) ${RULE_REST}"
      entryPoints:
        - web
      middlewares:
        - gateway-hsts
      service: tools-svc
    tools-links:
      rule: "Host(\`${tools.host}\`) && ${LINKS}"
      priority: 1000
      entryPoints:
        - web
      middlewares:
        - gateway-hsts
        - tools-open
      service: tools-svc${middlewares}    tools-open:
      redirectRegex:
        regex: "^https?://[^/]+(/.*)$"
        replacement: "${open}$\{1}"
`,
    )
    .replace(
      services,
      () => `${services}    tools-svc:
      loadBalancer:
        passHostHeader: true
        servers:
          - url: "http://${TOOLS_CONTAINER}:${TOOLS_PORT}"
`,
    );
}

/** Reads, before the route file is written again, the name the last converge routed to a tools server. */
export const TOOLS_NAME_BEFORE = `TOOLS_WAS=$(sed -n 's/^ *rule: "Host(.\\([a-z0-9.-]*\\).) ${RULE_REST.replace(/[`/]/g, ".")}"$/\\1/p' "$DIR/dynamic/gateway.yml" 2>/dev/null | head -n 1 || true)
`;

/** Says that name when it is not this converge's: the engine takes its public record back. */
export const toolsNameGone = (spec: HostSpec): string =>
  `if [ -n "$TOOLS_WAS" ] && [ "$TOOLS_WAS" != "${spec.gateway?.tools?.host ?? ""}" ]; then echo "tools-name-gone=$TOOLS_WAS"; fi
`;
export const goneToolsName = (output: string): string | undefined =>
  /^tools-name-gone=([a-z0-9.-]+)$/m.exec(output)?.[1];

/** Lines that wait until the tools server has the gateway as its sign-in, and set `variable` to yes or no. */
export function waitForToolsScript(variable: string): string {
  // Asked from the gateway's container, which is on the server's network and has Node.
  const state = `fetch('http://${TOOLS_CONTAINER}:${TOOLS_PORT}/api/auth/self-host/config',{signal:AbortSignal.timeout(20000)}).then((r)=>r.json()).then((s)=>process.exit(s.sso===true?0:1),()=>process.exit(1))`;
  return `${variable}=no
for _ in $(seq 1 100); do
  if docker exec gateway node -e ${shellQuote(state)} 2>/dev/null </dev/null; then
    ${variable}=yes
    break
  fi
  sleep 3
done
`;
}

/** After the gateway is routed: the tools server has it as its sign-in and has its administrator, or the converge says why not. */
export function renderToolsSection(spec: HostSpec): string {
  const tools = spec.gateway?.tools;
  if (!tools) return "";
  return `
# ── tools server: ${tools.host} ───────────────────────────────────────────────
# Its door (container ${TOOLS_DOOR_CONTAINER}) lets it start once the gateway's sign-in answers at its public
# name; the first start of a version takes a minute or two.
${waitForToolsScript("TOOLS_READY")}if [ "$TOOLS_READY" != yes ] || ! TOOLS_ADMIN=$(docker exec gateway gateway-server tools-setup); then
  echo "::error::the tools server (${tools.host}) is not ready; the gateway is, and serves without it. What its door and the server said:" >&2
  docker logs --tail 10 ${TOOLS_DOOR_CONTAINER} 2>&1 || true
  docker logs --tail 40 ${TOOLS_CONTAINER} 2>&1 || true
  docker exec ${TOOLS_DOOR_CONTAINER} ls -lan /tools-data 2>&1 | head -n 20 || true
  exit 1
fi
echo "tools server: ready (${tools.host}), its administrator is $TOOLS_ADMIN"
`;
}
