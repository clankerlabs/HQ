#!/usr/bin/env bash
# mosh from Debian. mosh refuses to start without a UTF-8 locale on both ends: the Feature's
# containerEnv sets C.UTF-8, which the base image's libc already carries.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends mosh locales
rm -rf /var/lib/apt/lists/*
command -v mosh-server >/dev/null
