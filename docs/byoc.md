# Bring your own cloud

HQ runs in **your** accounts. What runs there is a
host, your engineers' pods behind a reverse proxy, and the coordination
server where engineers and their agents hand off work, for whatever
repository you are building, never one of the project's.
There is no hosted control plane and no vendor-held cloud credential. You run it yourself, so nothing is
revoked on the project's side: it was never granted anything.

This page is the trust model of running HQ in your own accounts: the bill of materials you need before writing
a [host spec](hosts.md), what lives in your state, the shared-responsibility
split, and the limits. A compliance program (SOC 2 / ISO / GDPR) is not
carried here; it belongs to whichever project sells it.

## Where everything lives

```mermaid
flowchart LR
  subgraph project["The project — pinned by SHA"]
    code["the engine · the reusable workflow · the image sources"]
  end
  subgraph yours["Yours"]
    ci["your repository's CI<br/>your token, your permissions<br/>builds your images"]
    accounts["your cloud, DNS and edge,<br/>private network, state service"]
    host["your host<br/>pods · reverse proxy · coordination server"]
  end
  code -- "checked out at the SHA you pinned" --> ci
  ci -- "creates and converges" --> accounts
  ci -- "over ssh" --> host
  host x--x code
```

The arrow from the project to you is source code you can read at the SHA you pin.
There is no arrow back.

## Bill of materials

What the host owner must already have. The reference shape below (a private
tunnel, no public port) needs one DNS zone at an edge provider; a host that
terminates its own certificates and takes names you write by hand needs none
(`examples/.hq/hosts/vendor-free.yml`).

| You need                                                                                                     | Because                                                                                                                                                                                                                                                                          | Host spec key                                                                     |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **An account at the supported DNS and edge provider, with one zone in it**                                   | For the reference shape: `cloudflare-tunnel` and `cloudflare` are the ingress and DNS providers (the alternatives are `ingress: direct`, `dns: route53` and `dns: manual`). The free plan is enough; the provider's own certificates cover one label under the zone              | `ingress`, `dns.zones`                                                            |
| An API token at that provider: tunnel edit + zone DNS edit on that zone                                      | Creates the private tunnel; writes the tagged records                                                                                                                                                                                                                            | `ingress.tokenFrom`, `dns.tokenFrom`                                              |
| **Either** a project + API token at a supported cloud provider                                               | The orchestrator creates a server (`cpx32` by default, Ubuntu 24.04), a firewall with NO public TCP port, and an ssh key in it. `aws` creates one in a cloud account of yours; `exec` is a program of yours that hands over a machine                                            | `machine.provider: hetzner`, `aws` or `exec`, `transport.provider: ssh`           |
| **or** an Ubuntu 24.04 VM you already run, with root ssh                                                     | Set up over ssh; with the tunnel, outbound UDP/7844 is the only network requirement                                                                                                                                                                                              | `machine.provider: existing`, `transport.ssh.address`                             |
| **Either** a private network + a client for it (scopes `auth_keys` write, `devices` write) and an access tag | Pods AND the host join your private network; engineers reach pods there, and the control plane reaches the host there (ephemeral runner keys). The tag must be allowed to reach itself on 22                                                                                     | `access.provider: tailscale`                                                      |
| **or** nothing — no private network                                                                          | ssh on the host's public address: one public TCP port. You write `machine.firewall.ssh: true` yourself                                                                                                                                                                           | `access.provider: none`                                                           |
| A token at your DNS and edge account, which also opens the state bucket                                      | The orchestrator keeps its state, and the secrets stored beside it, in a bucket in **your** account (the default for new hosts); your CI needs only that one token (`REPLICATOR_STATE_TOKEN`)                                                                                    | `state.backend: r2`, `secrets.provider: orchestrator`                             |
| A repository access token                                                                                    | None: `access.github.org` is checked with the GitHub App (Organization "Members: read"), clones and fetches use the same App through the broker, and pushes use each developer's own credential                                                                                  | `gatewayAppId`, `gatewayAppPrivateKey`                                            |
| A GitHub App for the fleet's repositories + a GitHub sign-in app                                             | The sign-in every public pod name is behind: a pod with a public port needs the `gateway:` block (`validate` refuses it otherwise unless the port says `auth: none`). The sign-in app's device flow is optional; without it people sign in with a GitHub token they already have | `gateway.appFrom`, `gateway.githubClientIdFrom`, `gateway.githubClientSecretFrom` |
| A static-site project at your edge provider, serving `app.<zone>`                                            | The web app the sign-in sends people to (quickstart, "4. The app"). Without it, a pod's public names refuse everyone                                                                                                                                                             | the app project and its `API_ORIGIN` variable                                     |
| A registry namespace for your images, and a read token for it                                                | Your HQ builds `factory-base` and `factory-gateway` itself and pushes them to your registry, private by default; a host reads them with the token                                                                                                                                | `image.namespace`, `image.pull.tokenFrom`                                         |
| **Either** a cache database you already run (its REST url + token)                                           | Only if your pods consume a cache. The `existing` form: the host declares nothing, creates nothing, never holds a management key                                                                                                                                                 | `resources.upstash[].existing`                                                    |
| **or** a management API key at the cache provider                                                            | The create form: the orchestrator creates and owns the database (protected; only `resources destroy` deletes it)                                                                                                                                                                 | `resources.upstash[].credentialsFrom`                                             |
| An object-storage API token pair for each bucket the host provides                                           | Only if your pods consume a bucket. The bucket is created with the host; the token is minted once in the provider's dashboard and named here                                                                                                                                     | `resources.r2[].credentialsFrom`                                                  |

