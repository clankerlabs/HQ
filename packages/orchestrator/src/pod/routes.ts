import type { ContainerPlan } from "../plan/plan.ts";
import type { ResolvedManifest, ResolvedPort } from "../schema/resolved.ts";
import type { PodRoute, RouteAuth } from "./model.ts";

/**
 * Who may reach a port's public hostname: the declared `auth`, else `none`
 * for the port `services.s3.public` names (a presigned URL is its own
 * authorisation, and the browsers and sandboxes that carry one have no
 * cookie), else `github`.
 */
export function portAuth(
  manifest: Pick<ResolvedManifest, "services">,
  port: Pick<ResolvedPort, "name" | "auth">,
): RouteAuth {
  if (port.auth) return port.auth;
  return manifest.services.s3?.public === port.name ? "none" : "github";
}

/** A route before it is placed on a container of the model. */
export type PortRoute = Omit<PodRoute, "container">;

/**
 * The routes of one dev container, in the order its ports are declared: the default port on the
 * apex, a path-routed port on some paths of the apex, a public port on its own hostname. A port
 * that is none of these is reachable over the private network only and has no route.
 */
export function portRoutes(
  manifest: Pick<ResolvedManifest, "ports" | "services">,
  plan: Pick<ContainerPlan, "hostname" | "portHostnames">,
): PortRoute[] {
  const out: PortRoute[] = [];
  for (const p of manifest.ports) {
    const base = {
      name: p.name,
      port: p.port,
      auth: portAuth(manifest, p),
    };
    if (p.default)
      out.push({ ...base, hostname: plan.hostname, match: { kind: "apex" } });
    else if (p.pathRouted)
      out.push({
        ...base,
        hostname: plan.hostname,
        match: {
          kind: "paths",
          prefixes: p.pathPrefixes ?? [],
          regexps: p.pathRegexps ?? [],
        },
      });
    else if (p.public) {
      const h = plan.portHostnames[p.name];
      if (!h) throw new Error(`no hostname rendered for public port ${p.name}`);
      out.push({ ...base, hostname: h, match: { kind: "port" } });
    }
  }
  return out;
}
