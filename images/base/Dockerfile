# <imageNamespace>/factory-base -- the GENERIC developer-container image
# (the namespace is `replica.json`'s). Build from the repository root:
#
#   docker build -f images/base/Dockerfile -t factory-base:dev .
#
# It holds the generic half of a developer container (tooling, sshd, tailscale,
# docker, agents) plus two things that are not repo-specific: Postgres and
# run-local-ci. NOTHING about a particular repo is here: no node_modules, no
# server_dist, no Procfile, no container.json. An adopter builds
# `FROM <imageNamespace>/factory-base:1` for its own layer and inherits the
# ENTRYPOINT; the manifest says the rest.
#
# The Debian release is PINNED: the tailscale and docker apt sources below
# name `bookworm`, and `postgresql-15` is bookworm's major (the schema's
# FACTORY_BASE_POSTGRES_MAJOR). `node:22-slim` moves to the next release on
# its own schedule, and the day it does those three lines would break in
# three different ways.
# The digest is the multi-platform index of `node:22-bookworm-slim` as the
# registry serves it; bump it deliberately (the tag moves, the
# digest does not). apps/gateway/Dockerfile names the SAME digest.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

# `org.opencontainers.image.source` is NOT set here: the HQ image pipeline
# (`.github/actions/build-images`) passes the repository it runs in as a label, so
# an HQ's image links to that HQ and takes its visibility.
# `replicator.image` marks an image the engine ships: on a machine the engine does not own,
# only images with it are ever pruned.
LABEL org.opencontainers.image.description="factory-base: the generic developer-container image, with Claude Code, Codex and the Antigravity CLI" \
      org.opencontainers.image.licenses="Apache-2.0" \
      replicator.image="1"

