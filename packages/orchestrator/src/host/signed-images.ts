import { hostImageSigner } from "../replica/replica.ts";
import type { HostSpec } from "../schema/host.ts";
import { parseImageSigner } from "../schema/refs.ts";
import { isMachineImage, registryHost } from "../schema/safe.ts";
import { shellQuote } from "./shell.ts";
import type { SshRunner, SshTarget } from "../transport/ssh.ts";

/**
 * A host runs an image from a registry only when its digest carries a Sigstore keyless signature from
 * the image pipeline that built it: the HQ's own `images.yml` (rendered by the standard), which signs
 * each multi-arch image with the workflow's GitHub OIDC identity (cosign, no key to keep). The host
 * checks it itself, before the image is used:
 *
 *   - the image is pulled by its tag, and the digest the registry served is read from the pull;
 *   - `cosign verify` runs on that digest, from the cosign image pinned below (by digest, from the
 *     registry the HQ's images already come from, so a host needs no second registry and installs
 *     nothing);
 *   - a pod's compose file then names the image by that digest (`ref@sha256:…`), so what runs is what
 *     was verified; the gateway's rollout runs the image it pulled and verified (its `up` never pulls).
 *
 * The certificate identity is the signer's `images.yml` on ONE branch of that repository (the host
 * spec's `image.signedBy`, `owner/name@branch`), and the issuer GitHub's
 * (`token.actions.githubusercontent.com`): an unsigned image, or one signed by any other workflow, any
 * other repository or any other branch, is refused, and nothing on the host changes. The branch is in
 * the identity because the pipeline's own "default branch only" guard is an `if:` in a file that
 * anyone with write access can edit on their own branch: that run signs as THAT branch, and so fails
 * here. (No trigger is pinned besides: a pull request runs on `refs/pull/…`, never on a branch ref,
 * and the pipeline's own job refuses it.) Images built on the
 * machine itself (`localhost/…`, `hq host images`) are never pulled and are not checked.
 *
 * Sigstore's trusted root (the Fulcio and Rekor keys) comes from Sigstore's TUF repository,
 * `tuf-repo-cdn.sigstore.dev`, which `hq egress hosts` lists.
 */

/** cosign, pinned by digest (the multi-platform index of the release; amd64 and arm64). */
export const COSIGN_IMAGE =
  "ghcr.io/sigstore/cosign/cosign:v3.1.7@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d";

/** The OIDC issuer of a GitHub Actions run: the only one a host accepts a signature from. */
export const SIGNATURE_ISSUER = "https://token.actions.githubusercontent.com";

/** The workflow, in the signer's repository, whose run signs the images (rendered by the standard). */
const SIGNING_WORKFLOW = ".github/workflows/images.yml";

/** The hosts a signature check reaches beyond the image's own registry: Sigstore's trusted root. */
export const SIGNATURE_EGRESS_HOSTS: Readonly<Record<string, string>> = {
  "tuf-repo-cdn.sigstore.dev":
    "Sigstore's trusted root (TUF), which a host's signature check of a registry image reads",
};

/**
 * The certificate identity a signature must carry: the signer's `images.yml` on the signer's one
 * branch, from `owner/name@branch`. A Go regular expression (cosign's), anchored at both ends and
 * the names of the repository and the workflow case-insensitive as GitHub's are.
 */
export function signerIdentityPattern(signer: string): string {
  const parsed = parseImageSigner(signer);
  if (!parsed)
    throw new Error(
      `\`${signer}\` is not a signer (a GitHub repository and the branch its image pipeline runs on: \`owner/name@branch\`)`,
    );
  const quote = (s: string) => s.replace(/[.\\+*?()[\]{}|^$]/g, "\\$&");
  // The repository's and the workflow's names are case-insensitive on GitHub; a branch's is not.
  return `^(?i:https://github\\.com/${quote(parsed.repository)}/${quote(SIGNING_WORKFLOW)})@refs/heads/${quote(parsed.branch)}$`;
}

/**
 * `hq_signed_image <ref> <signer> <identity>`: pull `ref` by its tag, read the digest the registry
 * served from the pull, verify the signature on that digest and print `<ref>@<digest>`. A pull or a check that fails
 * prints why (no credential, no token, no value) and returns non-zero; the caller decides what that
 * stops. cosign runs read-only, on the host's network (a proxy on loopback stays reachable), with the
 * Docker login of the run and the host's proxy and CA file when the host names them.
 */
