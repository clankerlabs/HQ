import { z } from "zod";

/**
 * Primitives shared by the manifest (`factory.ts`) and the host spec
 * (`host.ts`). They live apart from both so that neither file imports the
 * other: the manifest is owned by the ADOPTING repo and the host spec by the
 * HOST OWNER, and a caller repo that carries only `factory.yml` +
 * `hosts/acme.yml` must validate with no file from the engine repository's `hosts/`.
 * Cross-checks between the two happen in
 * `validate.ts`, never inside either schema.
 */

/**
 * A reference INTO the host's secrets provider: `secret:NAME`.
 *
 * This is the only shape a credential can take in either file. A literal
 * value would be a committed secret, even an encrypted one (a `secure:` blob
 * in a stack file). The
 * name is validated as an identifier so it can be used verbatim as a Pulumi
 * config key, an ESC key and a `FACTORY_SECRETS` JSON key.
 */
export const SECRET_REF_PATTERN = /^secret:[A-Za-z_][A-Za-z0-9_]*$/;
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SecretRef = z
  .string()
  .regex(
    SECRET_REF_PATTERN,
    "must be `secret:NAME` (a name in the host's secrets provider, never a value)",
  )
  .describe(
    "Reference to a named secret in the host's secrets provider, `secret:NAME`. Never a literal value.",
  );

/** The secret NAME behind a `secret:NAME` reference. */
export function secretName(ref: string): string {
  return ref.slice("secret:".length);
}

/**
 * What ssh is given as `user@host`. Neither may start with `-`: ssh reads such a word as an
 * option (`-oProxyCommand=...`), and both come from a file a person edits.
 */
export const SSH_LOGIN_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
export const SSH_ADDRESS_PATTERN = /^[A-Za-z0-9:][A-Za-z0-9.:%-]*$/;

/**
 * An environment-variable NAME. Upper-case with digits and underscores, the
 * portable subset every shell, compose file and `.env` reader agrees on. A
 * lower-case key is not merely unconventional: `docker compose` interpolation
 * and `set -a; source .env` treat it differently, and the symptom is a
 * variable that is set in one process and empty in the next.
 */
export const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
export const EnvName = z
  .string()
  .regex(ENV_NAME_PATTERN, "environment variable names are UPPER_SNAKE_CASE");

/**
 * A DNS label as a template — the pieces between dots in a hostname
 * template such as `dev-{user}` or `{port}-dev-{user}`. Placeholders are
 * allowed; anything else must be a legal label character. Upper-case is
 * rejected rather than lower-cased: Cloudflare stores records lower-cased, so
 * a template that renders `Dev-Alice` would create `dev-alice` and then fail
 * to find its own record on the next reconcile.
 */
const HOSTNAME_TEMPLATE_PATTERN =
  /^(\{[a-z]+\}|[a-z0-9-])+(\.(\{[a-z]+\}|[a-z0-9-])+)*$/;
export const HostnameTemplate = z
  .string()
  .regex(
    HOSTNAME_TEMPLATE_PATTERN,
    "hostname templates are lower-case DNS labels with `{placeholder}`s, dot-separated",
  );

/** A DNS zone name: at least two labels, lower-case, no trailing dot. */
/**
 * The zone of a host that is this machine: every name under it is the loopback (RFC 6761), so it needs no
 * record and no account. Inside a container it is that container's own loopback, so a pod reaches the
 * gateway by another name (`podGatewayOrigin`), and Node's resolver knows `localhost` alone, so the engine
 * sends such a name to 127.0.0.1 itself (`engineFetch`).
 */
export const LOOPBACK_ZONE = "localhost";

const ZONE_PATTERN = /^(?:localhost|[a-z0-9-]+(\.[a-z0-9-]+)+)$/;
export const Zone = z
  .string()
  .regex(
    ZONE_PATTERN,
    "a DNS zone such as `example.com`, or `localhost` on a host that is this machine",
  );

/** A GitHub login: 1–39 alphanumerics/hyphens, no leading/trailing hyphen. */
export const GITHUB_LOGIN_PATTERN =
  /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
export const GithubLogin = z
  .string()
  .regex(GITHUB_LOGIN_PATTERN, "a GitHub login");

/** `owner/name` — a GitHub repository slug. */
export const GITHUB_REPO_PATTERN =
  /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?\/[A-Za-z0-9_.-]+$/;
/**
 * `owner/name@branch`: the repository AND the branch whose image pipeline signs a host's images. The branch
 * is part of the identity a host checks, so it is never implied: a workflow file edited on any other branch
 * of the same repository signs under that branch's name and is refused.
 */
export const IMAGE_SIGNER_PATTERN =
  /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?\/[A-Za-z0-9_.-]+)@([A-Za-z0-9_][A-Za-z0-9_./-]*)$/;

/** The repository and the branch of an `owner/name@branch` signer, or undefined when it is not one. */
export function parseImageSigner(
  signer: string,
): { repository: string; branch: string } | undefined {
  const m = IMAGE_SIGNER_PATTERN.exec(signer);
  // Groups: 1 the repository (2 inside it is the name's own), 3 the branch.
  if (!m || m[3]!.includes("..")) return undefined;
  return { repository: m[1]!, branch: m[3]! };
}

/**
 * A short identifier used in resource NAMES: host ids, name prefixes, port
 * names, tmux windows. Lower-case so the same value is legal as a Hetzner
 * server name, a Docker compose project, a Traefik router name and a DNS
 * label without per-provider munging.
 */
export const SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
export const Slug = z
  .string()
  .regex(SLUG_PATTERN, "lower-case letters, digits and single hyphens");

/** A TCP port number. */
export const Port = z.int().min(1).max(65535);

/** A URL path beginning with `/`, URL characters only (see `safe.ts`). */
export { UrlPath } from "./safe.ts";

/**
 * `host.ref` — where a host spec lives. Two forms, parsed and resolved by
 * `host-ref.ts`; this is the SHAPE check used by the fleet schema and host
 * resolution, so both refuse the same strings with the same message.
 */
const HOST_REF_PATTERN =
  /^(\.\/[^\s]+\.ya?ml|repo:[^\s@:/]+\/[^\s@:/]+@[^\s:]+:[^\s]+\.ya?ml)$/;
export const HostRef = z
  .string()
  .regex(
    HOST_REF_PATTERN,
    "one of `./hosts/<name>.yml`, `repo:<owner>/<repo>@<ref>:<path>.yml`",
  )
  .describe(
    "Where the host spec is. `./hosts/<name>.yml` (caller repo), `repo:<owner>/<repo>@<ref>:<path>` (a host-owner repo; `FACTORY_GITHUB_TOKEN` if private).",
  );
