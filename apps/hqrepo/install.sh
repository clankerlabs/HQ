#!/bin/sh
# Installs `hq` on this machine:
#
#   curl -fsSL https://hqrepo.com/install.sh | sh
#
# It gets one release of HQ from GitHub, checks that it is the commit this file names, installs what `hq` needs
# to run (with the lockfile) and writes one small command. It needs git and Node.js 22.18 or newer, asks for no
# password, touches no shell profile and changes nothing outside these two places:
#
#   ~/.local/share/hq/<release>   the release          (HQ_INSTALL_DIR names another folder)
#   ~/.local/bin/hq               the command          (HQ_BIN_DIR names another folder)
#
# Run it again to move to the newest release. HQ_VERSION=vX.Y.Z picks one. To remove hq, delete those two.
set -eu

REPOSITORY="clankerlabs/hq"
# The release the site was built for, and its commit. Empty in the repository: the newest release is looked up.
RELEASE_TAG=""
RELEASE_COMMIT=""

say() { printf 'hq: %s\n' "$*" >&2; }
die() {
  printf 'hq: error: %s\n' "$*" >&2
  exit 1
}

# The newest vX.Y.Z tag of the repository.
newest() {
  git ls-remote --tags --refs "$1" 'v*' | sed -n 's|.*refs/tags/\(v[0-9]*\.[0-9]*\.[0-9]*\)$|\1|p' | sort -t. -k1.2,1n -k2,2n -k3,3n | tail -n 1
}

install_packages() { # folder
  (
    cd "$1"
    HUSKY=0 CI=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
    export HUSKY CI COREPACK_ENABLE_DOWNLOAD_PROMPT
    set -- install --frozen-lockfile --prod --ignore-scripts --reporter=silent \
      --filter './packages/orchestrator...' --filter './packages/coordinator...' --filter './packages/hq...'
    if command -v corepack >/dev/null 2>&1; then
      corepack pnpm "$@"
    else
      npm exec --yes -- "$(node -p 'require("./package.json").packageManager.split("+")[0]')" "$@"
    fi
  ) >&2
}

# Everything runs from here, so a download that is cut off runs nothing.
main() {
  [ -n "${HOME:-}" ] || die "HOME is not set"
  command -v git >/dev/null 2>&1 || die "git is not installed"
  command -v node >/dev/null 2>&1 || die "Node.js is not installed: hq needs 22.18 or newer"
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' \
    || die "Node.js $(node -v) is too old: hq needs 22.18 or newer"

  from="${HQ_INSTALL_FROM:-https://github.com/$REPOSITORY.git}"
  home="${HQ_INSTALL_DIR:-$HOME/.local/share/hq}"
  bin="${HQ_BIN_DIR:-$HOME/.local/bin}"
  tag="${HQ_VERSION:-$RELEASE_TAG}"
  [ -n "$tag" ] || tag="$(newest "$from")"
  [ -n "$tag" ] || die "no release was found at $from"
  case "$tag" in v[0-9]*) ;; *) die "\`$tag\` is not a release: write vX.Y.Z" ;; esac
  case "$tag" in *[!0-9A-Za-z.-]*) die "\`$tag\` is not a release: write vX.Y.Z" ;; esac
  # A command of that name that something else put there is left alone, and said before anything is downloaded.
  if [ -e "$bin/hq" ] && ! grep -q '^# Written by install.sh of HQ' "$bin/hq"; then
    die "$bin/hq is another program: set HQ_BIN_DIR to a folder for this one"
  fi

  mkdir -p "$home" "$bin"
  home="$(cd "$home" && pwd -P)"
  if [ ! -f "$home/$tag/.installed" ]; then
    new="$home/.new.$$"
    trap 'rm -rf "$new"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM HUP
    say "getting $tag"
    git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$from" "$new" || die "$tag could not be cloned from $from"
    if [ "$tag" = "$RELEASE_TAG" ] && [ "$(git -C "$new" rev-parse HEAD)" != "$RELEASE_COMMIT" ]; then
      die "$tag at $from is not the commit this installer was published with ($RELEASE_COMMIT): nothing was installed"
    fi
    say "installing what it needs"
    install_packages "$new" || die "the packages could not be installed"
    : >"$new/.installed"
    rm -rf "${home:?}/$tag"
    mv "$new" "$home/$tag"
  fi

  entry="$home/$tag/packages/hq/bin/hq.mjs"
  {
    printf '#!/bin/sh\n# Written by install.sh of HQ: run that again to move to a newer release.\n'
    printf 'HQ_INSTALLED=1 exec node %s "$@"\n' "'$(printf %s "$entry" | sed "s/'/'\\\\''/g")'"
  } >"$bin/.hq.$$"
  chmod 755 "$bin/.hq.$$"
  mv "$bin/.hq.$$" "$bin/hq"
  "$bin/hq" version >/dev/null || die "hq was installed and does not start"
  say "installed $tag: $bin/hq"
  case ":$PATH:" in
    *":$bin:"*) hq=hq ;;
    *)
      hq="$bin/hq"
      say "$bin is not on your PATH: add it, or write the whole path"
      ;;
  esac
  printf 'next: in the folder of a repository, %s setup repo\n' "$hq"
}

main
