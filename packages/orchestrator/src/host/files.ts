import * as fs from "node:fs";
import * as path from "node:path";
import {
  FLEET_DIR,
  discoverFleetFile,
  isCheckout,
} from "../fleet/fleet-file.ts";
import { readToolsCompose } from "./tools.ts";

/**
 * The files `host converge` delivers: the ONE Traefik definition
 * (`packages/orchestrator/host/traefik.yml` + `packages/orchestrator/host/docker-compose.traefik.yml`) and
 * gateway's three (`packages/orchestrator/host/docker-compose.gateway.yml`,
 * `packages/orchestrator/host/traefik.gateway.yml`, and `packages/orchestrator/host/traefik.app.yml` for a host that
 * serves the web app itself). gateway's files are rendered on the host
 * only when the spec carries a `gateway:` block, but they are
 * always READ, so a checkout missing one fails here rather than
 * mid-converge — halfway through a converge is the worst moment to
 * discover a missing file.
 *
 * They live in the engine's own `packages/orchestrator/host/` and are read at run time so an operator edit ships on the next
 * converge without a rebuild.
 *
 * Two folders are told apart. The engine checkout holds `packages/orchestrator/host/` (`engineRoot`). The
 * HQ folder (`.hq/` of a repository) holds `hosts/<id>.yml` and the fleet file (`factoryRoot`); the engine
 * checkout holds its own, like any other repository.
 */
const OWN_CHECKOUT = path.resolve(import.meta.dirname, "..", "..", "..", "..");

/** The top of the git work tree that holds `dir`, or `dir` itself outside one. */
function workTreeTop(dir: string): string {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (isCheckout(d) || path.dirname(d) === d)
      return isCheckout(d) ? d : path.resolve(dir);
  }
}

/**
 * The HQ folder: where `hosts/<id>.yml` is read and where `init` and `bootstrap` write. `FACTORY_ROOT` names the repository
 * that holds it (the HQ folder is its `.hq/`, and the engine checkout in a workflow); else the `.hq/` folder found from where the verb is run (`discoverFleetFile`); else the `.hq/` folder of the
 * repository the verb is run in, which is where a new HQ goes.
 */
export function factoryRoot(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  if (env.FACTORY_ROOT) return path.join(env.FACTORY_ROOT, FLEET_DIR);
  const found = discoverFleetFile(cwd);
  return fs.existsSync(found)
    ? path.dirname(path.resolve(cwd, found))
    : path.join(workTreeTop(cwd), FLEET_DIR);
}

/**
 * The engine checkout: the folder whose `packages/orchestrator/host/` holds the files a converge delivers.
 * `FACTORY_ROOT` when it holds them too (the composite action exports the engine checkout there), else the
 * checkout this code runs from.
 */
export function engineRoot(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.FACTORY_ROOT;
  if (
    named &&
    fs.existsSync(path.join(named, "packages", "orchestrator", "host"))
  )
    return named;
  return OWN_CHECKOUT;
}

export interface HostFiles {
  traefikYml: string;
  traefikCompose: string;
  /** `packages/orchestrator/host/traefik.direct.yml` + its compose: the variant for `ingress.provider: direct`. */
  traefikDirectYml: string;
  traefikDirectCompose: string;
  gatewayCompose: string;
  gatewayRoute: string;
  /** `packages/orchestrator/host/traefik.gateway.remote.yml`: the route file of a host whose gateway runs elsewhere (`gateway.remote`). */
  gatewayRemoteRoute: string;
  /** `packages/orchestrator/host/traefik.app.yml`: the web app's route, rendered only on a host that serves the app (`gateway.app.serve: host`). */
  appRoute: string;
  /** `packages/orchestrator/host/docker-compose.tools.yml`: the tools server's services (`gateway.tools`), read whether or not the host has one. */
  toolsCompose: string;
  /** `packages/orchestrator/host/docker-compose.check-cache.yml`: the check cache's service (`gateway.checkCache`). */
  checkCacheCompose: string;
}

export function readHostFiles(root: string = engineRoot()): HostFiles {
  const dir = path.join(root, "packages", "orchestrator", "host");
  const read = (name: string) => {
    const p = path.join(dir, name);
    if (!fs.existsSync(p))
      throw new Error(`host file ${p} is missing (FACTORY_ROOT=${root})`);
    return fs.readFileSync(p, "utf8");
  };
  return {
    traefikYml: read("traefik.yml"),
    traefikCompose: read("docker-compose.traefik.yml"),
    traefikDirectYml: read("traefik.direct.yml"),
    traefikDirectCompose: read("docker-compose.traefik.direct.yml"),
    gatewayCompose: read("docker-compose.gateway.yml"),
    gatewayRoute: read("traefik.gateway.yml"),
    gatewayRemoteRoute: read("traefik.gateway.remote.yml"),
    appRoute: read("traefik.app.yml"),
    toolsCompose: readToolsCompose(root),
    checkCacheCompose: read("docker-compose.check-cache.yml"),
  };
}
