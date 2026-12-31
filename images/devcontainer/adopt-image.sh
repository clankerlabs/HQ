#!/bin/sh
# Make a repository's OWN image one a pod can run: what `hq devcontainer build` adds on top of the image a
# dev-container file describes. It runs as root, once, in the build. The HQ base image is mounted read-only at
# $1, with its /opt already in place (the Dockerfile copies it, so every image shares that layer). $2 is
# the user the image is used as.
#
# What it leaves is the image as it was, plus:
#   - `developer`, the one user of a pod: the image's own user, renamed, so what was installed for it stays its;
#   - the programs a pod runs (sshd, sudo, tmux, git, jq) where the image had none, HQ's own, and the agents;
#   - the image's own environment (`ENV`) in every shell, over ssh and in the commands of the file;
#   - HQ's own Node under /opt/factory/node, which its programs run on; the image's Node, if any, is not touched.
set -eu
hq="$1" user="$2"
# The CA of the machine that builds, where it has one: the image trusts it, as the HQ base image does.
ca=/usr/local/share/ca-certificates/hq-egress/ca.crt
say() { echo "hq: $*"; }
die() {
  echo "hq: $*" >&2
  exit 1
}

pm=""
for name in apt-get apk dnf microdnf yum tdnf zypper pacman; do
  if [ -z "$pm" ] && command -v "$name" >/dev/null 2>&1; then pm="$name"; fi
done
debian=""
[ ! -f /etc/debian_version ] || debian=1

# The image's environment, before anything here changes it. Docker's and the build's own names are not the image's.
image_env="$(mktemp)"
env -0 | tr '\n\0' ' \n' | grep -vE '^(HOME|HOSTNAME|PWD|OLDPWD|SHLVL|_|USER|TERM|LANG|LC_ALL|NODE_EXTRA_CA_CERTS|https?_proxy|HTTPS?_PROXY|no_proxy|NO_PROXY|(all|ftp)_proxy|(ALL|FTP)_PROXY)=' \
  | grep -E '^[A-Za-z_][A-Za-z0-9_]*=' >"$image_env" || true