Everything above is referenced by **name**. The names resolve in your
secrets store; the values never enter a file in either repository.

## What the private network protects

With `access.provider: tailscale`, an engineer's ssh and mosh reach a pod over your private network, and the
control plane reaches the host there. From client version 1.106 on, two devices that both run it protect that traffic
with a hybrid post-quantum key exchange: the WireGuard handshake adds an ephemeral ML-KEM-768 key agreement
beside X25519, and both feed the session keys. The keys stay safe as long as either one holds, so traffic
recorded today cannot be decrypted later by an attacker who breaks X25519 alone. It is automatic: there is
nothing to configure, and no pre-shared key to distribute.

What the engine does so that this holds:

- **The image** installs the `tailscale` client from its stable repository, and its build stops when the client is older
  than the minimum in `images/base/tailscale.pin.json`. The host and the orchestrator use the same number.
- **The host** installs the client from the same stable repository. The first-boot script and every converge
  check the version and stop below the minimum, saying to run `apt-get install --only-upgrade tailscale`.
- **The control-plane runner** installs a pinned client at that version or later, so its connection to the
  host is hybrid too.
- **Your engineers' own devices** are the other end of every connection to a pod. Update the `tailscale` client on each of
  them to 1.106 or later (1.106.4 or later shows the result in `tailscale status`). No configuration change is
  needed.

Where to see it: `tailscale status --verbose` prints `hybrid-pq` beside a connection that uses the hybrid
exchange. `hq doctor` reads the local client for a fleet with a pod and reports whether this
device's connection to the pod's device is the hybrid one, and the verify step of every provision reports
the connections of the pod's own device. When one is not hybrid, the report names the device whose
client to update.

Keys that this exchange does not cover are of today's types: a device's connection to
the network's coordination server uses X25519, signed node keys (network lock) use Ed25519, and the HTTPS
certificates from `tailscale cert` use an ECDSA P-256 key.

## What the project holds

**Nothing.** The list below is everything it could hold, and none of it is held:

- No cloud credential of yours. The reusable workflow runs **in your
  repository's CI**, with your state token,
  reading your own secrets store. The project's repository is a
  workflow definition and an engine; it executes under your permissions.
- No inbound path. Nothing on the project's side calls your host, your tunnel or your
  pods. Health probes run on your runner and report to your job summary.
- No telemetry. The engine emits no usage record to the project; there is no
  crossing whose schema could carry one.
