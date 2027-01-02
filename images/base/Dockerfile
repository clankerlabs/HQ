# <imageNamespace>/factory-base -- the GENERIC developer-container image
# (the namespace is `replica.json`'s). Build from the repository root:
#
#   docker build -f images/base/Dockerfile -t factory-base:dev .
#   docker build -f images/base/Dockerfile --target slim -t factory-base-slim:dev .
#
# TWO IMAGES, from one distro stage (`os`), with the engine's own files (`engine`) as the last layer of each:
#
#   slim          the distro, Node and pnpm, git, sshd, tmux, the developer user and the
#                 engine's own scripts (the entrypoint, the pod commands, the coordinator and
#                 `hq`). It carries NO tool a developer chooses: no agent, no browser, no
#                 Docker, no Tailscale, no database. A pod that asks for Claude Code only
#                 builds `FROM` this and installs that Feature (`hq features build`). Under
#                 300 MB compressed (tests/image-size.net.test.ts holds it).
#   factory-base  the default image, the last stage: the same distro plus every Dev Container Feature of
#                 images/features/src, each installed by its own install.sh (images/features/install-feature.sh
#                 runs it the way the specification says), one layer each. The same scripts
#                 build any subset of them onto slim, so one definition serves both.
#
# NOTHING about a particular repo is here: no node_modules, no server_dist, no Procfile, no
# container.json. An adopter builds `FROM <imageNamespace>/factory-base:6` for its own layer and
# inherits the ENTRYPOINT; the manifest says the rest.
#
# The Debian release is PINNED: the Features' tailscale and docker apt sources
# name `bookworm`, and the postgres Feature's `postgresql-15` is bookworm's major (the
# schema's FACTORY_BASE_POSTGRES_MAJOR). `node:22-slim` moves to the next release on
# its own schedule, and the day it does those lines would break in different ways.
# The digest is the multi-platform index of `node:22-bookworm-slim` as the
# registry serves it; bump it deliberately (the tag moves, the
# digest does not). apps/gateway/Dockerfile names the SAME digest.
# BASE_REGISTRY is only WHERE that digest is pulled from (a host spec's
# `image.baseRegistry`; Docker Hub by default): a mirror that serves the same
# index (`mirror.gcr.io/library`, `public.ecr.aws/docker/library`) avoids Docker
# Hub's pull limit, and one that serves anything else fails the pull, because
# the digest is the content's own hash. The index holds amd64 and arm64, so the
# image builds for both from this one line.
ARG BASE_REGISTRY=docker.io/library

# THE MACHINE'S EGRESS (`hq host images`, packages/orchestrator/src/host/images.ts): a machine
# that reaches the internet through a proxy of its own gives the build the proxy as Docker's
# predefined build arguments (HTTPS_PROXY, NO_PROXY and their lower-case twins: never kept in
# the image or its history) and its certificate authority as the build context `egress` (a
# folder holding `ca.crt`). The stage below is that context's default, an empty folder, so a
# build without it (the image pipeline, a hand build) is the plain one.
FROM scratch AS egress

FROM ${BASE_REGISTRY}/node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS os

# The machine's CA, FIRST: every download below trusts it. It joins the system store when
# ca-certificates is installed (the package's own trigger reads /usr/local/share/ca-certificates);
# until then apt alone fetches, over HTTPS with that CA (a proxy may only tunnel, and only HTTPS
# is checked against the CA), and Node's tools read it from NODE_EXTRA_CA_CERTS, which the build
# names only when a CA is given.
ARG NODE_EXTRA_CA_CERTS
COPY --from=egress . /usr/local/share/ca-certificates/hq-egress/
RUN if [ -f /usr/local/share/ca-certificates/hq-egress/ca.crt ]; then \
      sed -i 's/^URIs: http:/URIs: https:/' /etc/apt/sources.list.d/debian.sources \
      && echo 'Acquire::https::CAInfo "/usr/local/share/ca-certificates/hq-egress/ca.crt";' > /etc/apt/apt.conf.d/00hq-egress-ca; \
    fi

# `org.opencontainers.image.source` is NOT set here: the HQ image pipeline
# (`.github/actions/build-images`) passes the repository it runs in as a label, so
# an HQ's image links to that HQ and takes its visibility.
# `replicator.image` marks an image the engine ships: on a machine the engine does not own,
# only images with it are ever pruned.
LABEL org.opencontainers.image.description="factory-base-slim: the base of a developer container, with no tool a developer chooses (Dev Container Features add those)" \
      org.opencontainers.image.licenses="Apache-2.0" \
      replicator.image="1"

# Every apt install of the base in ONE place: what the engine's own scripts and an ssh session need,
# and nothing a developer chooses (those are Features: python, mosh, tailscale, ...). jq is
# load-bearing: the entrypoint reads the resolved manifest with it, and so does every Feature's
# install script. iproute2 is the entrypoint's; util-linux's setpriv (already here) runs the pod's
# daemons under their own group.
RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl wget \
    openssh-server \
    sudo \
    vim nano htop procps \
    iproute2 \
    ca-certificates \
    gnupg \
    jq \
    tmux \
    && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/00hq-egress-ca