# ── programs ────────────────────────────────────────────────────────────────
# Said by their Debian names; another distribution's own where it differs.
package() {
  case "$pm:$1" in
    apk:openssh-server) echo openssh-server openssh-sftp-server openssh-keygen openssh-client ;;
    apk:util-linux) echo setpriv ;;
    pacman:openssh-server | zypper:openssh-server) echo openssh ;;
    apt-get:*) echo "$1" ;;
    *:vim-tiny) case "$pm" in apk | pacman | zypper) echo vim ;; *) echo vim-minimal ;; esac ;;
    apk:procps | zypper:procps) echo procps ;;
    *:procps) echo procps-ng ;;
    apk:iproute2 | pacman:iproute2 | zypper:iproute2) echo iproute2 ;;
    *:iproute2) echo iproute ;;
    apk:gnupg | pacman:gnupg) echo gnupg ;;
    zypper:gnupg) echo gpg2 ;;
    *:gnupg) echo gnupg2 ;;
    apk:passwd | pacman:passwd | zypper:passwd) echo shadow ;;
    *:passwd) echo shadow-utils ;;
    *) echo "$1" ;;
  esac
}
want=""
need() { command -v "$1" >/dev/null 2>&1 || [ -x "/usr/sbin/$1" ] || want="$want $(package "$2")"; }
need bash bash
need git git
need curl curl
need sshd openssh-server
need sudo sudo
need jq jq
need tmux tmux
need ps procps
need ip iproute2
need ss iproute2
need flock util-linux
need gpg gnupg
need setpriv util-linux
need iptables iptables
need nano nano
need vim vim-tiny
need usermod passwd
need find findutils
need tar tar
# BusyBox has these names, and not all that HQ's scripts ask of them.
[ "$pm" != apk ] || want="$want coreutils findutils flock grep iproute2 iproute2-ss sed gawk procps setpriv shadow tar"
if [ ! -d /usr/share/ca-certificates ] && [ ! -d /etc/pki/ca-trust ] && [ ! -d /etc/ca-certificates ]; then want="$want ca-certificates"; fi
if [ -n "$want" ]; then
  say "installing$want"
  # shellcheck disable=SC2086 # a list of package names
  case "$pm" in
    apt-get)
      export DEBIAN_FRONTEND=noninteractive
      # A proxy with a CA of its own passes https only.
      if [ -f "$ca" ]; then
        echo "Acquire::https::CAInfo \"$ca\";" >/etc/apt/apt.conf.d/00hq-egress-ca
        for list in /etc/apt/sources.list /etc/apt/sources.list.d/*; do
          [ ! -f "$list" ] || sed -i 's#http://deb\.debian\.org#https://deb.debian.org#' "$list"
        done
      fi
      apt-get update -qq
      apt-get install -y -qq --no-install-recommends $want >/dev/null
      rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/00hq-egress-ca
      ;;
    apk) apk add --no-cache -q $want ;;
    zypper)
      zypper -nq install --no-recommends $want >/dev/null
      zypper -nq clean -a
      ;;
    pacman)
      pacman -Sy --noconfirm --needed $want >/dev/null
      rm -rf /var/cache/pacman/pkg/*
      ;;
    "") die "the image has none of:$want, and no package manager this knows to install them with" ;;
    *)
      "$pm" install -y $want >/dev/null
      "$pm" clean all >/dev/null
      ;;
  esac
fi
for name in bash curl flock find git gpg ip iptables jq ps setpriv sshd ss sudo tar tmux usermod; do
  command -v "$name" >/dev/null 2>&1 || [ -x "/usr/sbin/$name" ] || die "$name is not in the image, and $pm installed none"
done
if ! command -v update-ca-certificates >/dev/null 2>&1; then
  # Debian's command, which HQ's scripts call, over the distribution's own.
  cat >/usr/sbin/update-ca-certificates <<'SH'
#!/bin/sh
for at in /etc/pki/ca-trust/source/anchors /etc/ca-certificates/trust-source/anchors; do
  [ ! -d "$at" ] || find /usr/local/share/ca-certificates -name '*.crt' -exec cp {} "$at/" \;
done
update-ca-trust
SH
  chmod 755 /usr/sbin/update-ca-certificates
fi
# HQ's Node and the agents are built for glibc. An image with another C library is given glibc's own files, in
# the folders only glibc's loader reads: the image's programs never see them.
if ls /lib/ld-musl-* >/dev/null 2>&1; then
  say "adding glibc's files beside the image's own C library, for HQ's programs"
  for from in "$hq"/usr/lib/*-linux-gnu; do
    # Where every glibc program names its loader. The base image's own link there points outside this mount.
    for loader in "$from"/ld-linux-*.so.*; do
      case "$loader" in *x86-64*) at=/lib64 ;; *) at=/lib ;; esac
      mkdir -p "$at"
      rm -f "$at/${loader##*/}"
      cp -L "$loader" "$at/${loader##*/}"
    done
    to="/lib/${from##*/}"
    mkdir -p "$to"
    for lib in libc.so.6 libm.so.6 libdl.so.2 libpthread.so.0 librt.so.1 libutil.so.1 libresolv.so.2 \
      libnss_dns.so.2 libnss_files.so.2 libgcc_s.so.1 libstdc++.so.6 libatomic.so.1; do
      [ ! -e "$from/$lib" ] || cp -L "$from/$lib" "$to/$lib"
    done
  done
fi

[ ! -f "$ca" ] || update-ca-certificates >/dev/null 2>&1