- No secret in an output. The host publishes exactly four values —
  `serverIp`, `tunnelId`, `tailscaleHostname`, `hostSpec` — none secret.

**Revocation is unilateral and total:** delete the caller workflow, or stop
pinning the project's SHA. Running hosts and pods are unaffected; the project could not update
them anyway. A vendor that cannot be locked out has an unfalsifiable claim;
this one can be locked out by removing one file.

What the project DOES control: the code your runner executes. Pin the reusable
workflow to a **40-character SHA** (your dependency bot bumps it), never a
floating tag, and read the diff. That is the one crossing, and it is
reviewable in git.

**The image sources are the second thing the project controls, and you build the images.**
The project publishes no image. Your HQ builds `factory-base` and `factory-gateway` itself, from the engine at
the commit your repository pins, with its own `Images` workflow ([the pipeline](standard.md#the-pipeline)), and
pushes them to a registry namespace of yours, private unless you change the package. So what a pod runs is the
sources you pinned and read, built in your account, and the registry that holds them is yours: it sees every
pull, and nobody else does. Two tags need care. The exact tag (`v4.0.0`) is never moved. The float your HQ
keeps for the base image (`:4`) follows the newest release of the `4` line your HQ has built, so a pod built
tomorrow runs what your HQ built last, with no commit in a repository that names the float. To fix what runs,
name an exact tag or a digest (`<your namespace>/factory-base@sha256:…`) in the `image` of your
`devcontainer.json`, and move it on purpose ([Known limits](known-limits.md)).

## What is in your state

Infrastructure state necessarily holds host secrets, because the resources
are made of them: the tunnel's credential, the ssh key resource (public
half). The control is **who holds the backend and the decryption key**, not
"no secrets in state":

| Backend        | Who can read state                                                                                                                                        | Who holds the decryption key                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `orchestrator` | whoever holds the state token for your bucket (or the role that opens a bucket in your cloud account, or the user of the machine for a state in a folder) | the same token: the state's key sits beside it in the bucket, so treat the token as your root credential |

Not in state, by design:

- The host's root **private** key — it lives in the secrets store; the first
  `host-up` mints the pair on your runner and stores it there. No one hands
  a private key to anyone.
- The coordination server's secrets (the GitHub App's private key, the broker
  key). They travel runner → host over ssh, one file each that only the
  server's own user can read, per converge.
- Any `env.secrets` value. Those flow runner → pod env file per provision.
- Any private-network client. The runner exchanges it for a tagged, one-use
  join key; only the key reaches the host, over ssh, never in the host's
  first-boot data (which any process on the box can read).

Per-pod DNS records are not state at all — they are tagged writes
(`managed-by=factory/<host>`), so many engineers provisioning at once never
contend for one stack. Only host records are state, and the coordination
server's is protected.

## Boundary contract

Every crossing between the project's repository and your accounts, with direction and
payload:

| #   | Crossing                                                                | Direction                     | Initiated by             | Payload                                                                                                  |
| --- | ----------------------------------------------------------------------- | ----------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------- |
| 1   | Workflow + engine checkout                                              | project → your runner         | your `workflow_dispatch` | Source at the SHA you pinned. Contains no credential                                                     |
| 2   | Base image pull                                                         | your registry → your host     | your runner              | `<your namespace>/factory-base:4`, a tag your HQ moves, or a digest you name; built in your account      |
| 3   | Cloud API calls (machine, DNS and edge, private network, state backend) | your runner → your accounts   | your runner              | Resource declarations under your tokens                                                                  |
| 4   | ssh setup                                                               | your runner → your host       | your runner              | The tunnel credential, the join key, pod definitions, the env files — the coordination server's included |
| 5   | Job summary                                                             | your runner → your repository | your runner              | Hostnames, onboarding card. Never a secret value                                                         |

There is **no** crossing from your accounts to the project. Data that
never crosses in either direction: repository contents, env values,
database rows, private-network device lists, DNS records, logs.

