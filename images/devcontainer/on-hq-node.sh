#!/bin/sh
# HQ's programs in a repository's own image run on HQ's Node, whatever Node the image has or lacks.
#
#   on-hq-node.sh <command> [argument ...]   run an installer with HQ's Node and pnpm first in PATH, then point
#                                            what it put in /usr/local/bin at HQ's Node
#   on-hq-node.sh --rewrite <file ...>       only the second part, for these files
set -eu
node=/opt/factory/node/bin
rewrite() {
  for file in "$@"; do
    [ "$(head -c 2 "$file")" != "#!" ] || sed -i \
      -e "1s|^#!/usr/bin/env node|#!$node/node|" \
      -e "s|^  exec node |  exec $node/node |" \
      -e "s|\"\$basedir/node\"|\"$node/node\"|g" "$file"
  done
}
if [ "${1:-}" = --rewrite ]; then
  shift
  rewrite "$@"
  exit 0
fi
COREPACK_HOME=/opt/factory/node/corepack PATH="$node:$PATH" "$@"
# A command pnpm made names the folder of HQ's tools; every other file there is the repository's.
# shellcheck disable=SC2013 # file names with no spaces
for file in $(grep -lIs /opt/factory/tools/ /usr/local/bin/*); do
  [ -L "$file" ] || rewrite "$file"
done
