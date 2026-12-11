# Written by `orchestrator init host --profile aws`.
#
# One AWS account holds everything: the instance, its firewall, a static
# address, one wildcard DNS record, and the state. The engine uses the
# credentials your shell or runner already has (a role or a profile); no key
# is stored unless you add `compute.aws.credentialsFrom`.
id: %%id%%
namePrefix: %%id%%

compute:
  provider: aws
  aws:
    region: %%region%%
    instanceType: %%instanceType%%
  firewall:
    # The first setup logs in over ssh on the public address.
    ssh: true
    # 80 and 443, for the web names and their certificates.
    web: true
  # Created by the first `host up` and stored under these two names.
  sshKeyFrom:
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
  provider: ssh-direct

secrets:
  provider: orchestrator

state:
  provider: orchestrator
  orchestrator:
    backend: aws
    region: %%region%%
    app: %%app%%
%%?gateway%%
%%?gateway%%# The sign-in and the pods' coordination server, run on this host. The
%%?gateway%%# GitHub App it acts as is created by `orchestrator setup github-app`.
%%?gateway%%gateway:
%%?gateway%%  host: api.%%zone%%
%%?gateway%%  imageTag: %%gatewayTag%%
%%?gatewayAppOnHost%%  app:
%%?gatewayAppOnHost%%    # The host serves the web app people sign in through, out of the same image.
%%?gatewayAppOnHost%%    serve: host

image:
  # The registry namespace of the images this host pulls: the one your own image pipeline pushes to.
  # `gateway.image` and `image.netImage` default from it.
  namespace: %%imageNamespace%%
%%?privateImages%%  # The images this host pulls are private: a registry read token, stored under this name.
%%?privateImages%%  pull:
%%?privateImages%%    tokenFrom: secret:ghcrPullToken