A pod may reach a hosted service of yours through its egress proxy with a
key that belongs to the pod's developer (`egress.proxy.secrets[].perDeveloper`,
[devcontainer.md](devcontainer.md)): the key is stored per developer on the
host, swapped in at the proxy, and never read by the pod. Who may hold a pod
is decided here, by push access to the repositories in your fleet file; who
may use the hosted service is decided there, by its own membership. The two
are separate decisions on purpose, and neither side needs the other to exist.

## Shared responsibility

| Control                                                                                          | Project | You | Notes                                                                                  |
| ------------------------------------------------------------------------------------------------ | ------- | --- | -------------------------------------------------------------------------------------- |
| Engine code, reusable workflow                                                                   | ●       |     | Pinned by SHA in your caller; reviewable                                               |
| The image sources (the Dockerfiles, the entrypoint, the pinned agent versions)                   | ●       |     | Pinned by SHA with the engine; you read the diff before your HQ builds them            |
| Vulnerability disclosure → patched release                                                       | ●       |     | The project publishes; you bump the pin                                                |
| Cloud account hardening, IAM, token scopes                                                       |         | ●   | The minimum scopes are named; you issue the tokens                                     |
| Infrastructure state backend and its key custody                                                 |         | ●   | Table above                                                                            |
| Secrets store contents and rotation                                                              |         | ●   | the orchestrator's store / your secrets store / `FACTORY_SECRETS`                      |
| Host OS patching                                                                                 |         | ●   | The host setup is safe to re-run; running it is yours to schedule                      |
| Who may provision (`access.github`, repository permissions)                                      |         | ●   | Authorisation = your repository's `workflow_dispatch` permission, optionally tightened |
| Engineer ssh key source (`access.ssh.keySource`)                                                 |         | ●   | `github-keys` default; `sshid` is a third-party authority you opt into                 |
| Backups of pod storage                                                                           |         | ●   | `teardown` preserves storage; nothing copies it off-host                               |
| Log retention, intrusion detection, incident response                                            |         | ●   | **The project cannot see inside your host.** Support is consent-per-incident           |
| Subprocessors (your cloud, DNS and edge, private-network, state-service and repository accounts) |         | ●   | All under your accounts and your terms                                                 |
| Your images: building them (`Images`), the registry namespace, the pull token                    |         | ●   | The project ships the sources; you build, hold and read the images                     |

The uncomfortable row is intrusion detection. An appliance the vendor cannot
observe is an appliance whose breach the vendor learns about from whoever
runs it; the answer to "what do you do when I report one" is: ship a fix
under the disclosure row, and nothing else, because nothing else is
possible.

## The coding agents in the image

The base image carries three coding agents, so that a developer can open a pod and start working with
the one they use:

| Agent           | Command  | Chat adapter           | Licence and terms                                                                     |
| --------------- | -------- | ---------------------- | ------------------------------------------------------------------------------------- |
| Claude Code     | `claude` | `claude-agent-acp`     | Proprietary, Anthropic's terms. Not open source, and not under this project's licence |
| Codex           | `codex`  | `codex-acp`            | Apache-2.0                                                                            |
| Antigravity CLI | `agy`    | none needed: `agy acp` | Proprietary, Google's terms                                                           |

The project does not publish the image. Your HQ builds it, so the build installs these tools into an image
you own, under your own agreement with each publisher. The image carries them **unmodified**, so that the
developer can sign in with **their own account**. Each is under its publisher's terms, and using one is a matter between the developer and that
publisher: the image grants no licence the publisher did not. Claude Code and the Antigravity CLI binary are
proprietary and are not under this project's licence; Codex is Apache-2.0. **No shared credential is baked
in**: nothing in the image, the host spec or the fleet file signs an agent in, and a person's sign-in belongs
to that person. The `NOTICE` file lists what the image you build contains and under what terms. Read each
publisher's terms before you use its tool in a pod: one developer's agents run under that developer's
sign-in, and a sign-in is not shared, pooled or handed to other people.

