# gateway as a host service: `docker run` it, or a compose service on a host
# that fronts it with a TLS proxy. State lives in /data (mount a volume);
# secrets arrive as files named by *_FILE variables, e.g.
#   GATEWAY_GITHUB_APP_KEY_FILE=/run/secrets/gateway_app_key
#   GATEWAY_BROKER_SECRET_FILE=/run/secrets/gateway_broker_secret
# and reach only the workerd process's environment, never a file it renders.
#
# Build context: the REPO ROOT, because the image also carries the web app
# (apps/client/), built here from its own lockfile:
#   docker build -f apps/gateway/Dockerfile -t gateway .
# apps/gateway/Dockerfile.dockerignore is this file's own allow-list (BuildKit reads
# `<Dockerfile>.dockerignore` before the root one): every COPY source below is
# named there and nothing else enters the context.
#
# THE WEB APP is in the image at /app/web and is OFF by default: the server
# serves it, on a second port, only when GATEWAY_APP_DIR names that directory
# (a host spec's `gateway.app.serve: host`; lib/serve.mjs "The web app"). An
# image started without it behaves exactly as one that never carried the app.

# The three stages start from ONE pinned digest (the multi-platform index of
# `node:22-bookworm-slim`, amd64 and arm64; images/base/Dockerfile names the same).
# BASE_REGISTRY is only where it is pulled from (`image.baseRegistry`): the digest
# never changes, so a mirror that serves anything else fails the pull.
ARG BASE_REGISTRY=docker.io/library

# THE MACHINE'S EGRESS (`hq host images`, packages/orchestrator/src/host/images.ts), as in
# images/base/Dockerfile: the proxy arrives as Docker's predefined build arguments and the
# machine's CA as the build context `egress`, whose default (this stage) is an empty folder.
# Every stage copies it first; Node's tools read it from NODE_EXTRA_CA_CERTS, which the build
# names only when a CA is given, and apt, before ca-certificates is in, fetches over HTTPS with it.
FROM scratch AS egress

# ── stage 1: the web app, as a hosted static platform is given it ────────────
# `vite build` output plus the app's worker and header rules, UNMODIFIED: the
# directory deploy.yml publishes, minus the origin it stamps into the worker
# (the server binds the gateway's origin instead).
FROM ${BASE_REGISTRY}/node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS app
ARG NODE_EXTRA_CA_CERTS
COPY --from=egress . /usr/local/share/ca-certificates/hq-egress/
# The app's dev dependencies include a browser driver for its own tests; the
# build needs none of its browsers.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /build
# The build reads this replica's documentation URL from here.
COPY replica.json ./
# The app links the shared kit (@clankerlabs/common, ../../packages/common): sources only, as build input.
COPY packages/common/package.json /build/packages/common/package.json
COPY packages/common/src /build/packages/common/src
COPY apps/client/package.json apps/client/pnpm-lock.yaml apps/client/pnpm-workspace.yaml ./apps/client/
# pnpm through corepack (it ships with Node): the version, and its hash, are the ones
# apps/client/package.json pins in `packageManager`.
RUN export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
 && corepack enable pnpm && cd apps/client && pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY apps/client/index.html apps/client/vite.config.ts apps/client/tsconfig.json ./apps/client/
COPY apps/client/brands ./apps/client/brands
COPY apps/client/src ./apps/client/src
COPY apps/client/pages/_worker.js apps/client/pages/_headers ./apps/client/pages/
RUN cd apps/client \
 && pnpm run build \
 && test -f dist/index.html \
 && cp pages/_worker.js pages/_headers dist/