# ── the user ────────────────────────────────────────────────────────────────
infra=1900
getent group "$infra" >/dev/null || groupadd -g "$infra" factory-infra
if ! id developer >/dev/null 2>&1; then
  # The file's own user, else the first person the image has.
  old="$user"
  case "$old" in "" | root | 0) old="$(awk -F: '$3 >= 1000 && $3 < 60000 { print $1; exit }' /etc/passwd)" ;; esac
  case "$old" in *[!0-9]* | "") ;; *) old="$(getent passwd "$old" | cut -d: -f1)" ;; esac
  if [ -n "$old" ] && id "$old" >/dev/null 2>&1; then
    uid="$(id -u "$old")"
    gid="$(id -g "$old")"
    home="$(getent passwd "$old" | cut -d: -f6)"
    say "the image's user $old ($uid) is developer (1001) in a pod"
    if getent passwd 1001 >/dev/null && [ "$uid" != 1001 ]; then die "the image has another user with the id 1001"; fi
    if getent group 1001 >/dev/null && [ "$gid" != 1001 ]; then die "the image has another group with the id 1001"; fi
    [ "$(getent group "$gid" | cut -d: -f1)" = "$old" ] && groupmod -n developer "$old"
    [ "$gid" = 1001 ] || [ "$gid" = 0 ] || groupmod -g 1001 "$(getent group "$gid" | cut -d: -f1)"
    usermod -l developer -s /bin/bash "$old"
    [ "$uid" = 1001 ] || usermod -u 1001 developer
    if [ "$home" != /home/developer ]; then
      usermod -d /home/developer developer
      if [ -d "$home" ] && [ "$home" != / ]; then
        mv "$home" /home/developer
        ln -s /home/developer "$home" # a tool installed there may have written the path down
      fi
    fi
    # What the user owned outside its home.
    [ "$uid" = 1001 ] || find / -xdev -uid "$uid" -exec chown -h 1001 {} +
    [ "$gid" = 1001 ] || [ "$gid" = 0 ] || find / -xdev -gid "$gid" -exec chgrp -h 1001 {} +
  else
    groupadd -g 1001 developer
    useradd -m -u 1001 -g 1001 -s /bin/bash developer
  fi
fi
# An image whose user is root keeps its tools and its shell's settings in root's home: they are the developer's in
# a pod, and what names a path there still finds it.
case "$user" in "" | root | 0)
  (cd /root && tar cf - --exclude=./.ssh --exclude=./.cache .) | tar xf - -C /home/developer
  chown -R developer: /home/developer
  chmod -R a+rX /root
  ;;
esac
# A login shell reads the settings HQ writes to .bashrc.
if [ ! -e /home/developer/.bash_profile ] && [ ! -e /home/developer/.bash_login ] && [ ! -e /home/developer/.profile ]; then
  echo '[ ! -f ~/.bashrc ] || . ~/.bashrc' >/home/developer/.profile
  chown developer: /home/developer/.profile
