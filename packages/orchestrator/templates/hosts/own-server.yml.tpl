# Written by `orchestrator init host --profile own-server`.
#
# A server you already run, on any cloud or none: the engine logs in over ssh
# and configures it. Nothing here names a vendor or needs a vendor's token.
#
# What you provide:
#   - an Ubuntu 24.04 server reachable over ssh as `sshUser` (root, or a user
#     with passwordless sudo), whose own firewall allows TCP/22, 80 and 443;
#   - one wildcard record `*.%%zone%%` at your DNS host, pointing at it;
#   - the ssh keypair the engine logs in with, stored under the two names below.
id: %%id%%
namePrefix: %%id%%

compute:
  provider: existing-host
  existingHost:
    address: %%address%%
    sshUser: %%sshUser%%
  firewall:
    # You confirm that sshd answers on the public address; your own firewall
    # is what actually opens it.
    ssh: true
  sshKeyFrom:
    privateKey: secret:hostSshPrivateKey
    publicKey: secret:hostSshPublicKey

ingress:
  # The server answers 80 and 443 itself and gets a certificate per name.
  provider: direct
  tls:
    email: %%email%%

dns:
  # Nothing is written for you: the wildcard record above covers every name.
  provider: manual
  zones: [%%zone%%]

access:
  provider: ssh-direct

secrets:
  provider: orchestrator

state:
  provider: orchestrator
  orchestrator:
%%?stateLocal%%    # A folder on the machine that runs the verbs (`~/.config`): back it up,
%%?stateLocal%%    # and move to a bucket when a second machine or a CI runner must open it.
%%?stateLocal%%    backend: local
%%?stateAws%%    backend: aws
%%?stateAws%%    region: %%region%%
%%?stateCloudflare%%    backend: cloudflare
%%?stateCloudflare%%    accountId: %%account%%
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
