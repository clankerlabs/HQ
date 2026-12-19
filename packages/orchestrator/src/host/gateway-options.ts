import * as fs from "node:fs";
import * as path from "node:path";
import { fetchTextVia } from "../container/fleet-sync.js";
import { FLEET_FILE, resolveFleetFile } from "../fleet/fleet-file.js";
import { parseFleetText } from "../fleet/read.js";
import type { HostSpec } from "../schema/host.js";
import { readGatewayConnect } from "./connect.js";
import type { HostEngineDeps, HostVerbOptions } from "./engine.js";

/**
 * What a host with a `gateway:` block reads from the fleet before it is brought up or converged: the
 * repositories whose pushers it admits, and the connect-capable servers its dev-container files
 * name. `host up`, `host converge` and `host move` (the target's gateway) all read it the same way.
 */
export type GatewayOptionsResult =
  | { ok: true; options: Pick<HostVerbOptions, "fleet" | "connect"> }
  | {
      ok: false;
      /** The exit code the verb answers with: 2 for a fleet file that is not there, 1 for one that does not read. */
      code: 1 | 2;
      errors: string[];
    };

export async function readGatewayOptions(
  spec: HostSpec,
  deps: HostEngineDeps,
  fleetFlag: string | undefined,
  warn: (line: string) => void,
): Promise<GatewayOptionsResult> {
  // A host with no gateway of its own reads nothing from the fleet here.
  if (!spec.gateway || spec.gateway.remote) return { ok: true, options: {} };
  // Its repository list is read offline (no ref resolved); the ONE
  // online read is each enabled entry's dev-container file, for the
  // connect-capable MCP servers the gateway is the OAuth client of
  // (host/connect.ts) — a file that does not resolve is a warning (that
  // member's problem), a file that cannot be read stops the verb.
  const fleetPath = path.resolve(resolveFleetFile(fleetFlag));
  if (!fs.existsSync(fleetPath))
    return {
      ok: false,
      code: 2,
      errors: [
        `host ${spec.id} has a \`gateway:\` block, which admits people by push access to the fleet's repositories, and ${fleetPath} does not exist — pass --fleet <${FLEET_FILE}>`,
      ],
    };
  const parsed = parseFleetText(fs.readFileSync(fleetPath, "utf8"), fleetPath);
  if (!parsed.fleet) return { ok: false, code: 1, errors: parsed.errors };
  const read = await readGatewayConnect(parsed.fleet, {
    baseDir: path.dirname(fleetPath),
    label: fleetPath,
    host: { spec, source: `hosts/${spec.id}.yml` },
    resolvers: { env: deps.env, fetchText: fetchTextVia(deps.fetch) },
  });
  for (const w of read.warnings) warn(w);
  if (read.errors.length) return { ok: false, code: 1, errors: read.errors };
  return { ok: true, options: { fleet: read.fleet, connect: read.connect } };
}
