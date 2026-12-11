/**
 * The ONE placeholder grammar for every templated string in a manifest —
 * hostnames, `env.templated` values, `coordination.actorLabel`,
 * `access.tailscale.hostname`. A second ad-hoc `${VAR}` layer is how an
 * entrypoint script and a compose file end up disagreeing about which
 * variables exist (the keyset diff test guards that). Here the set is closed, checked at validate time, and
 * rendered by exactly one function.
 *
 *   {user}         the developer's GitHub login (the identity that authorised the provision)
 *   {repo}         `repo.name`
 *   {zone}         the DNS zone the container's hostnames live under
 *   {hostname}     the rendered `hostnames.default`
 *   {port}         inside `hostnames.port` ONLY: the port's `name`
 *   {port:NAME}    the rendered hostname of the port called NAME
 *   {host:accountId} the host's Cloudflare account id (non-secret; ingress.accountId)
 */

const PLACEHOLDER = /\{([a-z]+)(?::([A-Za-z0-9_-]+))?\}/g;

export interface PlaceholderRef {
  /** `user`, `port`, `host`, … */
  kind: string;
  /** The `:NAME` argument, when present. */
  arg?: string;
  /** The raw `{…}` token, for error messages. */
  raw: string;
}

/** Every `{…}` token in a template, in order of appearance. */
export function placeholdersIn(template: string): PlaceholderRef[] {
  const out: PlaceholderRef[] = [];
  for (const m of template.matchAll(PLACEHOLDER)) {
    const ref: PlaceholderRef = { kind: m[1]!, raw: m[0] };
    if (m[2] !== undefined) ref.arg = m[2];
    out.push(ref);
  }
  return out;
}

export interface PlaceholderContext {
  /** Names of declared ports, for `{port:NAME}`. */
  portNames: ReadonlySet<string>;
  /** Whether a bare `{port}` is legal here (only inside `hostnames.port`). */
  allowBarePort: boolean;
  /** Whether `{hostname}` is legal here (not inside `hostnames.default` itself). */
  allowHostname: boolean;
}

/**
 * Names every placeholder the template uses that the context cannot supply.
 * Empty means the template will render. This is the validate-time check; a
 * template with an unknown placeholder would reach the container as the
 * literal text `{typo}` in an env var and fail somewhere unrelated.
 */
export function unresolvablePlaceholders(
  template: string,
  ctx: PlaceholderContext,
): string[] {
  const bad: string[] = [];
  for (const p of placeholdersIn(template)) {
    switch (p.kind) {
      case "user":
      case "repo":
      case "zone":
        if (p.arg !== undefined) bad.push(p.raw);
        break;
      case "hostname":
        if (p.arg !== undefined || !ctx.allowHostname) bad.push(p.raw);
        break;
      case "port":
        if (p.arg === undefined) {
          if (!ctx.allowBarePort) bad.push(p.raw);
        } else if (!ctx.portNames.has(p.arg)) {
          bad.push(p.raw);
        }
        break;
      case "host":
        if (p.arg !== "accountId") bad.push(p.raw);
        break;
      default:
        bad.push(p.raw);
    }
  }
  return bad;
}

export interface RenderValues {
  user: string;
  repo: string;
  zone: string;
  hostname?: string;
  /** Bare `{port}` → this port name. */
  port?: string;
  /** `{port:NAME}` → rendered hostname. */
  portHostnames?: Readonly<Record<string, string>>;
  hostAccountId?: string;
}

/**
 * Renders a template. Throws on a placeholder the values cannot supply —
 * callers are expected to have run `unresolvablePlaceholders` first, so a
 * throw here is a programming error, not user input.
 */
export function renderTemplate(template: string, v: RenderValues): string {
  return template.replace(PLACEHOLDER, (raw, kind: string, arg?: string) => {
    switch (kind) {
      case "user":
        return v.user;
      case "repo":
        return v.repo;
      case "zone":
        return v.zone;
      case "hostname":
        if (v.hostname === undefined)
          throw new Error(`cannot render ${raw}: no hostname in scope`);
        return v.hostname;
      case "port": {
        if (arg === undefined) {
          if (v.port === undefined)
            throw new Error(
              `cannot render ${raw}: bare {port} outside hostnames.port`,
            );
          return v.port;
        }
        const h = v.portHostnames?.[arg];
        if (h === undefined)
          throw new Error(`cannot render ${raw}: no port named ${arg}`);
        return h;
      }
      case "host":
        if (arg === "accountId") {
          if (v.hostAccountId === undefined)
            throw new Error(`cannot render ${raw}: host has no accountId`);
          return v.hostAccountId;
        }
        throw new Error(`cannot render ${raw}`);
      default:
        throw new Error(`cannot render ${raw}`);
    }
  });
}

/**
 * How many DNS labels a hostname template puts UNDER its zone. `dev-{user}.{zone}`
 * is 1; `{a}.{b}.{zone}` is 2. Cloudflare's free Universal SSL covers exactly
 * one label under the zone (`*.example.com`); anything deeper needs an
 * Advanced Certificate, which is a paid, per-zone order — so the manifest has
 * to opt in (`hostnames.advancedCertificate: true`) rather than discover it as
 * a 526 on first visit. The plan phrases this as "≥3-label hostnames" with
 * the zone counted as one label.
 */
export function labelsUnderZone(template: string): number {
  const stripped = template.endsWith(".{zone}")
    ? template.slice(0, -".{zone}".length)
    : template;
  if (stripped === "" || stripped === "{zone}") return 0;
  return stripped.split(".").length;
}
