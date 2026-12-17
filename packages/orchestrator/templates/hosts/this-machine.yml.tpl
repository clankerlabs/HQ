# Written by `orchestrator init host --profile this-machine`.
#
# The machine you run hq on is the host: no server, no DNS zone, no ssh key
# and no registry. The engine checks Docker and installs nothing, builds the
# images here (`orchestrator host images`), and serves every name on this
# machine's loopback only, under `localhost` (`http://gateway.localhost`,
# `http://<pod>.localhost`). Nobody else can reach it; that is stage B (a
# tailnet), and moving to a server later is a second host spec.
#
# What you provide: Docker Engine with the compose plugin, usable by the user
# who runs hq (or `runAs: root` below, with sudo that asks no password).
id: %%id%%
namePrefix: %%id%%

compute:
  provider: local
  local:
    runAs: self
%%?port%%    # 80 is taken on this machine: the names answer on this port instead.
%%?port%%    port: %%port%%

ingress:
  # Nothing is published: Traefik answers on 127.0.0.1 alone.
  provider: none

dns:
  # Every name under `localhost` already is this machine: no record to write.
  provider: manual
  zones: [localhost]

access:
  # You are at the machine: `orchestrator container shell` opens a pod.
  provider: local

secrets:
  provider: orchestrator

state:
  provider: orchestrator
  orchestrator:
    # A folder on this machine (`~/.config`): back it up, and move it to a
    # bucket when the host moves to a server.
    backend: local
    app: %%app%%

# The sign-in and the pods' coordination server. The GitHub App it acts as is
# created by `orchestrator setup github-app`; it is what gives a pod git access.
gateway:
  host: gateway.localhost
  imageTag: %%gatewayTag%%
  app:
    # The web app people sign in through, served by this host (app.localhost).
    serve: host

image:
  # Built on this machine by `orchestrator host images`, never pulled:
  # Docker reads `localhost/` as a registry that is this machine.
  namespace: localhost/hq
