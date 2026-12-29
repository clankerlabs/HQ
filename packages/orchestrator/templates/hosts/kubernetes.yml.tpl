# Written by `hq init host --profile kubernetes`.
#
# A cluster you already have, on any cloud or none (EKS, GKE, AKS, k3s on a
# server, a kind cluster of your own): the engine reaches its API with the
# kubeconfig your environment provides and makes every object inside it. It
# creates no machine, no node pool and no cluster, and puts nothing outside
# the cluster. Nothing here names a vendor.
#
# What you provide:
#   - a kubeconfig (`KUBECONFIG`, else `~/.kube/config`) with a context named
#     below, whose user holds a token or a client certificate (a user that
#     signs in by running a program, such as `aws eks get-token`, needs
#     `--allow-exec-plugins` when this file is written, because the engine
#     would run it);
#   - a user that may create namespaces, cluster roles and resource
#     definitions, Deployments, StatefulSets, Services, Secrets, claims and
#     Gateway API routes: `hq plan host %%id%%` lists every one;
#   - nodes that enforce NetworkPolicy (a pod's namespace starts with
#     default-deny), and a StorageClass that gives the claims a volume;
#   - one wildcard record `*.%%zone%%` at your DNS host, pointing at the front
#     door (the load balancer's address, or whatever you put in front of it);
#   - the images this host runs, pushed to the registry namespace below
#     (a cluster pulls them: it cannot build them).
id: %%id%%
namePrefix: %%id%%

# The engine creates nothing (`existing`), runs pods as Kubernetes objects,
# and reaches the cluster's API (`kube`).
machine:
  provider: existing

runtime: kubernetes

transport:
  provider: kube
  kube:
    # The context of your kubeconfig for this cluster.
    context: %%context%%
%%?allowExec%%    # The context's user signs in by running a program (`exec`), which the engine then runs inside its stage.
%%?allowExec%%    allowExecPlugins: true

ingress:
  # The front door is Traefik's Gateway, inside the cluster; this says how it
  # is reached from outside it.
  provider: none
%%?clusterIngress%%  cluster:
%%?loadBalancer%%    # The cluster's cloud gives the front door an address (a hostname on some clouds).
%%?loadBalancer%%    loadBalancer: true
%%?tls%%    # The Gateway terminates TLS on 443 with one Secret of its namespace (`%%id%%-system`).
%%?tls%%    tls:
%%?tls%%      secretName: %%tlsSecret%%
%%?certIssuer%%      # cert-manager keeps it: one Certificate for `*.%%zone%%`, by an issuer the cluster already has
%%?certIssuer%%      # (a wildcard name needs one that solves DNS-01). The engine installs and creates none of it.
%%?certIssuer%%      certManager:
%%?certIssuer%%        issuer: %%certIssuer%%
%%?tlsOwn%%      # No issuer named: the Secret is yours to create (`kubectl -n %%id%%-system create secret tls %%tlsSecret%% ...`).
%%?tlsOwn%%      # The HTTPS listener has no certificate until you do.

dns:
  # Nothing is written for you: the wildcard record above covers every name.
  provider: manual
  zones: [%%zone%%]

access:
  # Nobody else reaches the pods over a network of the host's; a pod is
  # opened with `hq container shell`, through the cluster's API.
  provider: none

secrets:
  provider: orchestrator

state:
  provider: orchestrator
  orchestrator:
%%?stateFile%%    # A folder on the machine that runs the verbs ($XDG_DATA_HOME/hq/state): back
%%?stateFile%%    # it up, and `hq state move` it to a bucket when a second machine or a CI
%%?stateFile%%    # runner must open it.
%%?stateFile%%    backend: file
%%?stateS3%%    backend: s3
%%?stateS3%%    region: %%region%%
%%?stateR2%%    backend: r2
%%?stateR2%%    accountId: %%account%%
    app: %%app%%
%%?gateway%%
%%?gateway%%# The sign-in and the pods' coordination server, a workload of the cluster. The
%%?gateway%%# GitHub App it acts as is created by `hq setup github-app`.
%%?gateway%%gateway:
%%?gateway%%  host: api.%%zone%%
%%?gateway%%  imageTag: %%gatewayTag%%
%%?managers%%  # Who may connect apps for the team, and change who may do what on the board.
%%?managers%%  defaultManagers: [%%managers%%]
%%?gateway%%  app:
%%?gateway%%    # The host serves the web app people sign in through, out of the same image.
%%?gateway%%    serve: host

image:
  # The registry namespace of the images this host runs: the one your own image pipeline pushes to.
  # `gateway.image` and `image.netImage` default from it.
  namespace: %%imageNamespace%%
  # The repository whose `images.yml` builds and signs them: the host runs an image only with its signature.
  signedBy: %%imageSigner%%
%%?privateImages%%  # The images this host pulls are private: a registry read token, stored under this name.
%%?privateImages%%  pull:
%%?privateImages%%    tokenFrom: secret:ghcrPullToken