export const SIGNED_IMAGE_FUNCTION = `hq_signed_image() {
  local ref="$1" signer="$2" identity="$3" name last digest cfg out
  local -a mounts=()
  if ! out="$(docker pull "$ref" 2>&1)"; then
    echo "::error::could not pull $ref: $(printf '%s' "$out" | grep -v '^$' | tail -n 1)" >&2
    return 1
  fi
  # The digest the registry served for the tag, as the pull reports it: the one to check and to run.
  digest="$(printf '%s\\n' "$out" | sed -n 's/^Digest: \\(sha256:[0-9a-f]\\{64\\}\\)$/\\1/p' | tail -n 1)"
  if [ -z "$digest" ]; then
    echo "::error::the pull of $ref reported no digest, so its signature cannot be checked" >&2
    return 1
  fi
  name="\${ref%@*}"
  last="\${name##*/}"
  case "$last" in *:*) name="\${name%:*}" ;; esac
  cfg="\${DOCKER_CONFIG:-\${HOME:-/root}/.docker}"
  if [ -f "$cfg/config.json" ]; then
    mounts+=(-v "$cfg/config.json:/etc/hq-docker/config.json:ro" -e DOCKER_CONFIG=/etc/hq-docker)
  fi
  if [ -n "\${SSL_CERT_FILE:-}" ] && [ -f "$SSL_CERT_FILE" ]; then
    mounts+=(-v "$SSL_CERT_FILE:/etc/hq-ca.pem:ro" -e SSL_CERT_FILE=/etc/hq-ca.pem)
  fi
  # The checker itself, pulled first (by its digest) when the host does not hold it: a checker that
  # cannot be pulled is not a missing signature, and the refusal says which of the two it was.
  if ! docker image inspect ${COSIGN_IMAGE} >/dev/null 2>&1 \\
      && ! out="$(docker pull ${COSIGN_IMAGE} 2>&1)"; then
    echo "::error::could not pull the signature checker ${COSIGN_IMAGE}, so $ref is not checked and this host does not run it: $(printf '%s' "$out" | grep -v '^$' | tail -n 1)" >&2
    return 1
  fi
  if ! out="$(docker run --rm --network host --read-only --tmpfs /tmp --user 0:0 \\
      -e HOME=/tmp -e TUF_ROOT=/tmp/sigstore \\
      -e HTTPS_PROXY -e https_proxy -e HTTP_PROXY -e http_proxy -e NO_PROXY -e no_proxy \\
      \${mounts[@]+"\${mounts[@]}"} ${COSIGN_IMAGE} verify \\
      --certificate-oidc-issuer ${SIGNATURE_ISSUER} \\
      --certificate-identity-regexp "$identity" \\
      "$name@$digest" 2>&1 >/dev/null)"; then
    echo "::error::$ref ($digest) carries no signature from $signer's image pipeline ($identity), so this host does not run it: $(printf '%s' "$out" | grep -v '^$' | tail -n 1)" >&2
    return 1
  fi
  echo "verified $ref $digest (signed by $signer)" >&2
  printf '%s@%s\\n' "\${ref%@*}" "$digest"
}
`;

/** One call of the function, as a line of a script: the signer and its identity are the host's. */
export function signedImageCall(ref: string, signer: string): string {
  return `hq_signed_image ${shellQuote(ref)} ${shellQuote(signer)} ${shellQuote(signerIdentityPattern(signer))}`;
}

/** A registry login for the pull and the check, held in a throwaway Docker config for the script. */
export interface SignedImageLogin {
  host: string;
  user: string;
  token: string;
}

const MARK = "hq-signed-image ";

/**
 * The script that pulls and checks `refs` on the host and prints one `hq-signed-image <ref>@<digest>`
 * line each. A login goes into a throwaway `DOCKER_CONFIG`, over stdin, and is removed on exit.
 */
export function renderSignedImagesScript(
  refs: readonly string[],
  signer: string,
  login?: SignedImageLogin,
): string {
  const auth = login
    ? `DOCKER_CONFIG=$(mktemp -d)
export DOCKER_CONFIG
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
printf '%s' ${shellQuote(login.token)} | docker login ${shellQuote(login.host)} -u ${shellQuote(login.user)} --password-stdin >/dev/null
`
    : "";
  return `set -euo pipefail
${SIGNED_IMAGE_FUNCTION}${auth}${refs
    // An assignment, so a refusal stops the script (\`set -e\` does not see a failed substitution
    // inside another command's arguments).
    .map(
      (r) =>
        `pinned=$(${signedImageCall(r, signer)})\nprintf '${MARK}%s\\n' "$pinned"`,
    )
    .join("\n")}
`;
}

/** The `<ref>@<digest>` lines of the script's output, by the ref they were asked for. */
export function parseSignedImages(
  refs: readonly string[],
  out: string,
): Map<string, string> {
  const got = new Map<string, string>();
  for (const line of out.split("\n")) {
    if (!line.startsWith(MARK)) continue;
    const pinned = line.slice(MARK.length).trim();
    const at = pinned.lastIndexOf("@sha256:");
    if (at < 0 || !/^@sha256:[0-9a-f]{64}$/.test(pinned.slice(at))) continue;
    got.set(pinned.slice(0, at), pinned);
  }
  for (const r of refs)
    if (!got.has(r))
      throw new Error(`the host's signature check printed no digest for ${r}`);
  return got;
}

/**
 * Pull and check, on the host, each of `refs` that comes from a registry, and return every ref as it
 * is to be run: `<ref>@<digest>` for a registry image, the ref itself for one built on the machine.
 * A refusal rejects with the host's own reason, before anything of the caller's is written.
 */
export async function resolveSignedImages(
  spec: Pick<HostSpec, "image">,
  refs: readonly string[],
  run: { ssh: SshRunner; target: SshTarget; log?: (line: string) => void },
  login?: SignedImageLogin,
): Promise<Map<string, string>> {
  const pulled = [...new Set(refs.filter((r) => !isMachineImage(r)))];
  const out = new Map(refs.map((r) => [r, r] as const));
  if (pulled.length === 0) return out;
  if (login && pulled.some((r) => registryHost(r) !== login.host))
    throw new Error(
      `the registry login is for ${login.host}, and an image to check is not on it`,
    );
  const signer = hostImageSigner(spec);
  const text = await run.ssh.run(
    run.target,
    renderSignedImagesScript(pulled, signer, login),
    run.log ? { log: run.log } : undefined,
  );
  for (const [ref, pinned] of parseSignedImages(pulled, text))
    out.set(ref, pinned);
  return out;
}