# A UTF-8 locale on both ends of an ssh session (mosh, the Feature, refuses to start without one).
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8

# EVERY DOWNLOAD of the images is named in a pin file: this stage downloads nothing but Debian's
# own packages (images/sources.json `tools`), and each Feature names the downloads of its own in
# the sources.json beside its install.sh (images/features/src/<id>/sources.json), which its script reads
# with `jq`. Neither a Dockerfile nor a script writes a URL of its own (tests/image-sources.test.ts),
# and `hq egress hosts` computes the hosts a build reaches from those files.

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

# pnpm, the one package manager (docs/standard.md), through corepack, which ships
# with Node. Two uses:
#   - a repository a pod holds: its package.json pins its own version in
#     `packageManager`, and corepack fetches exactly that one on first use (the
#     registry is on the egress baseline);
#   - the Features that install a tool from the registry (claude-code, codex, ...): each
#     installs its own, with the version its option pins, into one directory
#     (FACTORY_TOOLS_DIR) with their commands in /usr/local/bin, so they are on PATH for
#     every user and every kind of session. A tool's install script runs only when the
#     Feature allows it by name (--allow-build): nothing else executes at build time.
ARG PNPM_VERSION=10.28.0
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    FACTORY_TOOLS_DIR=/opt/factory/tools
RUN corepack enable pnpm \
    && corepack install --global "pnpm@${PNPM_VERSION}" \
    && pnpm --version | grep -qx "${PNPM_VERSION}"

# The one engine file a Feature's install reads (preview-browser checks its patch with it), so it is here and
# not with the engine's other files below.
RUN mkdir -p /opt/factory
COPY --chmod=0644 images/lib/preview-filter.js /opt/factory/preview-filter.js

# ── the engine's own files ───────────────────────────────────────────────────────────────────────
# Everything below comes from this repository and changes with almost every commit; the distro above and the
# Features change rarely. So these files are gathered under /out here and laid over an image as its LAST
# layer: a new release rebuilds that one small layer, a registry stores it once, and a host pulls it alone.
# Before the Features (as they once were) they made every release install and ship all of them again.
FROM os AS engine
# Every folder first: a COPY with --chmod gives that mode to the folders it creates, and laying /out over an
# image gives its folders' modes to the image's own (a 0644 /usr/local/lib locks the developer out of npm).
RUN mkdir -p /out/opt/factory /out/usr/local/bin /out/usr/local/lib/factory

# The coordinator CLI (coordination). The entrypoint writes the shared root's .mcp.json
# (factory-gateway mcp) ONLY under `coordination:`.
# It is built from `packages/coordinator/` in this same commit, so a pod's client and the
# server it talks to (the gateway image the same release publishes) are one
# source tree. Only bin/, src/ and package.json (the version, the board pin and the
# ES-module type): the client needs node and nothing from node_modules
# (workerd is the server's alone, and a different program: apps/gateway/src/server/cli.ts).
COPY packages/coordinator/bin /out/opt/coordinator/bin
COPY packages/coordinator/src /out/opt/coordinator/src
COPY packages/coordinator/package.json /out/opt/coordinator/package.json
# The one file of the shared package it reads: the lifecycle kit, at the same relative place as in a checkout.
COPY packages/common/src/core/lifecycle.ts /out/opt/common/src/core/lifecycle.ts
COPY packages/common/package.json /out/opt/common/package.json
# The shared root's one tool-server file (images/workspace, data): what the entrypoint
# seeds /workspace with in a pod: the parameterised MCP file. The agent rules and
# skills are the HQ's, not the pod's.
COPY images/workspace      /out/opt/factory/workspace
# `coordinator` (this repository's coordination CLI) goes on PATH by symlink rather than by a `PATH=` line in the env
# file: the env file is also read by the app's dotenv loader, which would
# take `PATH='...':$PATH` as a literal string. A binary on PATH is not an env
# var, so `env | grep -c GATEWAY` stays 0 without `coordination:`.
RUN chmod 755 /out/opt/coordinator/bin/coordinator.mjs \
    && ln -s /opt/coordinator/bin/coordinator.mjs /out/usr/local/bin/coordinator

# `hq`, the one command (packages/hq): it routes each verb to the coordinator or the engine and
# does nothing else. It finds the coordinator next to itself (/opt/hq/../coordinator); the pod
# carries no engine, so an engine verb says so and exits 2. Node runs its TypeScript as it is; no node_modules.
COPY packages/hq/bin /out/opt/hq/bin
COPY packages/hq/src /out/opt/hq/src
COPY packages/hq/package.json /out/opt/hq/package.json
RUN chmod 755 /out/opt/hq/bin/hq.mjs \
    && ln -s /opt/hq/bin/hq.mjs /out/usr/local/bin/hq
# `sudo` is this one first: it is what gives a setup command root, and hands every other call to the real one.
RUN ln -s factory-sudo /out/usr/local/bin/sudo