**Pins.** Each agent is at an exact version, and is a Dev
Container Feature (`claude-code`, `codex`, `antigravity` under `images/features/src`), and Claude Code and
Codex are named by the exact `version` option of theirs. The Antigravity CLI is a tarball Google publishes, and its installer follows
"latest", so the Feature does not run it: `files.antigravity` in `images/features/src/antigravity/sources.json` holds the version, the URL
and the SHA-512 for each architecture, and the build stops when the download is not that file. The CLI updates
itself in the background unless told not to, so the image sets `AGY_CLI_DISABLE_AUTO_UPDATE=true` (pinned
means pinned). A release moves a pin on purpose and names it in the release note;
`node scripts/bump-antigravity-pin.mjs` shows what Google's release manifests name now (`--write` writes the
pin file, `--verify` downloads each tarball and checks its SHA-512 first).

**Size.** The Antigravity CLI adds a download of about 109 MB (amd64) and about 320 MB on disk to
the image, which a host pulls once per image tag.

**Signing in.** Each agent signs in on its own, once per developer, from the app's chat or in the pod:

| Agent           | In a pod                                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code     | From the chat, or `claude` and its sign-in                                                                                                                 |
| Codex           | From the chat, or `codex login --device-auth`                                                                                                              |
| Antigravity CLI | From the chat, or `agy acp --login` (a Google account, by pasting a code in the terminal; it works over ssh), or an interactive `agy`. Or a Gemini API key |

Google keeps the CLI's sign-in in the system keyring (the secret service over D-Bus, on Linux), and a pod has
no desktop session and the image carries no keyring service. Whether a sign-in survives a restart of the
pod without one has not been proved on a live pod ([known limits](known-limits.md)). The way that does not
depend on a keyring is Google's Gemini API key path: set `"modelProvider": "gemini"` in
`~/.gemini/antigravity-cli/settings.json` and put the key in `GEMINI_API_KEY` (an `env.secrets` name of the
container; neither is set by the image). Without both, the key does nothing.

**What a pod's agents can reach.** The pod's outbound proxy allows the hosts the three agents need, and the
Antigravity CLI's are the names Google lists for it (`businessaicode.googleapis.com`,
`aiplatform.googleapis.com`, `cloudcode-pa.googleapis.com` and their regional names, and
`oauth2.googleapis.com` for the sign-in code exchange). A repository that
declares its own `egress.proxy.allow` gets exactly that list, so it adds the agents' hosts it uses; Google
does not name the Gemini API's own host, so add `generativelanguage.googleapis.com` there when you use an API key.
The Antigravity CLI keeps its settings, MCP servers and tokens under `~/.gemini/` in the developer's home, and
reads `AGENTS.md` and `.agents/skills` as they are.

### Several agents in the chat

A pod answers in the app's chat with Claude Code, Codex and the Antigravity CLI. Each one is its own agent in the app,
signed in on its own, working at the same time as the others. List fewer to have fewer:

```json
"agents": { "chat": { "harnesses": ["claude", "codex"] } }
```

