import { ENGINE_SOURCES } from "../egress/sources.js";
import { TAILSCALE_MIN_VERSION } from "../tailscale-pin.js";

/**
 * The two apt repositories a host installs from, and the checked key of each.
 *
 * A key downloaded over TLS is only as good as the address it came from, so
 * each repository's signing key is pinned by its fingerprint. The shell below
 * downloads the key, refuses it unless its primary key has the pinned
 * fingerprint, and writes only that key to the keyring apt trusts for that one
 * repository (`signed-by`). A different key, or a file with extra keys, never
 * reaches the keyring. Packages then come from the repository, whose
 * `InRelease` is checked against that key by apt, instead of from a script
 * piped into a root shell.
 *
 * Both first-boot paths use it: the Hetzner and AWS user data
 * (`host/cloud-init.ts`) and the existing server bootstrap
 * (`providers/machine/existing.ts`). Ubuntu 24.04 (noble) is the one
 * supported host image.
 *
 * Each repository's key URL, fingerprint and source line come from the pin file,
 * `images/sources.json` (`server.apt`), the one place a download is named
 * (`tests/image-sources.test.ts`), so `hq egress hosts` lists the hosts this
 * script reaches.
 *
 * Tailscale comes from the STABLE repository, and the host holds a Tailscale that has the
 * hybrid post-quantum key exchange (1.106 or later, `tailscale-pin.ts`): the install stops
 * below it, and so does the converge check (`CHECK_TAILSCALE_VERSION`).
 */

const SERVER_APT = ENGINE_SOURCES.server.apt;

/** Docker Release (CE deb) <docker@docker.com>, the key behind download.docker.com. */
export const DOCKER_APT_KEY_FINGERPRINT = SERVER_APT.docker.fingerprint;

/** Tailscale Inc. (Package repository signing key), the key behind pkgs.tailscale.com. */
export const TAILSCALE_APT_KEY_FINGERPRINT = SERVER_APT.tailscale.fingerprint;

const DOCKER_APT_KEYRING = "/etc/apt/keyrings/docker.gpg";
const TAILSCALE_APT_KEYRING =
  "/usr/share/keyrings/tailscale-archive-keyring.gpg";

/** The packages of Docker's own instructions for Ubuntu (the engine also needs `docker compose`). */
const DOCKER_APT_PACKAGES =
  "docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin";

/**
 * A shell function: `apt_pinned_key URL FINGERPRINT KEYRING`. It stops the
 * script (non-zero exit) when the downloaded key's primary fingerprint is not
 * the one given. Needs `curl` and `gnupg`.
 */
export const APT_PINNED_KEY_FUNCTION = `apt_pinned_key() {
  local url="$1" want="$2" keyring="$3" raw home have
  raw=$(mktemp)
  home=$(mktemp -d)
  curl -fsSL "$url" -o "$raw"
  GNUPGHOME="$home" gpg --batch --quiet --import "$raw"
  have=$(GNUPGHOME="$home" gpg --batch --with-colons --fingerprint --list-keys \\
    | awk -F: '$1=="pub"{p=1;next} $1=="fpr"&&p{print $10;p=0}')
  if ! printf '%s\\n' "$have" | grep -qx "$want"; then
    echo "::error::the key from $url is not the pinned one ($want)" >&2
    GNUPGHOME="$home" gpgconf --kill gpg-agent 2>/dev/null || true
    rm -rf "$raw" "$home"
    return 1
  fi
  install -d -m 0755 "$(dirname "$keyring")"
  GNUPGHOME="$home" gpg --batch --export "$want" > "$keyring"
  chmod 0644 "$keyring"
  GNUPGHOME="$home" gpgconf --kill gpg-agent 2>/dev/null || true
  rm -rf "$raw" "$home"
}`;

/** Docker Engine from Docker's apt repository, its key checked. Starts and enables the service. */
export const INSTALL_DOCKER = `apt_pinned_key ${SERVER_APT.docker.key} ${DOCKER_APT_KEY_FINGERPRINT} ${DOCKER_APT_KEYRING}
echo "deb [arch=$(dpkg --print-architecture) signed-by=${DOCKER_APT_KEYRING}] ${SERVER_APT.docker.source}" \\
  > /etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y -qq ${DOCKER_APT_PACKAGES}
systemctl enable --now docker`;

/**
 * Two shell functions: `tailscale_version` (the installed client's version, empty when there is
 * none) and `version_at_least HAVE MIN` (true when HAVE is MIN or later; an empty HAVE is not).
 */
export const TAILSCALE_VERSION_FUNCTIONS = `tailscale_version() { tailscale version 2>/dev/null | head -n1 || true; }
version_at_least() { [ "$(printf '%s\\n%s\\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }`;

/**
 * Stops the script (non-zero exit) when the installed Tailscale is older than the minimum. It
 * says what to run: the update comes from the same stable repository the install used.
 */
export const CHECK_TAILSCALE_VERSION = `${TAILSCALE_VERSION_FUNCTIONS}
TS_HAVE=$(tailscale_version)
if ! version_at_least "$TS_HAVE" ${TAILSCALE_MIN_VERSION}; then
  echo "::error::the host's Tailscale (\${TS_HAVE:-not installed}) is older than ${TAILSCALE_MIN_VERSION}: this host needs the hybrid post-quantum key exchange. Update it with: apt-get update && apt-get install --only-upgrade tailscale" >&2
  exit 1
fi
echo "tailscale: $TS_HAVE (minimum ${TAILSCALE_MIN_VERSION})"`;

/**
 * Brings an installed Tailscale below the minimum up to the stable repository's version, then
 * leaves the decision to `CHECK_TAILSCALE_VERSION`. The package restarts the daemon, and the
 * session that runs this script may ride on it, so the update runs as a unit of its own
 * (`systemd-run --wait`): it finishes whether or not this session survives the restart, and the
 * next converge finds the host current.
 */
export const UPDATE_TAILSCALE_TO_MINIMUM = `${TAILSCALE_VERSION_FUNCTIONS}
if command -v tailscale >/dev/null 2>&1 && ! version_at_least "$(tailscale_version)" ${TAILSCALE_MIN_VERSION}; then
  echo "tailscale: $(tailscale_version) is older than ${TAILSCALE_MIN_VERSION}; updating from the stable repository"
  systemd-run --quiet --wait --collect --pipe --unit=factory-tailscale-update \\
    /bin/sh -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq --only-upgrade tailscale' || true
fi`;

/**
 * The tailnet daemon from Tailscale's stable apt repository, its key checked, then the version
 * checked against the minimum. The join happens at converge.
 */
export const INSTALL_TAILSCALE = `apt_pinned_key ${SERVER_APT.tailscale.key} ${TAILSCALE_APT_KEY_FINGERPRINT} ${TAILSCALE_APT_KEYRING}
echo "deb [signed-by=${TAILSCALE_APT_KEYRING}] ${SERVER_APT.tailscale.source}" \\
  > /etc/apt/sources.list.d/tailscale.list
apt-get update -qq
apt-get install -y -qq tailscale
systemctl enable --now tailscaled
${CHECK_TAILSCALE_VERSION}`;
