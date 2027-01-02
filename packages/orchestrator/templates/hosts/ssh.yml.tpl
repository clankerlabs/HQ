# Written by `hq init host --profile ssh`.
#
# A server you already run, on any cloud or none: the engine logs in over ssh
# and configures it. Nothing here names a vendor or needs a vendor's token.
#
# What you provide:
%%?terraform%%#   - the Terraform folder named below, applied: one of its outputs is the server;
#   - an Ubuntu 24.04 server reachable over ssh as `transport.ssh.user` (root,
#     or a user with passwordless sudo), whose own firewall allows TCP/22, 80
#     and 443;
#   - one wildcard record `*.%%zone%%` at your DNS host, pointing at it;
#   - the ssh keypair the engine logs in with, stored under the two names below.
id: %%id%%
namePrefix: %%id%%

%%?noTerraform%%# The engine creates nothing (`existing`), runs pods with Compose on the
%%?noTerraform%%# server's Docker, and reaches it over ssh.
%%?terraform%%# Your Terraform folder declares the server. You apply it; the engine reads one
%%?terraform%%# output, runs pods with Compose on the server's Docker, and reaches it over ssh.
%%?terraform%%terraform:
%%?terraform%%  # The folder you run `apply` in, from this file's folder.
%%?terraform%%  infra: { dir: %%terraformDir%% }
%%?terraform%%
machine:
%%?noTerraform%%  provider: existing
%%?terraform%%  provider: terraform
%%?terraform%%  terraform:
%%?terraform%%    folder: infra
%%?terraform%%    # The output that holds the server's address.
%%?terraform%%    addressOutput: %%terraformOutput%%
  firewall:
    # You confirm that sshd answers on the public address; your own firewall
    # is what actually opens it.
    ssh: true

runtime: compose

transport:
  provider: ssh
  ssh:
%%?address%%    address: %%address%%
    user: %%sshUser%%
    keyFrom:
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
  # Nobody else reaches the pods over a network of the host's; a pod is
  # reached with the ssh line `container provision` prints.
  provider: none

secrets:
  provider: orchestrator

state:
%%?stateFile%%  # A folder on the machine that runs the verbs ($XDG_DATA_HOME/hq/state): back
%%?stateFile%%  # it up, and `hq state move` it to a bucket when a second machine or a CI
%%?stateFile%%  # runner must open it.
%%?stateFile%%  backend: file
%%?stateS3%%  backend: s3
%%?stateS3%%  region: %%region%%
%%?stateS3%%  # Yours alone among all of S3's buckets; the first write makes it.
%%?stateS3%%  bucket: %%stateBucket%%
%%?stateR2%%  backend: r2
%%?stateR2%%  accountId: %%account%%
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