# The generic entrypoint and the commands it installs on PATH. The three
# pod commands: factory-pod-front and factory-pod-select run in
# the pod's `net` container (the front door needs iptables + ip6tables,
# which the tailscale Feature installs beside the client the container joins the
# tailnet with), factory-select in any member as the developer. The supervision pair:
# factory-restart-window is the ONE restart primitive and
# factory-watchdog the window factory-start opens beside `sync`.
COPY --chmod=0755 images/bin/factory-authorized-keys /out/usr/local/bin/factory-authorized-keys
COPY --chmod=0755 images/bin/factory-start           /out/usr/local/bin/factory-start
COPY --chmod=0755 images/bin/factory-sync            /out/usr/local/bin/factory-sync
COPY --chmod=0755 images/bin/factory-git-credential  /out/usr/local/bin/factory-git-credential
COPY --chmod=0755 images/bin/factory-gateway       /out/usr/local/bin/factory-gateway
COPY --chmod=0755 images/bin/factory-brokerd       /out/usr/local/bin/factory-brokerd
COPY --chmod=0755 images/bin/factory-acp           /out/usr/local/bin/factory-acp
COPY --chmod=0755 images/bin/factory-status-resend /out/usr/local/bin/factory-status-resend
COPY --chmod=0755 images/bin/factory-gh            /out/usr/local/bin/factory-gh
COPY --chmod=0755 images/bin/factory-auto-sync       /out/usr/local/bin/factory-auto-sync
COPY --chmod=0755 images/bin/factory-restart-window  /out/usr/local/bin/factory-restart-window
COPY --chmod=0755 images/bin/factory-watchdog        /out/usr/local/bin/factory-watchdog
COPY --chmod=0755 images/bin/factory-try             /out/usr/local/bin/factory-try
COPY --chmod=0755 images/bin/factory-pod-front       /out/usr/local/bin/factory-pod-front
COPY --chmod=0755 images/bin/factory-pod-select      /out/usr/local/bin/factory-pod-select
COPY --chmod=0755 images/bin/factory-pod-connections /out/usr/local/bin/factory-pod-connections
COPY --chmod=0755 images/bin/factory-select          /out/usr/local/bin/factory-select
COPY --chmod=0755 images/bin/factory-sudo            /out/usr/local/bin/factory-sudo
COPY --chmod=0755 images/bin/factory-preview-mcp     /out/usr/local/bin/factory-preview-mcp
# The shell convention for state kept in files (state_read, state_move and
# the two-phase intents): SOURCED by the pod scripts from this one path.
COPY --chmod=0644 images/lib/state.sh                /out/usr/local/lib/factory/state.sh
COPY --chmod=0755 images/entrypoint.sh               /out/opt/factory/entrypoint.sh

# ── slim: the distro and the engine's own files ──────────────────────────────────────────────────
FROM os AS slim
COPY --from=engine /out/ /

EXPOSE 22
ENTRYPOINT ["/opt/factory/entrypoint.sh"]

# ── the default image: the distro plus every Feature ───────────────────────────────────────────────────
# The last stage is what `docker build` makes without a --target, and what the HQ pipeline
# publishes as factory-base. Each Feature of images/features/src is installed by its own install.sh through
# images/features/install-feature.sh, one layer each, from the build's own context (a bind mount: the
# Features are not kept in the image). The options it passes are the Feature's defaults, except
# Tailscale's minimum, which images/base/tailscale.pin.json holds for the host check and
# `doctor` too. A Feature's `containerEnv` is an ENV below it (tests/features-default-image.test.ts
# holds both lists to the folder). The slim stage above is what a pod that asks for only some of
# them builds from (`hq features build`).
FROM os AS factory-base
LABEL org.opencontainers.image.description="factory-base: the generic developer-container image, with Claude Code, Codex and the Antigravity CLI"

# A build argument does not carry into a later stage: the machine's CA (see `os`) is named again,
# so the Features' downloads in this stage trust it as well (images/features/src/*/install.sh).
ARG NODE_EXTRA_CA_CERTS

COPY images/base/tailscale.pin.json /tmp/factory-pins/tailscale.pin.json
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/tailscale \
      "minVersion=$(jq -er '.minVersion' /tmp/factory-pins/tailscale.pin.json)" \
    && rm -rf /tmp/factory-pins
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/inner-docker
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/mosh
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/overmind
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/antigravity
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/claude-code
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/codex
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/board-cli
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/tsx
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/local-ci
ENV FACTORY_PG_MAJOR=15
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/postgres
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/python
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/factory/browsers
RUN --mount=type=bind,source=images/features,target=/tmp/factory-features \
    /tmp/factory-features/install-feature.sh /tmp/factory-features/src/preview-browser

# The engine's own files, after every Feature: see `engine` above.
COPY --from=engine /out/ /
EXPOSE 22
ENTRYPOINT ["/opt/factory/entrypoint.sh"]

# The engine commit the image was built from. The release sets the label itself; `hq host images`
# passes the commit as this argument. Last of the default image, so a new commit rebuilds nothing but this label.
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
