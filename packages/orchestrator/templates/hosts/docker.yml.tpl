# Written by `hq init host --profile docker`.
#
# The machine you run hq on is the host: no server, no DNS zone, no ssh key
# and no registry. The engine checks Docker and installs nothing, builds the
# images here (`hq host images`), and serves every name on this
# machine's loopback only, under `localhost` (`http://<pod>.localhost`).
# Nobody else can reach it; that is stage B (a tailnet), and moving to a
# server later is a second host spec.
%%?gateway%%#
%%?gateway%%%%?noTailnet%%# People sign in with GitHub at `app.localhost` (`--gateway`).
%%?tailnet%%# People on your tailnet sign in with GitHub at the gateway's own tailnet name, over HTTPS
%%?tailnet%%# (`--gateway --tailnet`): one device of its own, nothing installed on this machine.
%%?noGateway%%#
%%?noGateway%%# Nobody signs in and nothing is stored: a container clones a public
%%?noGateway%%# repository. The sign-in is a host spec written with `--gateway`.
#
# What you provide: Docker Engine with the compose plugin, usable by the user
# who runs hq (or `runAs: root` below, with hq itself run as root).
id: %%id%%
namePrefix: %%id%%

# The engine creates nothing (`existing`: this machine is yours), runs pods
# with Compose on this machine's Docker, and runs its scripts here (`local`).
machine:
  provider: existing

runtime: compose

transport:
  provider: local
  local:
    runAs: self
%%?port%%    # 80 is taken on this machine: the names answer on this port instead.
%%?port%%    port: %%port%%

ingress:
%%?noTailnet%%  # Nothing is published: Traefik answers on 127.0.0.1 alone.
%%?noTailnet%%  provider: none
%%?tailnet%%  # Traefik still answers on 127.0.0.1 alone. The gateway and the app are served to your tailnet,
%%?tailnet%%  # over HTTPS, by one device of their own (a sidecar of the gateway): no public port, no zone.
%%?tailnet%%  # Switch HTTPS certificates on once in the tailnet's settings (DNS).
%%?tailnet%%  provider: tailnet
%%?tailnet%%  tailnet:
%%?tailnet%%    domain: %%tailnetDomain%%
%%?tailnet%%    # The tailnet's policy must let the OAuth client mint keys for this tag (`hq setup plan`).
%%?tailnet%%    tag: tag:dev-env

dns:
  # Every name under `localhost` already is this machine: no record to write.
  provider: manual
  zones: [localhost]

access:
  # Nobody else reaches it: you are at the machine, and
  # `hq container shell` opens a pod.
  provider: none

secrets:
  provider: orchestrator

state:
%%?stateFile%%  # A folder of this machine ($XDG_DATA_HOME/hq/state): back it up, and carry
%%?stateFile%%  # it to another place with `hq state export` (docs/state.md).
%%?stateFile%%  backend: file
%%?stateEphemeral%%  # This machine is thrown away with the host on it (a CI runner, an agent's
%%?stateEphemeral%%  # sandbox): the state lives in its runtime folder and ends with it, unless
%%?stateEphemeral%%  # `hq state export` takes it along (docs/state.md).
%%?stateEphemeral%%  backend: ephemeral
  app: %%app%%
%%?gateway%%
%%?gateway%%# The sign-in and the pods' coordination server. The GitHub App it acts as is
%%?gateway%%# created by `hq setup github-app`; it is what gives a pod git access.
%%?gateway%%gateway:
%%?gateway%%  host: %%gatewayHost%%
%%?gateway%%  imageTag: %%gatewayTag%%
%%?managers%%  # Who may connect apps for the team, and change who may do what on the board.
%%?managers%%  defaultManagers: [%%managers%%]
%%?gateway%%  # A person may let their own agents reach one more site for an hour, when an agent asks. `false`: only
%%?gateway%%  # `egress.allow` in this file does.
%%?gateway%%  peopleMayAllow: true
%%?gateway%%  app:
%%?gateway%%%%?noTailnet%%    # The web app people sign in through, served by this host (app.localhost).
%%?tailnet%%    # The web app people sign in through, served by this host on the tailnet device's port 8443.
%%?gateway%%    serve: host

image:
  # Built on this machine by `hq host images`, never pulled:
  # Docker reads `localhost/` as a registry that is this machine.
  namespace: localhost/hq
  # Where the build pulls its pinned base image from. Docker Hub unless you
  # name a mirror that serves the same digest, when Docker Hub is out of reach
  # or rate-limited (an agent's sandbox): the digest never changes.
  # baseRegistry: mirror.gcr.io/library
