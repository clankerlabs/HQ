# Written by `hq init host --profile aws`.
#
# One AWS account holds everything: the instance, its firewall, a static
# address, one wildcard DNS record, and the state. The engine uses the
# credentials your shell or runner already has (a role or a profile); no key
# is stored unless you add `machine.aws.credentialsFrom`.
id: %%id%%
namePrefix: %%id%%

# What the engine creates (an instance), how pods run on it (Compose on its
# Docker) and how the engine reaches it (ssh).
machine:
  provider: aws
  aws:
    region: %%region%%
    instanceType: %%instanceType%%
  firewall:
    # The engine logs in over ssh on the public address.
    ssh: true
    # 80 and 443, for the web names and their certificates.
    web: true

runtime: compose

transport:
  provider: ssh
  ssh:
    # Created by the first `host up` and stored under these two names.
    keyFrom:
      privateKey: secret:hostSshPrivateKey
      publicKey: secret:hostSshPublicKey

ingress:
  provider: direct
  tls:
    email: %%email%%

dns:
  # One wildcard record per zone, kept by the host itself. The hosted zone
  # must already exist in this account.
  provider: route53
  zones: [%%zone%%]
  route53:
    hostedZoneId: %%hostedZone%%

access:
  # Nobody else reaches the pods over a network of the host's; a pod is
  # reached with the ssh line `container provision` prints.
  provider: none

secrets:
  provider: orchestrator

state:
  backend: s3
  region: %%region%%
  # Yours alone among all of S3's buckets; the first write makes it.
  bucket: %%stateBucket%%
  app: %%app%%
%%?gateway%%
%%?gateway%%# The sign-in and the pods' coordination server, run on this host. The
%%?gateway%%# GitHub App it acts as is created by `hq setup github-app`.
%%?gateway%%gateway:
%%?gateway%%  host: api.%%zone%%
%%?gateway%%  imageTag: %%gatewayTag%%
%%?managers%%  # Who may connect apps for the team, and change who may do what on the board.
%%?managers%%  defaultManagers: [%%managers%%]
%%?gateway%%  # A person may let their own agents reach one more site for an hour, when an agent asks. `false`: only
%%?gateway%%  # `egress.allow` in this file does.
%%?gateway%%  peopleMayAllow: true
%%?gatewayAppOnHost%%  app:
%%?gatewayAppOnHost%%    # The host serves the web app people sign in through, out of the same image.
%%?gatewayAppOnHost%%    serve: host

image:
  # The registry namespace of the images this host pulls: the one your own image pipeline pushes to.
  # `gateway.image` and `image.netImage` default from it.
  namespace: %%imageNamespace%%
  # The repository whose `images.yml` builds and signs them: the host runs an image only with its signature.
  signedBy: %%imageSigner%%
%%?privateImages%%  # The images this host pulls are private: a registry read token, stored under this name.
%%?privateImages%%  pull:
%%?privateImages%%    tokenFrom: secret:ghcrPullToken