# Every apt install in ONE place. jq is load-bearing: the entrypoint reads
# the resolved manifest with it. mosh is installed here, and
# features.mosh gates its use.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-venv python3-pip \
    git curl wget \
    openssh-server \
    sudo \
    vim nano htop procps \
     iproute2 \
    ca-certificates \
    gnupg lsb-release \
    jq \
    tmux \
    mosh \
    locales \
    && rm -rf /var/lib/apt/lists/*

# mosh refuses to start without a UTF-8 locale on both ends.
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8

# Tailscale: the container joins the tailnet as its own device, so ssh and
# mosh reach it peer-to-peer without a host port mapping (mapping the
# 60000-61000/udp mosh range on the host is not workable).
# It comes from Tailscale's stable apt repository, and the build stops when the installed
# version is below the minimum in images/base/tailscale.pin.json (the base-image CI job
# reads the same file; the host check and `doctor` use the same number, held equal by
# tests/tailscale-pin.test.ts): from 1.106 on, two devices that both run it use a hybrid
# post-quantum key exchange (ML-KEM-768 with X25519).
# The repository key is checked against Tailscale's published fingerprint (the primary key,
# 2596 A99E AAB3 3821 893C  0A79 458C A832 957F 5868) before apt is told to trust it, and the source
# line is written here, not downloaded: nothing fetched decides what apt trusts.
ARG TAILSCALE_APT_KEY_FPR=2596A99EAAB33821893C0A79458CA832957F5868
COPY images/base/tailscale.pin.json /opt/factory/tailscale.pin.json
RUN curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg -o /tmp/tailscale.gpg \
    && test "$(gpg --show-keys --with-colons /tmp/tailscale.gpg | awk -F: '/^fpr/{print $10; exit}')" = "${TAILSCALE_APT_KEY_FPR}" \
    && test "$(gpg --show-keys --with-colons /tmp/tailscale.gpg | grep -c '^pub:')" = 1 \
    && install -m 0644 /tmp/tailscale.gpg /usr/share/keyrings/tailscale-archive-keyring.gpg \
    && rm -f /tmp/tailscale.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/debian bookworm main" \
       > /etc/apt/sources.list.d/tailscale.list \
    && apt-get update && apt-get install -y --no-install-recommends tailscale && rm -rf /var/lib/apt/lists/* \
    && min="$(jq -er '.minVersion' /opt/factory/tailscale.pin.json)" \
    && have="$(dpkg-query -W -f='${Version}' tailscale)" \
    && if [ "$(printf '%s\n%s\n' "$min" "$have" | sort -V | head -n1)" != "$min" ]; then \
         echo "tailscale $have is older than $min: the image needs a Tailscale that has the hybrid post-quantum key exchange" >&2; exit 1; \
       fi \
    && echo "tailscale $have (minimum $min)"

# The developer's sudo rule lives in its own drop-in, not in /etc/sudoers, and the image
# bakes none: the entrypoint writes the blanket rule only for FACTORY_SUDO=full, a short list
# for narrow, and nothing for none (the default), so a container that starts without the
# setting has no sudo. And `factory-infra` (gid 1900) is the
# group the pod's own daemons run under so the egress lockdown can exempt them
# and not every process that is root.
#
# The developer user, uid/gid 1001 PINNED: every volume a pod holds (the
# clones, the keys, the databases) carries files owned by 1001, and a pod
# member's checkout is a sibling in every other member (one uid across the
# pod is what makes a shared tree safe). The base image's own `node` user
# (uid 1000, an empty /home/node) is removed rather than left beside it.
# `repo.user` defaults to `developer`; the entrypoint creates another name
# the same way if a manifest asks for one.
RUN userdel -r node \
    && groupadd -g 1001 developer \
    && useradd -m -u 1001 -g 1001 -s /bin/bash developer \
    && mkdir -p /etc/sudoers.d \
    && echo "# The entrypoint writes the developer's rule from FACTORY_SUDO (none unless asked): no rule is baked." > /etc/sudoers.d/factory-users \
    && chmod 0440 /etc/sudoers.d/factory-users \
    && visudo -c \
    && groupadd -g 1900 factory-infra \
    && command -v setpriv \
    && mkdir -p /home/developer/.ssh /var/run/sshd \
    && chmod 700 /home/developer/.ssh \
    && chown developer:developer /home/developer/.ssh

# sshd: keys only, and the authorized keys come from a COMMAND whose SOURCE
# is decided at boot from the manifest -- github-keys by default,
# sshid opt-in, or a static list -- so a device enrolled after the container
# started works without a restart. AllowUsers is NOT baked: it names
# repo.user, which the entrypoint writes to sshd_config.d/factory.conf.
# The sk-* algorithms are the passkey types sshid.io enrols.
RUN sed -i 's/#PubkeyAuthentication yes/PubkeyAuthentication yes/' /etc/ssh/sshd_config \
    && sed -i 's/#PasswordAuthentication yes/PasswordAuthentication no/' /etc/ssh/sshd_config \
    && sed -i 's/PasswordAuthentication yes/PasswordAuthentication no/' /etc/ssh/sshd_config \
    && echo "ClientAliveInterval 60" >> /etc/ssh/sshd_config \
    && echo "ClientAliveCountMax 120" >> /etc/ssh/sshd_config \
    && echo "PubkeyAcceptedAlgorithms +sk-ecdsa-sha2-nistp256@openssh.com,sk-ssh-ed25519@openssh.com" >> /etc/ssh/sshd_config \
    && echo "AuthorizedKeysCommand /usr/local/bin/factory-authorized-keys %u" >> /etc/ssh/sshd_config \
    && echo "AuthorizedKeysCommandUser nobody" >> /etc/ssh/sshd_config \
    && echo "AuthorizedKeysFile none" >> /etc/ssh/sshd_config \
    && mkdir -p /etc/ssh/sshd_config.d

# overmind: Procfile runner for developers who prefer it to tmux windows. The
# release publishes no checksum file; the sha256 below is that of the v2.5.1
# linux-amd64 asset as downloaded over TLS, so the build fails if
# the asset ever changes under the tag.
ARG OVERMIND_SHA256=a17159b8e97d13f3679a4e8fbc9d4747f82d5af9f6d32597b72821378b5d0b6f
RUN curl -fsSL -o /tmp/overmind.gz https://github.com/DarthSim/overmind/releases/download/v2.5.1/overmind-v2.5.1-linux-amd64.gz \
    && echo "${OVERMIND_SHA256}  /tmp/overmind.gz" | sha256sum -c - \
    && gunzip /tmp/overmind.gz \
    && mv /tmp/overmind /usr/local/bin/overmind \
    && chmod +x /usr/local/bin/overmind

# Docker engine, for features.innerDocker. The container runs its OWN dockerd
# and never bind-mounts the host socket: one shared box, one container per
# engineer, interactive coding agents inside -- a mounted socket is root on
# the host for every one of them. An unprivileged
# inner daemon needs sysbox-runc (the container engine sets the runtime when
# the host has it); under plain runc these binaries are inert and the entrypoint says
# so.
# The repository key is checked against Docker's published fingerprint (the
# primary key, 9DC8 5822 9FC7 DD38 854A  E2D8 8D81 803C 0EBF CD88) before apt
# is told to trust it.
ARG DOCKER_APT_KEY_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
RUN install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && test "$(gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | awk -F: '/^fpr/{print $10; exit}')" = "${DOCKER_APT_KEY_FPR}" \
    && test "$(gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc | grep -c '^pub:')" = 1 \
    && chmod a+r /etc/apt/keyrings/docker.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
       > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends docker-ce \
    && rm -rf /var/lib/apt/lists/* \
    && usermod -aG docker developer

# pnpm, the one package manager (docs/standard.md), through corepack, which ships
# with Node. Two uses:
#   - a repository a pod holds: its package.json pins its own version in
#     `packageManager`, and corepack fetches exactly that one on first use (the
#     registry is on the egress baseline);
#   - THIS image's own tools, installed below with the version pinned here, into
#     one directory (FACTORY_TOOLS_DIR) with their commands in /usr/local/bin, so
#     they are on PATH for every user and every kind of session.
# A tool's install script runs only when the line that installs it allows it by
# name (--allow-build): nothing else executes at build time.
ARG PNPM_VERSION=10.28.0
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    FACTORY_TOOLS_DIR=/opt/factory/tools
RUN corepack enable pnpm \
    && corepack install --global "pnpm@${PNPM_VERSION}" \
    && pnpm --version | grep -qx "${PNPM_VERSION}"

# Coding-agent CLIs (auth is per-user, interactive; no key is baked), tsx,
# and run-local-ci (inert without the inner daemon; its bin is `local-ci`).
# The three agents of a pod are Claude Code (`claude`), Codex (`codex`) and the
# Antigravity CLI (`agy`, installed further down from its own pin file). Each is
# PINNED (one value each, bumped deliberately and named in the release notes): a
# developer's tooling changes when a release says so, not when a registry publishes.
# The chat signs these in through their own login CLIs (packages/coordinator/src/login.mjs):
# a version bump re-records apps/gateway/test/fixtures/login-transcripts/.
ARG CLAUDE_CODE_VERSION=2.1.278
ARG CODEX_VERSION=0.155.1
# tsx is the repository's own pin (package.json), not whatever the registry serves.
ARG TSX_VERSION=4.20.6
RUN pnpm add --global --global-dir "$FACTORY_TOOLS_DIR" --global-bin-dir /usr/local/bin --allow-build=@anthropic-ai/claude-code \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" "tsx@${TSX_VERSION}" run-local-ci@0.18.0 \
    && claude --version && codex --version && tsx --version && command -v local-ci

# The Agent Client Protocol adapters `coordinator agent run` drives Claude Code and Codex
# through, so a member's agent answers in the app's chat (agents.chat;
# packages/coordinator/src/agent.mjs). PINNED like the CLIs: `claude-agent-acp` and
# `codex-acp` on PATH, each using the developer's own login. The Antigravity CLI needs no
# adapter: its own `agy acp` is the server.
ARG CLAUDE_AGENT_ACP_VERSION=0.100.0
ARG CODEX_ACP_VERSION=2.5.0
RUN pnpm add --global --global-dir "$FACTORY_TOOLS_DIR" --global-bin-dir /usr/local/bin \
      "@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION}" "@agentclientprotocol/codex-acp@${CODEX_ACP_VERSION}" \
    && command -v claude-agent-acp codex-acp && claude --version

# The Antigravity CLI (`agy`), Google's coding agent, the third agent of a pod: interactive
# `agy`, headless `agy -p`, and the Agent Client Protocol server `agy acp` that
# `coordinator agent run --harness antigravity` drives. Google ships it as a tarball
# whose installer follows "latest", so the build does NOT run the installer: it
# downloads the exact file named in images/base/antigravity.pin.json (one version, one URL
# and one SHA-512 per architecture; bumped deliberately with scripts/bump-antigravity-pin.mjs
# and named in the release notes), refuses a file whose SHA-512 differs, and installs the
# one binary it holds as /usr/local/bin/agy, the name the installer gives it.
# The CLI updates itself in the background; AGY_CLI_DISABLE_AUTO_UPDATE turns that off,
# because pinned means pinned. Its sign-in is the developer's own (Google account, a Gemini
# API key or Google Cloud); no credential is baked, and its tokens and settings live under
# the developer's home (~/.gemini/). The binary is about 320 MB unpacked (a 109 MB download).
# The smoke runs it as the developer user and as root.
COPY images/base/antigravity.pin.json /opt/factory/antigravity.pin.json
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true
RUN arch="$(dpkg --print-architecture)" \
    && version="$(jq -er '.version' /opt/factory/antigravity.pin.json)" \
    && url="$(jq -er --arg a "$arch" '.[$a].url' /opt/factory/antigravity.pin.json)" \
    && sha512="$(jq -er --arg a "$arch" '.[$a].sha512' /opt/factory/antigravity.pin.json)" \
    && curl -fsSL -o /tmp/agy.tar.gz "$url" \
    && echo "${sha512}  /tmp/agy.tar.gz" | sha512sum -c - \
    && mkdir /tmp/agy \
    && tar -xzf /tmp/agy.tar.gz -C /tmp/agy antigravity \
    && install -m 0755 /tmp/agy/antigravity /usr/local/bin/agy \
    && rm -rf /tmp/agy /tmp/agy.tar.gz \
    && setpriv --reuid=developer --regid=developer --init-groups env -i HOME=/home/developer PATH="$PATH" AGY_CLI_DISABLE_AUTO_UPDATE=true agy --version | grep -F "$version" \
    && agy --version | grep -F "$version" \
    && rm -rf /root/.gemini /root/.cache/antigravity /home/developer/.gemini /home/developer/.cache/antigravity

# The board CLI (`vb`): what `coordinator board <verb>` runs (packages/coordinator/src/board-cli.mjs), so a
# person or an agent in a pod reads and writes the gateway's boards. PINNED to the version the
# gateway server itself runs (apps/gateway/package.json) and the client declares
# (packages/coordinator/package.json `config.board`): one protocol version on all three
# (tests/board-pin.test.ts holds them equal).
ARG BOARD_CLI_VERSION=0.64.0
RUN pnpm add --global --global-dir "$FACTORY_TOOLS_DIR" --global-bin-dir /usr/local/bin "@vercel/board@${BOARD_CLI_VERSION}" \
    && command -v vb && vb --version

# The pod's headless browser, so a coding agent can see what the preview
# renders (images/bin/factory-preview-mcp). The MCP server is PINNED by build
# ARG and reached at the fixed path /opt/factory/playwright-mcp; it depends on an
# exact playwright-core build, whose own `install` fetches the matching Chromium
# HERE, at build time, into a fixed directory the developer user only reads.
# Nothing downloads at runtime, and --with-deps pulls the shared libraries
# Chromium needs through apt.
ARG PLAYWRIGHT_MCP_VERSION=0.0.83
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/factory/browsers
RUN pnpm add --global --global-dir "$FACTORY_TOOLS_DIR" --global-bin-dir /usr/local/bin "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
    && ln -s "$(find "$FACTORY_TOOLS_DIR" -maxdepth 4 -path '*/@playwright/mcp')" /opt/factory/playwright-mcp \
    && test -f /opt/factory/playwright-mcp/cli.js \
    && cd /opt/factory/playwright-mcp \
    && node "$(dirname "$(node -p 'require.resolve("playwright-core/package.json")')")/cli.js" install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* /root/.cache/pnpm /root/.local/share/pnpm/store \
    && chmod -R a+rX /opt/factory/browsers "$FACTORY_TOOLS_DIR"

