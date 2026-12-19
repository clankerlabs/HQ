#!/usr/bin/env bash
# Python 3 from Debian bookworm.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends python3 python3-venv python3-pip
rm -rf /var/lib/apt/lists/*
python3 --version