(`harness: "codex"` means a list of one; setting both is an error.) The app shows them as
agents with a channel each. You start a chat with any of them, address one by its handle
(`@<login>/<label>-codex`) and see which ones are signed in and which wait for you. A message is answered by the
agent it is addressed to: one that mentions its handle, or one written in its own channel. A message that mentions
no agent in a channel they all follow is answered by none of them, and one that mentions two is answered by both,
each in its own reply. Each asks for its own sign-in, with its own page and its own code, and two sign-ins can run at
once. Permissions are as strict as for one agent: nothing answers a question for you, and an answer counts only from
you in person. [The config, the names and the window each agent runs in](devcontainer.md#several-agents-in-the-chat).

Two things to plan for:

- **Their own checkouts.** The first agent works in the pod's directories. Each agent after it gets a git worktree of
  every repository of the pod, made when its window starts, so two agents never edit the same files and the app's change list for an agent is that agent's own
  ([how it works](devcontainer.md#several-agents-in-the-chat)).
- **They cost memory.** Each agent runs up to two conversations at once, and each conversation is a process of that
  coding agent. All three agents on a busy pod are six of them. List only the agents you use, and size the pod for
  that ([what it costs](devcontainer.md#several-agents-in-the-chat)).

## Keeping agents off your trunk

The host enforces no branch rule, so by default a pod's agent may push to any
branch its installation token may write, including the default one. To land agent
work through review instead, make it your repository's rule, not the project's:

1. A ruleset on the **default branch only** (`~DEFAULT_BRANCH`) that requires a
   pull request and your checks.
2. Tell the agents, in the repository's own `CLAUDE.md` / `AGENTS.md`, to push a
   branch (say `agent/<task>`) and open the pull request; the ruleset is what makes
   that binding, the text is what makes it the easy path.

This is a recipe over GitHub's own controls; the orchestrator neither applies nor checks
it.

**Pull requests are the default process, and a direct push to the trunk is a choice.** The rendered `ci.yml`
keeps the `pull_request` trigger, so a change is checked before it lands, and a ruleset that requires pull
requests on the default branch is recommended for every repository you own. A team that would rather
push to the trunk after its own checks can do that: leave the ruleset out and run the checks before the push.
Nothing in the engine requires either.

## What an agent in a pod can reach, and your own machine

A coding agent runs as your developer user, so what that user can do is what a
prompt-injected agent or a hostile dependency can do. The pod narrows it, and
`provision` proves it from inside each member.

In the drawings below a green arrow is a path that is open, and a pink line that
ends in a cross is a path that is refused, labelled with what refuses it.

What a process inside a pod can and cannot reach:

```mermaid
flowchart LR
  bob["a process in pod dev-bob"]
  other["any other container<br/>on the server"]
  alice["pod dev-alice"]
  hostssh["the host's own ssh"]
  you["your private network<br/>your devices, the host"]
  out["the services on the<br/>egress allow-list"]
  bob -- "a network of its own per pod" --x alice
  bob -- "the host's firewall table" --x hostssh
  bob -- "pod.tailnet: deny" --x you
  bob -- "through the egress proxy" --> out
  other -- "ssh chain: private network only" --x alice
```

How people and the engine get in: ssh only over your private network, a browser
only through the edge and the sign-in.

```mermaid
flowchart LR
  subgraph devices["Your devices"]
    admin["admin key"]
    dev["developer key"]
    browser["browser"]
  end
  runner["your CI runner<br/>a short-lived node per job"]
  anyone["anyone on the internet"]
  pn(["your private network<br/>the only way to ssh in"])
  subgraph server["Your server: no open TCP port"]
    hostssh["the host's ssh<br/>root, keys only"]
    subgraph pod["pod dev-alice: one network namespace"]
      front["front door :22<br/>and the ssh chain"]
      web["member web<br/>sshd :2201"]
      api["member api<br/>sshd :2202"]
    end
    proxy["reverse proxy<br/>behind the tunnel"]
  end
  admin --> pn
  runner --> pn
  pn -- "admin, runner" --> hostssh
  dev --> pn
  pn -- "the pod owner's keys" --> front
  front --> web
  front --> api
  browser -- "edge, tunnel, sign-in" --> proxy
  proxy --> web
  anyone -- "cloud firewall: no open TCP port" --x hostssh
```

- It has no `sudo`, and no program can raise its privileges, unless `pod.sudo` is `narrow` or `full`.
  The [setup commands of the dev-container file](devcontainer.md#sudo-and-root) may be root in the
  container, so an agent that edits a setup script can become root there at the next start;
  `pod.sudo: none` closes that too. Every container drops all capabilities but the few it needs, and every
  service has a process cap (`pod.limits` adds memory and processors).
- It cannot reach another developer's pod: each pod has a network of its own, and the
  only other thing on it is the reverse proxy, which lets a request through after the
  sign-in.
- Nothing on the server's container networks reaches a pod's ssh: the pod refuses a
  connection to any of its ssh ports unless it came over your private network.
- It cannot open a new connection to your private network (your machines, the host,
  other pods) while `pod.tailnet` is `deny`, the default, by address and by the
  network interface it would leave through, and a route another machine advertises
  is never accepted. Replies to what reaches the pod (ssh, mosh, a dev server) still
  pass. If that rule cannot be written, the pod does not start, and `provision`
  checks it from the host.
- It cannot reach the host: the host has a firewall table of its own that refuses a
  container the host's ssh on any address and keeps it from going out through the
  host's own private-network identity ([hosts](hosts.md#machine-runtime-transport)).
- It cannot take your ssh agent back to you: agent forwarding, reverse forwards and
  tunnels are off in every member; local forwards stay, so a preview on `localhost` is
  `ssh -L`.

If a process does get out of its container, how far it goes depends on what it was
inside:

```mermaid
flowchart LR
  p["a hostile process<br/>as the developer user"]
  root["root in the container"]
  host["root on the server<br/>every pod"]
  own["this developer's pod<br/>its files and ports"]
  others["other pods, the host"]
  p -- "pod.sudo: full, asked for by name" --> root
  p -- "pod.sudo: setup (the default): a setup script it edits, at the next start" --> root
  p -- "pod.sudo: none, no new privileges" --x root
  root -- "a kernel or engine flaw" --> host
  p --> own
  p -- "a network per pod, the host's table" --x others
```

Two ways to open a dev server, and neither opens a port:

```mermaid
flowchart LR
  subgraph device["Your device"]
    b1["browser<br/>https://dev-alice.example.net"]
    b2["browser<br/>localhost:3000"]
    fwd["ssh LocalForward"]
  end
  edge["the edge"]
  proxy["reverse proxy<br/>and the sign-in"]
  subgraph pod["pod dev-alice"]
    srv["dev server<br/>on its declared port"]
    sshd["sshd"]
  end
  b1 --> edge -- "tunnel" --> proxy --> srv
  b2 --> fwd -- "over your private network" --> sshd --> srv
```

On your own machine, keep the key you use for pods apart from any key that opens a
host or an account. Use an agent that asks you before a program uses the key for the
first time rather than one that answers every program silently, and never forward it.
Pin the pod's host key from the card `provision` prints before you first connect. The
`~/.ssh/config` block on the card already pins that key by the pod's device name and
says `ForwardAgent no`, so a key held by your agent is never offered to the pod. No
host admin key belongs on a laptop that opens pods: the host's root key lives in your
secrets store, and the engine uses it on a runner, and the key that opens a pod never
opens the host.

## A host on your own machine

With `hq init host --profile docker` the host is the computer you run `hq` on (`transport.provider: local`,
experimental). Then "your own accounts" shrinks to that machine and a GitHub account, and the trust changes with it:

- **The engine treats the machine as yours, not its own.** It checks that the container engine is there and installs
  nothing: no package, no service, no kernel setting, no firewall rule, no change to the container engine's settings.
  It writes only inside the host's own folder (`hq/hosts/<id>` under `$XDG_DATA_HOME`, else under the
  `share` folder of `~/.local`; `/opt/factory` with `transport.local.runAs: root`) and its own containers, and it prunes only images it built and
  labelled.
- **Nothing listens beyond the loopback.** The reverse proxy is published on `127.0.0.1` alone, and every name is
  under `localhost`, which resolves to the machine itself. Nobody on your network or the internet reaches it.
- **There is no server, zone, ssh key, registry or bucket.** The images are built on the machine (`hq host images`)
  and never pulled; the state and the stored secrets are in your config folder (`backend: file`). Back that folder up:
  it is the root credential of the host, the way the state token is for a bucket.
- **Code in a container runs on your computer.** A container has the same isolation it has on a server and no more:
  it shares your kernel and your container engine, which runs as root ([Where the isolation stops](known-limits.md#where-the-isolation-stops)).
  Anyone you give a container to runs code on your machine, with their repository access.
- **It stops when the machine does.** Sleep, a restart or a closed lid stops every container on it.
- **Pods share its processors and memory.** A pod fleet on such a host must name `pod.limits.memory` and
  `pod.limits.cpus` (the ceiling on each container of a pod); both go into the pod's compose file, and the engine
  refuses the fleet without them. The ceilings are limits and not reservations. For several people on one machine,
  see [Several people on one machine](teams.md#several-people-on-one-machine).

What has run on such a host, and what has not, is [Known limits](known-limits.md#a-host-on-this-machine); moving it to a
server later is [Moving a host](moving-hosts.md).

## Limits

What the orchestrator does not do. Each is a fact about the engine as it stands,
stated so that a host owner can plan around it; none is a promise. [Known limits](known-limits.md)
has the rest: where the isolation stops, the size of a host, the gateway and its backup.

| Limit                                                                                                                                                                                                                                                                                           | What to do instead                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A machine is two clouds, `existing` or a program of yours (`exec`), and pods run with `compose` only; one private-network provider or none; DNS is one edge provider, `route53` or names you write yourself (`manual`)                                                                          | Hold accounts at a supported provider, bring an Ubuntu VM you already run, or write the program                                                                                                              |
| Secrets stores are `orchestrator`, `factory-secrets` and `aws-secrets-manager` (tested against a faked service only) — no other vault integration                                                                                                                                               | Mirror the named values into one of the three                                                                                                                                                                |
| Ingress is a private tunnel, `direct` or `caddy-direct` (the host obtains its own certificates; `caddy-direct` has not run against a live authority) or `none`                                                                                                                                  | `ingress.provider: none` and front the host yourself                                                                                                                                                         |
| A pod's git asks the coordination server for a short-lived GitHub App installation token on every operation, for a repository the pod's person may write, and stores none; the host enforces no branch rule                                                                                     | Branch protection, fast-forward and who may push are your repository's rulesets                                                                                                                              |
| `machine.provider: existing` has no end-to-end test against a VM of your own                                                                                                                                                                                                                    | Try `host-up` against a throwaway VM first                                                                                                                                                                   |
| One coordination identity per pod member (`<login>.<label>`) beside the person's own sign-in                                                                                                                                                                                                    | Expected; every message names the agent that sent it                                                                                                                                                         |
| **A pod shares one network** ([the fleet file](fleet.md#what-a-pod-is)): every port a member declares is a port of the whole pod, so two repos that both bind `3000`, or more than one repo with the built-in database or cache, cannot share a pod — refused loudly by `validate`, but refused | Declare every listener; move a colliding port in one repo's file; keep one database-backed repo per pod, or give the second its own host                                                                     |
| **No container-in-container inside a pod**: the standard `docker-in-docker` feature is a warning there, and tools that need it do not run in a member                                                                                                                                           | Run those on a single-container fleet (no `pod:`), where the feature works as before                                                                                                                         |
| **Containers share one kernel and one container engine that runs as root**: a flaw in the kernel or the engine is a way out of a container, whatever the pod's settings. Capabilities, `no-new-privileges`, the process caps and the host firewall make one harder to use, not impossible       | Run code you do not trust (an unfamiliar repository, anything that needs containers of its own) on a separate machine; keep the engine and the kernel current                                                |
| **Members of one engineer's pod see each other's ports** and the pod's shared ssh host keys — one trust domain (one human), no isolation between the repos they hold                                                                                                                            | Expected for a personal pod: one person holds all of it                                                                                                                                                      |
| **Members of one engineer's pod share a filesystem** when `pod.siblings` is on (the default): every member's clone is mounted read-write in every member at `/workspace/<name>` — and a member's env file sits in its clone, so a root session could read a sibling's secrets if allowed to     | The root's shipped agent settings deny every member's env file, `.ssh` and the orchestrator's files; `pod.siblings: false` (or `repos[].pod.sibling: false` for one repo) keeps a tree inside its own member |
| The apex (the pod's one public name) shows the selected member only; every member's own port names answer regardless                                                                                                                                                                            | Switch the apex with `select`; a member's workers and published store are reachable on their port names at any time                                                                                          |
| Private images and a private engine repository need a read credential (`image.pull.tokenFrom`, a GitHub App via `github_app_from`)                                                                                                                                                              | Name it in the host spec / caller; your own images are private unless you change the package                                                                                                                 |
