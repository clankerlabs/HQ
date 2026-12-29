# Written by `hq init host --profile kind`.
#
# A kind cluster on the machine you run hq on is the host: no server, no DNS
# zone, no ssh key and no registry. `hq host up` makes the cluster
# (`hq-%%id%%`) in this machine's Docker when none exists, with the kind
# release and node image this engine pins, and keeps its kubeconfig in the
# host's folder (your own `~/.kube/config` is left alone). Pods are the same
# Kubernetes objects a cloud cluster runs. Every name is under `localhost`,
# on this machine's loopback only (`http://<pod>.localhost`).
#
# What you provide: Docker Engine, usable by the user who runs hq, with room
# for one more container (the cluster's node: about 1 GB of memory at rest).
id: %%id%%
namePrefix: %%id%%

# The engine makes a kind cluster on this machine (`kind`), runs pods as
# Kubernetes objects in it, and reaches it over the cluster's API (`kube`).
machine:
  provider: kind
%%?port%%  kind:
%%?port%%    # 80 is taken on this machine: the names answer on this port instead.
%%?port%%    port: %%port%%

runtime: kubernetes

transport:
  provider: kube

ingress:
  # Nothing is published: the cluster's web answers on 127.0.0.1 alone.
  provider: none

dns:
  # Every name under `localhost` already is this machine: no record to write.
  provider: manual
  zones: [localhost]

access:
  # Nobody else reaches it: you are at the machine.
  provider: none

secrets:
  provider: orchestrator

state:
  provider: orchestrator
  orchestrator:
    # A folder on this machine (`~/.config`): back it up, and move it to a
    # bucket when the host moves to a server.
    backend: file
    app: %%app%%

%%?gateway%%# The sign-in and the pods' coordination server, a workload of the cluster. The
%%?gateway%%# GitHub App it acts as is created by `hq setup github-app`; it is
%%?gateway%%# what gives a pod git access.
%%?gateway%%gateway:
%%?gateway%%  host: gateway.localhost
%%?gateway%%  imageTag: %%gatewayTag%%
%%?managers%%  # Who may connect apps for the team, and change who may do what on the board.
%%?managers%%  defaultManagers: [%%managers%%]
%%?gateway%%  app:
%%?gateway%%    # The web app people sign in through, served by this host (app.localhost).
%%?gateway%%    serve: host

image:
  # Built on this machine by `hq host images`, never pulled.
  namespace: localhost/hq
