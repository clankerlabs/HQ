# Quickstart

HQ gives your coding agents a place to work. Start with one repository: it takes one command and no server. Add your
own server when you want places that stay up, and your team when you are ready.

## See it work first

On a Linux machine with the container engine (`docker`), one command makes a container of a public repository, with Claude Code, Codex and the
Antigravity CLI installed in it. It needs no server and no account, and only this machine reaches it. [Install `hq`](#start-with-one-repository), then:

```sh
hq try                       # the first run builds the developer image: 10 to 15 minutes and 15 GB of disk
hq try shell                 # a shell in the container
hq try down --yes            # removes the container with its files, and stops the host
```

`hq try <owner>/<name>` takes a public repository of yours, and starts its app when you say how:

```sh
hq try docker/getting-started-app --setup "npm install" --run "SQLITE_DB_LOCATION=/tmp/todo.db node src/index.js" --serves 3000
```

A repository with a dev-container file of its own needs no flag: its image is built and its commands run as the file
says.

Every flag is in [`try`](cli.md#try). It is experimental, and [Known limits](known-limits.md#a-host-on-this-machine) says what a
host on this machine does not do.

## Start with one repository

Install `hq`. It needs git and Node.js 22.18 or newer, writes under `~/.local` and asks for no password:

```sh
curl -fsSL https://hqrepo.com/install.sh | sh
```

Then, in your repository:

```sh
hq setup repo            # what it found and what it would write; nothing is written
hq setup repo --write
```

Commit the files it writes to the default branch. The next Claude Code cloud session of that repository starts with its tools,
database, environment and dependencies in place. For Codex, or a session with several repositories, add
[one setup line](growing.md#1-one-repository) to the environment. `hq status` says where you are and what comes next.

| When you need                             | Run              | What it adds                                                                              |
| ----------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| Several repositories in one session       | `hq setup fleet` | One set of rules, every repository's skills and one check across them                     |
| Places that stay up when the session ends | `hq setup host`  | Your own server, with a pod for each person: the same repositories, in running containers |
| Other people                              | `hq team add`    | A pod for each of them, and boards where people and agents share the work                 |

[From one repository to your team](growing.md) takes the four steps in order. The rest of this page is the server.

## Your own server, in five commands

This is a server you already run, Ubuntu 24.04, reached over ssh. Run it in your [HQ](hq.md), the repository that
holds your `.hq/` folder:

```sh
hq setup host --profile ssh --host dev --zone example.com --address 203.0.113.7 --email you@example.com --gateway --repo you/app --users you
hq setup host --host dev                      # every credential still missing, by name, then the plan
hq setup host --host dev --approve <digest>   # yes to exactly the plan you read
hq host up --host dev --fleet .hq/factory.yml
hq container provision --host dev --user you --repo .hq/factory.yml
```

The first login of `--users` manages the server: that person sets up the team's connectors (`gateway.defaultManagers` in the host
file; `--managers` names others). The first three commands only write files, list what is missing and take your yes. `host up` is what changes the server, and
you run it yourself. Your HQ has to have [built its images](#build-your-images-first) before that, so push it to a
GitHub repository of your own first: the first command reads that repository from `origin` and names its images in the
host file. For a server the
engine creates, name another profile: `hq profiles` lists them.

What the commands make, piece by piece, is the rest of this page: a dev-container file in each repository, two files
in the `.hq/` folder, the two images your HQ builds, one workflow so that your own CI can run all of it, and the web
app people sign in through. Every pod has Claude Code, Codex and the Antigravity CLI in it, and opens from a phone.

```mermaid
flowchart LR
  a["1 · Dev-container file<br/>in each repository"] --> c
  b["2 · Host spec + fleet file<br/>in your HQ"] --> c
  b --> i["Your images<br/>built by your HQ's Images workflow<br/><i>once, before the first host</i>"]
  c["3 · One workflow<br/>that calls the reusable workflow"] --> d["host-up<br/><i>the owner, once</i>"]
  i --> d
  d --> e["provision<br/><i>each engineer</i>"]
  e --> f["A pod per engineer<br/>public name · private address · ssh per repo"]
```

All of it is in your own accounts. What that means, and what the project never holds, is in
[Bring your own cloud](byoc.md).

## Pick the shape of your host

Not sure what this place can do? `hq where` asks it, changes nothing, and says which place to use and the next
command: whether the container engine starts a container here, the proxy and CA the machine runs with, which hosts it can reach,
whether the home folder survives, and whether a browser is here ([`where`](cli.md#where)).

Every shape that signs people in needs a GitHub account: the sign-in is a GitHub App that one command
creates with a single approval in a browser on any device, so it asks you for no key. What
differs is where the machine runs and what you create to reach it:

| Shape                                   | Accounts besides GitHub                                                                                                              | Credentials you create                                                                                                   | What it gives you                                                                                                                                                                                                                                                           |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **This machine** (`--profile docker`)   | None, and no server: the computer you run `hq` on, Linux with the container engine                                                   | None for one container of a public repository; with the sign-in, the GitHub App's one approval                           | Names under `localhost` that only this machine reaches, and the images built on it. **Experimental:** one container of a public repository, with no sign-in, is what has run ([`hq try`](#see-it-work-first) does it in one command, [below](#on-this-machine) is by hand). |
| **Reference** (`--profile hetzner`)     | A cloud server host, a DNS and edge account (one zone), a private network                                                            | Three tokens: the server host's, the edge account's (tunnel, DNS and storage scopes), the private network's OAuth client | No public port; an ssh and mosh address for every pod over your private network; the state in a bucket your CI can open. **The one that has run live: start here.**                                                                                                         |
| **Your own server** (`--profile ssh`)   | None: any Ubuntu 24.04 VM, on any cloud or in a rack, or one your [Terraform folder](hosts.md#a-server-from-your-terraform) declares | No API token: an ssh key pair, and one wildcard DNS record you write at any DNS host                                     | Web names behind the sign-in and the app, with the host's own certificates. Pods answer on the web; ssh to a pod over a public address is not built yet. Rehearsed from end to end on a virtual machine; no real sign-in yet.                                               |
| **One cloud account** (`--profile aws`) | One account with the instance, address, DNS zone and state                                                                           | One set of credentials for it                                                                                            | The same web names, with the engine creating the server. Tested under mocks.                                                                                                                                                                                                |

There is no provider for every cloud: a virtual machine on any other cloud is a
server you already run, so it is the `ssh` profile. Whichever you pick, `hq init host
--profile <shape>` writes the file and `hq setup plan --host <id>` lists
each credential still missing, by name, with the permissions to give and no more.
**The keys for the reference shape are three, and the sign-in is one click.** Export them in the shell that
runs the verbs, under their usual names, and store them in one command:

```sh
export REPLICATOR_STATE_TOKEN=… HCLOUD_TOKEN=… CLOUDFLARE_API_TOKEN=… \
       TS_OAUTH_CLIENT_ID=… TS_OAUTH_CLIENT_SECRET=…
hq secrets import --host <id> --from-env --mint
```

They are copied into your own encrypted store, nothing is written to disk, and the broker key the pods
are signed with is generated for you. The one step left to a person is the GitHub App: GitHub asks
a person to confirm it, so `hq setup github-app` prints a link you open on any device, a phone included, and
you click once. Reaching the host over `ssh` with `access.provider: none` (the `ssh` and `aws` profiles) is an
alternative for a host without a private network, not the recommended path: it opens a port to the internet,
which `machine.firewall.sshFrom` narrows.

**Only a phone?** That is enough for a server. The workflow of step 3 runs on GitHub, and every credential has a route a phone
can take: one link that seals all the tokens in your browser, with the sealed text pasted to your agent, and one link for the App
([Set everything up from a phone](hosts.md#set-everything-up-from-a-phone)).

### On this machine

The machine you run `hq` on can be the host, with no account besides GitHub's and none at all for a public
repository. The engine builds the images here, starts the reverse proxy on `127.0.0.1` and answers every name under
`localhost`, so nothing needs a record and nobody else reaches it. It is experimental. There is no workflow, no `Images` run and no app
to publish. What runs from end to end, in the engine's CI on a clean machine, is one container of a public repository with
no sign-in. [`hq try`](#see-it-work-first) does all of it in one command; these are its steps, in an HQ of yours:

```sh
hq init host --profile docker
hq host images --host local
hq host up --host local
hq container provision --host local --user <your login> --repo ../<repo>/.devcontainer/devcontainer.json
hq container shell --host local --user <your login> --repo ../<repo>/.devcontainer/devcontainer.json
```

Without `--gateway` the host file has no sign-in, so nobody signs in and the container clones only a public
repository. The dev-container file names the image `host images` builds, `localhost/hq/factory-base:5`, and under
`customizations.orchestrator.repo` the repository's `url` (and its `defaultBranch` when that is not `main`). The
container clones that branch and runs what its `Procfile.dev` lists, and the default port's health path must answer
HTTP 200, or the provision fails. When the branch has no `Procfile.dev`, the dev-container file writes one into the
clone with `"onCreateCommand": "printf 'web: <dev server command>\\n' > Procfile.dev"`, the server listening on
the port on `0.0.0.0`. `provision` prints the container's address under `localhost`.
`hq container teardown` with the same flags, then `hq host down --host local --yes`, removes it again. With
`--gateway` on `init host`, people sign in with the GitHub App at `http://app.localhost`; that path is covered by
tests and has not run yet. What else a host on this machine does not do is [Known limits](known-limits.md#a-host-on-this-machine).

The quickest way through is to [paste one prompt into your coding agent](agent-setup.md);
this page is the same path by hand, and the reference shape is the one drawn below.

## 1. The dev-container file — what a container of your repo is

`.devcontainer/devcontainer.json`, at the root of the repository that gets
the containers, in the standard location, so the same file opens the repo in
any editor that understands it. The standard fields describe the container;
what the standard cannot express goes under `customizations.orchestrator`.
Every key is in [The dev-container file](devcontainer.md); the schema for the
block is published at
`https://raw.githubusercontent.com/clankerlabs/HQ/main/schemas/devcontainer-customizations.v1.json`.

```jsonc
{
  "image": "ghcr.io/acme/factory-base:5", // your HQ's own image
  "forwardPorts": [3000],
  "portsAttributes": { "3000": { "label": "web" } },
  "postCreateCommand": "pnpm install --frozen-lockfile",
  "customizations": {
    "orchestrator": {
      "$schema": "https://raw.githubusercontent.com/clankerlabs/HQ/main/schemas/devcontainer-customizations.v1.json",
      "ports": { "web": { "public": true, "health": "/healthz" } },
      "services": {
        "postgres": {
          "databases": ["hello"],
          "exports": { "DATABASE_URL": "hello" },
        },
      },
      "env": { "secrets": ["OPENAI_API_KEY"] },
    },
  },
}
```

`image` is prebuilt: a server never builds it. A repository that has a dev-container file for an editor already, with
its own Dockerfile or image, keeps it: [`hq devcontainer build`](devcontainer.md#the-image-of-a-file-written-for-an-editor)
makes the image a pod runs.
`forwardPorts` plus a `label` name the ports; the block says which are
public, how they are probed, which built-in services to start and which
secrets to deliver **by name**.

One thing to know about a single container's hooks: its public name is published
after the container has started and been checked, so a hook that calls that name fails
on the first `provision` (and on the first one after a `teardown`). Call `localhost`
from a hook, or run `provision` a second time
([Known limits](known-limits.md#a-single-containers-hooks-and-its-own-public-name)).

Two things are on without a line in this file:

- **Every public name is behind the GitHub sign-in** your host runs (step 2's
  `gateway:` block). A port that must answer without a browser sign-in — a
  webhook, an OAuth callback — says `"auth": "none"` under its label.
- **The pod's outbound traffic goes through its egress proxy**, which lets
  through what every pod needs (git and the GitHub APIs, the npm and PyPI
  registries, the OS package mirrors, the coding agents, your host's
  coordination server) and refuses the rest. A repository that calls
  anything else lists it under `"egress": { "proxy": { "allow": [...] } }` —
  that list then replaces the default one, so repeat what you still need —
  and a secret named under `egress.proxy.secrets` never enters the pod at
  all: the pod holds a token the proxy swaps for the value on the way out.

## 2. The host spec and the fleet file — where it runs, and what runs there

Both live in the `.hq/` folder of the HQ of whoever holds the cloud accounts —
the host owner. The **host spec** ([Host specs](hosts.md)) says where; every
credential in it is a `secret:NAME` into the secrets store the spec names,
and no value is ever in the file.

```yaml
# .hq/hosts/acme.yml
id: acme-hel1
namePrefix: acme-dev
machine: # what the engine creates
  provider: hetzner
  hetzner: { serverType: cpx32, location: hel1, tokenFrom: secret:hetznerToken }
runtime: compose # how pods run: Compose on the server's Docker
transport: { provider: ssh } # how the engine reaches it
ingress:
  provider: cloudflare-tunnel
  accountId: <your account id at the DNS and edge provider>
  tokenFrom: secret:cloudflareApiKey
dns:
  zones: [acme.example]
  tokenFrom: secret:cloudflareApiKey
access:
  provider: tailscale
  tailscale:
    tag: tag:dev
    podTag: tag:dev-pod # pods join with a tag of their own (see "The tailnet policy" below)
    oauthFrom:
      {
        clientId: secret:tailscaleOAuthClientId,
        clientSecret: secret:tailscaleOAuthClientSecret,
      }
secrets:
  provider: orchestrator # your host's own encrypted store, kept beside its state
state:
  accountId: "0123456789abcdef0123456789abcdef" # your account id at the edge provider
  app: acme-host
image:
  namespace: ghcr.io/acme # where your HQ's Images workflow pushes (below)
  signedBy: acme/hq@main # your HQ: the repository and branch whose Images workflow signs them (below)
  pull: { tokenFrom: secret:ghcrPullToken } # your images are private unless you change the package
gateway: # the sign-in every pod name is behind, and the pods' coordination server
  host: api.acme.example # under one of dns.zones
  imageTag: "vX.Y.Z" # the exact release tag of the gateway image you run
```

That is the reference shape: a server with no public port. It is one of
several. `hq init host --profile <ssh|aws|hetzner> --id <id>
--zone <zone>` (and `--account <id>` for `hetzner`, your account id at the edge provider) writes the file for a server you already run on any cloud, for
one cloud account that holds everything, or for the shape above, and prints
the secrets it still needs by name; `hq secrets import` stores them
from a private file ([Starting a host](cli.md#starting-a-host)).

**The tailnet policy is yours to set.** Your tailnet's own policy decides who may open a connection to a pod, so
give pods a tag of their own (`podTag`, as in the file above) and let the policy allow people in while the host
and the pods start no connection themselves; `hq validate` warns while pods share the host's tag, and
[The tailnet policy](hosts.md#the-tailnet-policy) in Host specs has the steps.

To go from nothing to a host in one resumable run, use
[`hq setup host --host <id>`](cli.md#setup-host): it writes the missing host and fleet files from
the same flags, checks them, lists the credentials a person must still give (names only), previews the
host with a digest and waits for `--approve <digest>` of exactly that preview. It remembers only the
state and the digest, in `.orchestrator/bootstrap/<id>.json`, and never creates the host: your own run
does, with the state token only you hold.

**The `gateway:` block is not optional for a pod with public names**:
`hq validate` refuses a public port on a host without one (the port
would answer anyone), unless that port says `"auth": "none"`. It runs a
service on your host that needs two things of yours, each a secret NAME
in the store the spec names:

- a **GitHub App** installed on the fleet's repositories with Contents read &
  write (Members read too, if `access` names an organisation). Give it no
  Workflows permission: a pod's token never writes a workflow file. It is the host's one GitHub credential: who may sign in
  (push access to a fleet repository), the short-lived tokens pods clone and
  push with, and the browser sign-in of the app of step 4 —
  `gatewayAppId`, `gatewayAppPrivateKey`, `gatewayGithubClientId`,
  `gatewayGithubClientSecret`. It takes two halves and one approval:
  `hq setup github-app --host .hq/hosts/acme.yml --org acme` prints a link you
  open on any device (a phone will do), approve the App on GitHub, and the page
  shows a sealed code; then
  `hq setup github-app --host .hq/hosts/acme.yml --sealed < sealed.txt` takes
  that code and stores all four
  ([`setup github-app`](cli.md#setup-github-app)). Then install it on the
  fleet's repositories;
- the **broker key** every pod's capability is signed with, which you mint:
  `hq secrets rotate GATEWAY_BROKER_SECRET --host .hq/hosts/acme.yml --yes`.

Every option is in [Host specs](hosts.md), "gateway".

The **fleet file** ([The fleet file](fleet.md)) says which repositories the
host runs, at which ref, and who may hold them. With `pod:` present, every
engineer gets ONE pod on the host: a container for each repository that has
a dev-container file, a shared clone for each one that does not, one public
name and one private-network address for all of them:

```yaml
# .hq/factory.yml
# yaml-language-server: $schema=https://raw.githubusercontent.com/clankerlabs/HQ/main/schemas/factory-fleet.v1.json
version: 1
host: ./hosts/acme.yml
pod: {} # one pod per engineer; the defaults name it dev-<login>
repos:
  - url: https://github.com/acme/hello
    ref: main # a branch, resolved at every sync; or a 40-character sha
    access: { github: { users: [octocat] } } # who may hold a pod with this repo
  - url: https://github.com/acme/docs
    ref: main
    devcontainer: false # no container — a clone at /workspace/docs, seen by every member
    access: { github: { users: [octocat] } }
```

Staging, production, static sites and storage for a repository are described in
its own [environments file](environments.md) and run by the same engine; you do
not need it to bring a host up.

`hq validate` tells you what the files refuse — including
what each listed repository's dev-container file refuses — and
`hq plan --user <login>` lists every secret NAME the host's store must
hold before the first run. Run both from the root of the repository that holds your `.hq/`
([HQ](hq.md#the-public-hq-and-your-hq)).

### Build your images first

The project publishes no image. A host runs two, `factory-base` (the developer container) and `factory-gateway`
(the sign-in and coordination server), and your own HQ builds both from the engine, in your own account, and keeps
them in your own registry. A host that comes up before they exist has nothing to pull, so this comes first:

1. The repository that holds your HQ needs the `images.yml` workflow. A copy of `hq` carries it, and builds from
   the commit it is on. A repository of your own gets it from `hq standard sync --write` once
   `standard.values.images` is `true`, and builds the engine at `standard.values.engineRef`, which `hq init` writes
   as the release your engine checkout runs. Commit and push it.
2. Run the **Images** workflow once, from the default branch. It checks the engine out at that commit, builds both
   images for linux/amd64 and linux/arm64 (each on a runner of its own architecture, `ubuntu-24.04` and
   `ubuntu-24.04-arm`) and pushes them to `ghcr.io/<owner of the HQ>` with the workflow's own token, so there is no
   secret to add. Each image is one multi-arch image under the exact tag of the release (`v5.0.1`), signed keyless
   with cosign by the workflow's own identity, and `factory-base` also gets the tag of its major version (`5`), which moves to each new release.
   If another repository of the same owner already builds these images, the run stops with `403 Forbidden`: a package
   belongs to the repository that made it. Give this one a namespace of its own first: the repository variable
   `IMAGES_NAMESPACE` (Settings, Secrets and variables, Actions, Variables), for example `ghcr.io/acme/team`.
3. Name the same namespace in the host spec (`image.namespace`, above), and the repository and branch whose workflow signs
   the images (`image.signedBy`): the host runs an image only with that signature.
   `hq init host` writes both, and the read token below, from your HQ's `origin` when that is a GitHub repository of
   yours; `--image-namespace ghcr.io/acme --image-signer acme/hq@main` names others. The packages are private, so
   the host also names the read token it pulls with
   (`image.pull.tokenFrom`, a token with `read:packages`; `hq init host --private-images` adds the block). Making a
   package public is your decision, in the package's own settings.
4. For a repository that builds its own container `FROM` the base image, name the same namespace there
   (`FROM ghcr.io/acme/factory-base:5`); `hq init devcontainer --image-namespace ghcr.io/acme` writes the
   `image` of a dev-container file that uses the base image as it is.

Later releases are one commit: `hq fleet bump` moves the pin, the same workflow runs on that push and pushes the
new exact tag, and the host spec's `gateway.imageTag` moves to it.

## 3. The workflow — one job that calls the reusable workflow

In the repository that holds your HQ. `hq init workflow --host acme` writes this file as
`orchestrator.yml` in `.github/workflows`, with both pins filled from the release your engine checkout runs
([`init workflow`](cli.md#init-workflow)); it writes it once, and from then on it is yours. **Pin the 40-character
SHA** on the `uses:` line and in `orchestrator_ref`, and let your dependency bot move both. The SHA shown is a
placeholder: use the commit of the release you run.

```yaml
name: Orchestrator
on:
  workflow_dispatch:
    inputs:
      action:
        type: choice
        default: provision
        options:
          [
            provision,
            select,
            sync,
            teardown,
            purge,
            fleet-sync,
            host-plan,
            host-up,
            host-converge,
            host-down,
            secrets-inbox-open,
            secrets-inbox-accept,
            secrets-rotate,
            setup-github-app,
          ]
      entry:
        description: "select: the repository (owner/name) the public name should show"
        default: ""
      user:
        description: "teardown or purge: the GitHub login of the pod to remove (an organisation admin offboarding someone); empty is your own"
        default: ""
      secret_name:
        description: "secrets-inbox-open: the names to seal, empty for every missing credential. secrets-rotate: the key to mint"
        default: ""
      sealed:
        description: "secrets-inbox-accept or setup-github-app: the sealed text the page shows. It is ciphertext, never a secret itself"
        default: ""
      app_purpose:
        description: "setup-github-app: signin for the host's own App"
        default: ""
permissions:
  contents: read
jobs:
  orchestrator:
    uses: clankerlabs/hq/.github/workflows/orchestrator-deploy.yml@0123456789abcdef0123456789abcdef01234567 # vX.Y.Z
    permissions:
      contents: read
      packages: read
    with:
      action: ${{ inputs.action }}
      entry: ${{ inputs.entry }}
      user: ${{ inputs.user }}
      secret_name: ${{ inputs.secret_name }}
      sealed: ${{ inputs.sealed }}
      app_purpose: ${{ inputs.app_purpose }}
      host: ./hosts/acme.yml
      orchestrator_ref: 0123456789abcdef0123456789abcdef01234567 # vX.Y.Z
    secrets:
      REPLICATOR_STATE_TOKEN: ${{ secrets.REPLICATOR_STATE_TOKEN }}
```

The last four actions and their three inputs are the setup a phone can do: they store the host's credentials and
create its App with no terminal ([Set everything up from a phone](hosts.md#set-everything-up-from-a-phone)).
`host-plan` is the preview and changes nothing. No input ever holds a secret.

Credentials go in one way. `secrets-inbox-open` prints a link. The person opens it, types the values, taps Seal and
Copy, and pastes the sealed text to their agent. The agent runs `secrets-inbox-accept` with that text as `sealed`,
which stores the values, all or none. The sealed text opens only with the key in the host's own store, so it is safe
in a chat and in an input.

Your own repository's pipelines (its `ci.yml` and `deploy.yml`) are a different file: the standard renders them
from your `standard.values`, see [The pipeline](standard.md#the-pipeline).

## 4. The app — where people sign in

The web app is the board: people and the agents in their own pods, in
channels and threads ([Boards](board.md)), with a screen for what the agents are
doing and what they did. It is also the sign-in. A browser that opens a pod
name without a sign-in is sent to `https://app.<zone>/auth/pod`, so the web
app has to be served at `app.<zone>`, talking to your `gateway.host`. It is a static build plus one
edge worker on the same DNS and edge provider your host spec already names;
who serves it is one line of the host spec.

**The host serves it** (`gateway.app.serve: host`): there is nothing to publish. `init host --gateway` writes this
for the `ssh` profile, where it has started and answered on a virtual machine, and for `aws`, where it is tested under mocks; on a `hetzner` host it has run live, and you add
the line yourself ([Host specs](hosts.md#the-web-app-on-the-host)).

**You publish it** (`gateway.app.serve: external`, the default, and what `init host --profile hetzner` leaves). Once, create the project, attach `app.<zone>`
to it, and set its variable `API_ORIGIN` to `https://<gateway.host>`; then,
for each engine release you pin, build and publish it from that checkout:

```sh
# once
pnpm dlx wrangler@4.107.0 pages project create acme-app --production-branch main
#   then attach app.acme.example to it and set API_ORIGIN=https://api.acme.example

# per pinned release, from the engine checkout at the SHA you pinned
(cd apps/client && pnpm install --frozen-lockfile && pnpm run build)
pnpm dlx wrangler@4.107.0 pages deploy apps/client/dist --project-name acme-app --branch main
```

If you publish a copy of your repository to another repository (a replica,
[Declaring replicas](environments.md#declaring-replicas)), that copy can publish the app from its own release,
so there is nothing to run by hand. Declare the app's two values and the account that holds the
copy's state in the replica's `values`, then run `hq standard sync --write`:

```ts
replicas: [
  {
    name: "hq",
    repository: "acme/hq",
    manifest: "replicas/hq.json",
    mode: "push",
    values: {
      appDomain: "app.acme.example",
      appPagesProject: "acme-app",
      stateAccountId: "<the 32-character id of the Cloudflare account that holds the copy's state>",
    },
  },
],
```

Each release then builds the app with `scripts/build-app.sh`, creates the Pages project and
attaches the domain, publishes and checks it. Set the project's `API_ORIGIN` variable once, as
above; the first release can fail its check of the gateway until you have, and a second run of
**Deploy** in the copy passes. A target that declares no app publishes none.

Until it answers, a pod's names refuse everyone: `provision` says so with a
warning naming `app.<zone>`.

## Your first ten minutes

Once a pod is provisioned and the app answers, this is what a new engineer does, in order:

1. **Open the app on your phone** at `https://app.<zone>` and tap **Continue with GitHub**. Then add
   it to the Home Screen, open it from there and turn on **Notifications** in **You**, so that it alerts you while
   it is closed ([On a phone](app.md#on-a-phone)).
2. **Ask your agent.** Write what you want done in the message box on **Home**. It opens as a conversation, and the
   agent asks you before it acts.
3. **Answer its question.** A waiting question is on Home under **Needs you**, and in the conversation. Allow it, allow it
   until it finishes, or deny it. Only you can answer for your own agent.
4. **Review what it pushed.** When the agent opens a review, the change stands in the conversation: approve it, or ask for
   changes. A long one opens as a page, where you tap line numbers to comment
   ([Reviews](board.md#reviews)).
5. **Meet the team.** **Team** shows the people, what each agent does now, the channels and the tasks. **New** beside
   Channels starts a channel, a place for one subject. [The app](app.md) is the map of every screen.

On a computer, `hq login` signs the command line in, and `hq board` posts and reads from a terminal.
Where `hq` is not installed, the command is `npx @clankerlabs/hq login --server <your gateway's URL>`:
[Boards](board.md#the-hq-command) says which copy of it runs where.

## More than one gateway

A person who belongs to two teams has two gateways, each with its own boards and its own sign-in. The app and the
command line use both. A sign-in belongs to the gateway that gave it and is sent to that gateway's address only.

**In the app.** Whoever runs the app lists the other gateways in its `GATEWAYS` variable, a JSON array such as
`[{"id":"beta","label":"Beta team","origin":"https://api.beta.example"}]` (`GATEWAY_LABEL` names the app's own gateway).
An id is lower case letters, digits and dashes; the origin is a scheme and a host with no path. In **You**, once you
are signed in to the app's own gateway, the list shows each gateway with **Sign in**, **Open** and **Sign out**. Signing
out of one leaves the others. A gateway sends people back to its own web app after GitHub, so a gateway can be added to an app
only when that gateway's web app address is this app's address. With two or more signed in, the menu beside **Space** lists every
gateway's boards and Home lists what waits on you in all of them, each line named by its gateway; with one, nothing
changes. A gateway's own screens are under `/g/<id>`.

**On the command line.** Sign in to each gateway once; every sign-in is kept for its own server:

```sh
hq login                                  # the default server (GATEWAY_SERVER)
hq login --server https://api.beta.example
hq whoami --all                           # every gateway you are signed in to, one line each
hq board list --all                       # the boards of all of them
```

A board is named by where it is: `ops` is the default server's, `ops@https://api.beta.example` or
`https://api.beta.example/b/ops` is that gateway's, and `hq board read ops@https://api.beta.example` uses the sign-in
saved for that gateway. `GATEWAY_TOKEN` and `--token-stdin` belong to the default server and are never sent to another one; a
gateway you have not signed in to answers with the command that signs you in. `hq mcp` takes the same board
addresses in the `board` argument of its tools, and keeps its rule that it works for an agent and refuses a person's token.

The example `two-teams-two-gateways` ([Examples](examples.md#teams-and-gateways)) is two teams with a gateway each and
one person in both. For one gateway on two hosts, so that it keeps answering while a host is down, see the example
`cluster` and [A cluster](teams.md#a-cluster).

## What each action does

```mermaid
flowchart TB
  subgraph owner["Host owner"]
    hu["host-up<br/>create the host — once"] --> hc["host-converge<br/>after a spec change"]
    fs["fleet-sync<br/>bring every pod up to the fleet file — daily or by hand"]
    hd["host-down<br/>when it is over"]
  end
  subgraph dev["Each engineer"]
    p["provision<br/>make my pod, or apply what is stale"] --> s["select<br/>which repo the public name shows"]
    p --> sy["sync<br/>fast-forward every repo"]
    p --> t["teardown<br/>stop; keep my data"]
    t --> pu["purge<br/>remove my data too"]
  end
```

| Who        | Action                            | What happens                                                                                                                                                                                                                                                                                                             |
| ---------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| host owner | `host-up`                         | Creates the host in your accounts, once, after your HQ has built its images ([Build your images first](#build-your-images-first)). `host-converge` re-applies the host after a spec change or an image bump; `host-down` removes it (it refuses while the host still provides a database or bucket)                      |
| host owner | `fleet-sync`                      | Converges every pod on the host to the fleet file: a repository added to the fleet joins every existing pod; a removed one leaves. It never restarts a running container — a change that needs one is reported `stale` for the engineer's own `provision`. Runs daily from `sync.schedule`, or on demand                 |
| engineer   | `provision`                       | Makes the pod, and run again applies what `fleet-sync` reported `stale`. The person who clicks owns the pod; a repository their login is not allowed is simply left out. The onboarding card — public name, private address, an `ssh` port per repository, a ready-made `~/.ssh/config` block — lands in the job summary |
| engineer   | `select`                          | Moves the public name (and plain `ssh` on port 22) to the repository named in `entry`, in seconds, restarting nothing. The same switch is `factory-select <name>` from a shell inside the pod                                                                                                                            |
| engineer   | `sync`                            | Fast-forwards every repository in the pod at its ref and re-runs its update command                                                                                                                                                                                                                                      |
| engineer   | `teardown` / `purge`              | Stops the pod and keeps its data; `purge` removes the data too                                                                                                                                                                                                                                                           |
| org admin  | `teardown` / `purge` with `user:` | Offboarding: an admin of the organisation named under `access` removes a departed member's pod. The dispatcher's role is checked, never the target's membership                                                                                                                                                          |

A repository added later reaches every pod through `fleet-sync`. A new image or a changed dev-container file waits
for the engineer: the pod is reported `stale`, and running `provision` again applies it. That re-creates the
containers, so what runs in them stops, and the clones and the databases stay.

**What "provision succeeded" actually verifies:** every
member's container booting and its sshd answering is not the same claim as
its app working — a member can boot cleanly and never start its own dev
stack. So `provision` also curls every member's own default port at its
declared `health` path, from inside the pod's shared network namespace,
unconditionally (not just the repository `select` will show publicly); a
member that never answers HTTP 200 fails the run by name, not silently. You
can run the same check yourself at any time: `curl
https://<port-label>-<your-pod>.<zone>/<health-path>` for a member's own
labelled port, or `https://<your-pod>.<zone>/<health-path>` for whichever
member is currently selected.

### If something the workflow reads is private

A host spec in a private repository, or a private copy of the engine: create a
read-only token (Contents: read on those repositories) and pass it as the
optional `FACTORY_GITHUB_TOKEN` secret of the caller. The workflow uses it for
the engine checkout and for private host or fleet files, masks it, and never
puts it in an argument. A public engine and a host spec in your own repository
need none of this.

Rather than keep a token as a repository secret, store a GitHub App's id and
private key as values in your own store and name the stage in the caller's
`with:` as `github_app_from: <app>/<stage>` (and the account that holds it as
`github_app_account`). The run reads them with only the state token, mints a
one-hour, read-only installation token and uses it for the same purposes. The
names default to `gatewayAppId` and `gatewayAppPrivateKey`
(`github_app_id_name`, `github_app_key_name`).

```yaml
secrets:
  REPLICATOR_STATE_TOKEN: ${{ secrets.REPLICATOR_STATE_TOKEN }}
  FACTORY_GITHUB_TOKEN: ${{ secrets.FACTORY_GITHUB_TOKEN }}
```

## The secrets you hold

Which ones is the host spec's decision. The workflow's secrets are all
optional, and a missing one is reported by name.

| `secrets.provider`    | CI secrets you hold                                  | Where the values live                                                              |
| --------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `orchestrator`        | **`REPLICATOR_STATE_TOKEN`** — one                   | Encrypted in your own account, beside the host's state; the token opens that store |
| `factory-secrets`     | `FACTORY_SECRETS`, ONE JSON object of `name → value` | The JSON secret itself, in your repository settings                                |
| `aws-secrets-manager` | none of its own: the runner's AWS credentials        | One secret per name in your own account, read with the role the runner assumes     |

`REPLICATOR_STATE_TOKEN` is an API token for the account that holds your state,
scoped to it. `hq secrets set NAME` (value on stdin) writes a value into
the store the spec names.

## Keeping the pins honest

`hq doctor .devcontainer/devcontainer.json` is the offline skew report:
whether your caller's `uses:` and `orchestrator_ref:` are one 40-character
SHA, and whether your base image is this engine's major. A float or a
disagreement exits 1, so it can gate a CI step.

`--host <id>` names the host to check against (every secret NAME it
references is reported) and adds the host's [readiness](cli.md#doctor),
which is not offline: it runs `docker`, `ssh` and `tailscale` on the machine
it runs on, connects to a server's port 22 and reads the vendor's API. A
required check that is missing or failed exits 1 too, so a runner that gates
on it with `--host` must carry the host's profile: for a host reached over
its tailnet, a runner on that tailnet. Elsewhere, gate on the form without
`--host`.

## What runs on your runner, and what the project can reach

Everything runs in **your** CI, under your permissions: the workflow checks
out your repository and the project's engine at the SHA you pinned, validates the
files, runs the one action, and reads the
host's four non-secret outputs back. Every secret is an environment variable
on the steps that need it, never an argument. It asks for `contents: read` and
`packages: read`, nothing more. Nothing on the project's side can reach your host;
revoking it is deleting the caller workflow
([what the project holds](byoc.md#what-the-project-holds)).

A release tag (`vX.Y.Z`) names the release a SHA belongs to, and is what a first try
may read; the `uses:` line itself holds the SHA. A tag can be moved and a SHA cannot, so a pin is always the SHA.
