# Written by `hq init host --profile hetzner`.
#
# The reference host: a Hetzner server with NO public port, web traffic
# through an outbound Cloudflare tunnel, DNS in Cloudflare, ssh over a
# Tailscale tailnet, the state in a bucket in the Cloudflare account.
id: %%id%%
namePrefix: %%id%%

# What the engine creates (a server), how pods run on it (Compose on its
# Docker) and how the engine reaches it (ssh, over the tailnet below).
machine:
  provider: hetzner
  hetzner:
    serverType: %%serverType%%
    location: %%location%%
    image: ubuntu-24.04
    tokenFrom: secret:hetznerToken

runtime: compose

transport:
  provider: ssh
  ssh:
    # Created by the first `host up` and stored under these two names.
    keyFrom:
      privateKey: secret:hostSshPrivateKey
      publicKey: secret:hostSshPublicKey

ingress:
  provider: cloudflare-tunnel
  accountId: %%account%%
  tokenFrom: secret:cloudflareApiKey

dns:
  provider: cloudflare
  zones: [%%zone%%]
  tokenFrom: secret:cloudflareApiKey

access:
  provider: tailscale
  tailscale:
    # Define this tag in your tailnet policy (`tagOwners`) first.
    tag: %%tag%%
    oauthFrom:
      clientId: secret:tailscaleOAuthClientId
      clientSecret: secret:tailscaleOAuthClientSecret

secrets:
  provider: orchestrator

state:
  # A bucket in the Cloudflare account above.
  backend: r2
  accountId: %%account%%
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
