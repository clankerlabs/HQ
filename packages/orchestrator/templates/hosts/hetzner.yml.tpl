# Written by `orchestrator init host --profile hetzner`.
#
# The reference host: a Hetzner server with NO public port, web traffic
# through an outbound Cloudflare tunnel, DNS in Cloudflare, ssh over a
# Tailscale tailnet, the state in a bucket in the Cloudflare account.
id: %%id%%
namePrefix: %%id%%

compute:
  provider: hetzner
  hetzner:
    serverType: %%serverType%%
    location: %%location%%
    image: ubuntu-24.04
    tokenFrom: secret:hetznerToken
  # Created by the first `host up` and stored under these two names.
  sshKeyFrom:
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
  provider: orchestrator
  orchestrator:
    accountId: %%account%%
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