fi
usermod -p '*' developer # no password, and not a locked account: an sshd without PAM refuses those
mkdir -p /home/developer/.ssh /var/run/sshd
chown developer: /home/developer /home/developer/.ssh
chmod 700 /home/developer/.ssh
# The pod's own rule decides about sudo (the entrypoint writes it): none that the image brought stays.
rm -f /etc/sudoers.d/*
sed -i -E '/^[[:space:]]*(developer|vscode|node|codespace|'"${old:-developer}"')[[:space:]]/d' /etc/sudoers
cp "$hq/etc/sudoers.d/factory-users" /etc/sudoers.d/factory-users
chmod 0440 /etc/sudoers.d/factory-users

# ── sshd: HQ's own settings, one source of keys ─────────────────────────────
rm -f /etc/ssh/ssh_host_* /etc/ssh/sshd_config.d/*
cp "$hq/etc/ssh/sshd_config" /etc/ssh/sshd_config
mkdir -p /etc/ssh/sshd_config.d
[ -x /usr/lib/openssh/sftp-server ] || sed -i 's|^Subsystem.*|Subsystem sftp internal-sftp|' /etc/ssh/sshd_config
# Another distribution's PAM is not Debian's: keys are all a pod takes, and the image's environment is set here.
if [ -z "$debian" ]; then
  sed -i '/^UsePAM/d' /etc/ssh/sshd_config
  awk '!/["\\]/ { printf "%s \"%s\"", (n++ ? "" : "SetEnv"), $0 } END { if (n) print "" }' "$image_env" \
    >/etc/ssh/sshd_config.d/00-hq-image-env.conf
fi

# ── HQ's programs, on HQ's Node ─────────────────────────────────────────────
node=/opt/factory/node/bin
for file in "$hq"/usr/local/bin/*; do # the package managers are links into Node's own modules
  case "$(readlink "$file")" in ../lib/node_modules/*) cp -a "$file" "$node/" ;; esac
done
cp -a "$hq/root/.cache/node/corepack" /opt/factory/node/corepack # the pnpm HQ's own tools are installed with
# Tailscale's two programs stand alone: they are the base image's own files.
for name in bin/tailscale sbin/tailscaled; do [ ! -f "$hq/usr/$name" ] || cp -a "$hq/usr/$name" "/usr/$name"; done
mkdir -p /usr/local/bin /usr/local/lib/factory
cp -a "$hq/usr/local/lib/factory/." /usr/local/lib/factory/
for file in "$hq"/usr/local/bin/*; do
  name="${file##*/}"
  case "$name" in node | nodejs | npm | npx | corepack | pnpm | pnpx | yarn | yarnpkg | docker-entrypoint.sh) continue ;; esac
  # A command the image has of its own (its own tsx) is the repository's; HQ's names are HQ's.
  case "$name" in factory-* | sudo | coordinator | hq | claude* | codex* | agy) ;; *) command -v "$name" >/dev/null 2>&1 && continue ;; esac
  cp -a "$file" "/usr/local/bin/$name"
  [ -L "$file" ] || rewrite="${rewrite:-} /usr/local/bin/$name"
done
# shellcheck disable=SC2086 # a list of file names with no spaces
sh "$(dirname "$0")/on-hq-node.sh" --rewrite $rewrite
for main in /opt/coordinator/bin/coordinator.mjs /opt/hq/bin/hq.mjs; do sed -i "1s|^#!/usr/bin/env node|#!$node/node|" "$main"; done
if ! command -v node >/dev/null 2>&1; then
  for file in "$node"/*; do ln -s "$file" "/usr/local/bin/${file##*/}"; done
fi

# ── the image's environment, in every way into a pod ────────────────────────
# sshd reads /etc/environment (pam_env); a login shell reads profile.d, after /etc/profile set the path again;
# the file's commands run through root's sudo, which clears the environment unless it is told.
grep -v '^PATH=' "$image_env" | sed 's/"/\\"/g; s/=\(.*\)$/="\1"/' >/etc/environment
printf 'PATH="%s"\n' "$PATH" >>/etc/environment
{
  echo "# The environment of the image itself (its ENV lines), written by \`hq devcontainer build\`."
  sed "s/'/'\\\\''/g; s/=\(.*\)$/='\1'/; s/^/export /" "$image_env"
} >/etc/profile.d/zz-hq-image-env.sh
{
  echo "# What root starts for the developer (the file's commands) finds the image's environment too."
  echo "Defaults:root env_file=/etc/environment"
  printf 'Defaults:root secure_path="%s"\n' "$PATH"
} >/etc/sudoers.d/hq-image-env
chmod 0440 /etc/sudoers.d/hq-image-env
visudo -cq
rm -f "$image_env"
own="$(/opt/factory/node/bin/node --version)" || die "HQ's own Node does not run in this image"
say "ready: $own for HQ, $(command -v node >/dev/null && node --version || echo none) for the repository"
