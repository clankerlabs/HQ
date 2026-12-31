#!/usr/bin/env bash
# Install ONE Dev Container Feature (https://containers.dev/implementors/features/) the way the
# specification says an implementation does, from a folder that holds its devcontainer-feature.json
# and install.sh:
#
#   install-feature.sh <feature-folder> [option=value ...]
#
# - each option the Feature declares reaches install.sh as an upper-case environment variable
#   (`acpVersion` is ACPVERSION), with the value given here or else the declared default; an option
#   the Feature does not declare, a value of the wrong type or one outside an `enum` stops it;
# - the Feature's `containerEnv` is in the environment of its own install.sh;
# - `_REMOTE_USER` and `_CONTAINER_USER` name the developer (`FEATURE_USER`, default `developer`),
#   with their homes in `_REMOTE_USER_HOME` and `_CONTAINER_USER_HOME`;
# - install.sh runs as root with its own folder as the working directory.
#
# This is the one definition of "install a Feature" the engine has: the base image's default
# Features (images/base/Dockerfile), the images `hq features build` renders and the Feature test
# (images/features/test-features.sh) run it, so one set of install scripts serves them all. A tool that
# implements the specification itself (the Dev Containers CLI) installs the same folders the same way.
set -euo pipefail

folder="${1:?usage: install-feature.sh <feature-folder> [option=value ...]}"
shift
meta="$folder/devcontainer-feature.json"
[ -f "$meta" ] || {
  echo "install-feature: $meta is not there" >&2
  exit 1
}
[ -f "$folder/install.sh" ] || {
  echo "install-feature: $folder/install.sh is not there" >&2
  exit 1
}
command -v jq >/dev/null || {
  echo "install-feature: jq is not installed" >&2
  exit 1
}

id="$(jq -er '.id' "$meta")"
declare -A given=()
for kv in "$@"; do
  case "$kv" in
    *=*) given["${kv%%=*}"]="${kv#*=}" ;;
    *)
      echo "install-feature: $id: an option is name=value, got '$kv'" >&2
      exit 1
      ;;
  esac
done
for name in "${!given[@]}"; do
  jq -e --arg n "$name" '.options // {} | has($n)' "$meta" >/dev/null \
    || {
      echo "install-feature: $id has no option '$name' (it has: $(jq -r '.options // {} | keys | join(", ")' "$meta"))" >&2
      exit 1
    }
done

env_name() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]' | sed -e 's/[^A-Z0-9_]/_/g' -e 's/^[0-9_]*//'; }

while IFS= read -r name; do
  type="$(jq -r --arg n "$name" '.options[$n].type' "$meta")"
  value="${given[$name]-}"
  if [ -z "${given[$name]+set}" ]; then
    value="$(jq -er --arg n "$name" '.options[$n].default | tostring' "$meta")"
  fi
  case "$type" in
    boolean) case "$value" in true | false) ;; *)
      echo "install-feature: $id: option '$name' is true or false, got '$value'" >&2
      exit 1
      ;;
    esac ;;
    string) ;;
    *)
      echo "install-feature: $id: option '$name' has the type '$type' (string or boolean)" >&2
      exit 1
      ;;
  esac
  if jq -e --arg n "$name" '.options[$n] | has("enum")' "$meta" >/dev/null \
    && ! jq -e --arg n "$name" --arg v "$value" '.options[$n].enum | index($v)' "$meta" >/dev/null; then
    echo "install-feature: $id: option '$name' is one of $(jq -r --arg n "$name" '.options[$n].enum | join(", ")' "$meta"), got '$value'" >&2
    exit 1
  fi
  export "$(env_name "$name")=$value"
done < <(jq -r '.options // {} | keys[]' "$meta")

while IFS=$'\t' read -r name value; do
  export "$name=$value"
done < <(jq -r '.containerEnv // {} | to_entries[] | [.key, .value] | @tsv' "$meta")

user="${FEATURE_USER:-developer}"
home="$(getent passwd "$user" | cut -d: -f6 || true)"
export _REMOTE_USER="$user" _CONTAINER_USER="$user"
export _REMOTE_USER_HOME="${home:-/home/$user}" _CONTAINER_USER_HOME="${home:-/home/$user}"

echo "==> Feature $id $(jq -r '.version' "$meta")"
cd "$folder"
bash ./install.sh