# ── stage 2: the server's bundle ─────────────────────────────────────────────
# dist/gateway.js: src/index.js and everything it imports, as the one module
# workerd embeds (apps/gateway/scripts/build.mjs). Built with the dev dependencies
# (esbuild); the final stage installs the runtime ones only and copies the bundle.
FROM ${BASE_REGISTRY}/node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS server
ARG NODE_EXTRA_CA_CERTS
COPY --from=egress . /usr/local/share/ca-certificates/hq-egress/
# The unit sits where it does in the repository, because it links the shared package
# (`@clankerlabs/common`, ../../packages/common): only its sources are needed, as build
# input (esbuild bundles them); the sign-in libraries they import come from this unit's own
# install (scripts/build.mjs).
WORKDIR /build/apps/gateway
COPY packages/common/package.json /build/packages/common/package.json
COPY packages/common/src /build/packages/common/src
COPY packages/coordinator/package.json /build/packages/coordinator/package.json
COPY packages/coordinator/src /build/packages/coordinator/src
COPY apps/gateway/package.json apps/gateway/pnpm-lock.yaml apps/gateway/pnpm-workspace.yaml ./
RUN export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
 && corepack enable pnpm \
 && pnpm install --frozen-lockfile
COPY apps/gateway/src ./src
# lib/: the plain-JavaScript modules src/ shares with the launcher (the state-machine kit,
# the gate checks). The whole folder, so a new import from src/ cannot
# be missing from the build; the bundler takes only what src/ imports.
COPY apps/gateway/lib ./lib
COPY apps/gateway/scripts ./scripts
RUN pnpm run build && test -f dist/gateway.js

# ── stage 3: the server ──────────────────────────────────────────────────────
FROM ${BASE_REGISTRY}/node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

# `org.opencontainers.image.source` is set by the release, to the repository it was built from.
# `replicator.image` marks an image the engine ships: on a machine the engine does not own,
# only images with it are ever pruned.
LABEL org.opencontainers.image.description="factory-gateway: the host's gateway server, with the web app it can serve" \
      org.opencontainers.image.licenses="Apache-2.0" \
      replicator.image="1"

ARG NODE_EXTRA_CA_CERTS
COPY --from=egress . /usr/local/share/ca-certificates/hq-egress/
RUN if [ -f /usr/local/share/ca-certificates/hq-egress/ca.crt ]; then \
      sed -i 's/^URIs: http:/URIs: https:/' /etc/apt/sources.list.d/debian.sources \
      && echo 'Acquire::https::CAInfo "/usr/local/share/ca-certificates/hq-egress/ca.crt";' > /etc/apt/apt.conf.d/00hq-egress-ca; \
    fi

# workerd verifies GitHub's TLS against the system CA store (the machine's CA joins it here).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/00hq-egress-ca

WORKDIR /app
COPY apps/gateway/package.json apps/gateway/pnpm-lock.yaml apps/gateway/pnpm-workspace.yaml ./
# Installed with the pnpm that package.json pins; pnpm's store and corepack's download
# are removed in the same layer, so the image keeps node_modules and nothing else.
RUN export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
 && corepack enable pnpm \
 && pnpm install --frozen-lockfile --prod \
 && rm -rf /root/.cache /root/.local/share/pnpm
COPY apps/gateway/bin ./bin
COPY apps/gateway/lib ./lib
# src/ stays for the app worker's own modules (src/app/, embedded from source);
# the server itself runs the bundle.
COPY apps/gateway/src ./src
COPY --from=server /build/apps/gateway/dist ./dist
COPY apps/gateway/workerd.capnp ./
# The built app: read-only to the server's user, served only when asked for.
COPY --from=app /build/apps/client/dist ./web
RUN ln -s /app/bin/gateway-server.mjs /usr/local/bin/gateway-server \
 && useradd --uid 10001 --create-home gateway \
 && mkdir /data && chown gateway:gateway /data

USER gateway
ENV GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=8787 \
    GATEWAY_DATA=/data
VOLUME /data
# 8787: the gateway. 8788: the web app, when GATEWAY_APP_DIR=/app/web turns it on.
EXPOSE 8787 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["gateway-server"]
CMD ["serve"]

# The engine commit the image was built from. The release sets the label itself; `hq host images`
# passes the commit as this argument. Last, so a new commit rebuilds nothing but this label.
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