# Local PostgreSQL for `services.postgres`: one cluster per container, the
# app database, disposable. The major is PINNED (bookworm ships 15) and
# exported so the entrypoint and the manifest schema
# (FACTORY_BASE_POSTGRES_MAJOR) can be checked against it -- a manifest that
# asks for another major is refused at validate time, not discovered at
# boot. /var/lib/postgresql is the `postgres-data` volume.
ENV FACTORY_PG_MAJOR=15
RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-15 postgresql-client-15 \
    && rm -rf /var/lib/apt/lists/*

# The coordinator CLI (coordination). The entrypoint writes the shared root's .mcp.json
# (factory-gateway mcp) ONLY under `coordination:`.
# It is built from `packages/coordinator/` in this same commit, so a pod's client and the
# server it talks to (the gateway image the same release publishes) are one
# source tree. Only bin/, src/ and package.json (the version, the board pin and the
# ES-module type): the client needs node and nothing from node_modules
# (workerd is the server's alone, and a different program: apps/gateway/bin/gateway-server.mjs).
COPY packages/coordinator/bin /opt/coordinator/bin
COPY packages/coordinator/src /opt/coordinator/src
COPY packages/coordinator/package.json /opt/coordinator/package.json
# The shared root's one tool-server file (images/workspace, data): what the entrypoint
# seeds /workspace with in a pod — the parameterised MCP file — and the list of
# retired tools. The agent rules and skills are the HQ's, not the pod's.
COPY images/workspace      /opt/factory/workspace
# `coordinator` (this repository's coordination CLI) goes on PATH by symlink rather than by a `PATH=` line in the env
# file: the env file is also read by the app's dotenv loader, which would
# take `PATH='...':$PATH` as a literal string. A binary on PATH is not an env
# var, so `env | grep -c GATEWAY` stays 0 without `coordination:`.
RUN chmod 755 /opt/coordinator/bin/coordinator.mjs \
    && ln -s /opt/coordinator/bin/coordinator.mjs /usr/local/bin/coordinator

# `hq`, the one command (packages/hq): it routes each verb to the coordinator or the engine and
# does nothing else. It finds the coordinator next to itself (/opt/hq/../coordinator); the pod
# carries no engine, so an engine verb says so and exits 2. Plain JavaScript, no node_modules.
COPY packages/hq/bin /opt/hq/bin
COPY packages/hq/src /opt/hq/src
COPY packages/hq/package.json /opt/hq/package.json
RUN chmod 755 /opt/hq/bin/hq.mjs \
    && ln -s /opt/hq/bin/hq.mjs /usr/local/bin/hq

# The generic entrypoint and the commands it installs on PATH. The three
# pod commands: factory-pod-front and factory-pod-select run in
# the pod's `net` container (the front door needs iptables + ip6tables,
# both in the iptables package docker-ce depends on -- no apt line of their
# own), factory-select in any member as the developer. The supervision pair:
# factory-restart-window is the ONE restart primitive and
# factory-watchdog the window factory-start opens beside `sync`.
COPY --chmod=0755 images/bin/factory-authorized-keys /usr/local/bin/factory-authorized-keys
COPY --chmod=0755 images/bin/factory-start           /usr/local/bin/factory-start
COPY --chmod=0755 images/bin/factory-sync            /usr/local/bin/factory-sync
COPY --chmod=0755 images/bin/factory-git-credential  /usr/local/bin/factory-git-credential
COPY --chmod=0755 images/bin/factory-gateway       /usr/local/bin/factory-gateway
COPY --chmod=0755 images/bin/factory-acp           /usr/local/bin/factory-acp
COPY --chmod=0755 images/bin/factory-status-resend /usr/local/bin/factory-status-resend
COPY --chmod=0755 images/bin/factory-gh            /usr/local/bin/factory-gh
COPY --chmod=0755 images/bin/factory-auto-sync       /usr/local/bin/factory-auto-sync
COPY --chmod=0755 images/bin/factory-restart-window  /usr/local/bin/factory-restart-window
COPY --chmod=0755 images/bin/factory-watchdog        /usr/local/bin/factory-watchdog
COPY --chmod=0755 images/bin/factory-pod-front       /usr/local/bin/factory-pod-front
COPY --chmod=0755 images/bin/factory-pod-select      /usr/local/bin/factory-pod-select
COPY --chmod=0755 images/bin/factory-pod-connections /usr/local/bin/factory-pod-connections
COPY --chmod=0755 images/bin/factory-pod-library     /usr/local/bin/factory-pod-library
COPY --chmod=0755 images/bin/factory-select          /usr/local/bin/factory-select
COPY --chmod=0755 images/bin/factory-preview-mcp     /usr/local/bin/factory-preview-mcp
COPY --chmod=0644 images/lib/preview-filter.js       /opt/factory/preview-filter.js
RUN node /opt/factory/preview-filter.js --check /opt/factory/playwright-mcp/cli.js
# The shell convention for state kept in files (state_read, state_move and
# the two-phase intents): SOURCED by the pod scripts from this one path.
COPY --chmod=0644 images/lib/state.sh                /usr/local/lib/factory/state.sh
COPY --chmod=0755 images/entrypoint.sh               /opt/factory/entrypoint.sh

EXPOSE 22
ENTRYPOINT ["/opt/factory/entrypoint.sh"]
