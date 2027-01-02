# Host specs — `.hq/hosts/<name>.yml`

A host spec says **where** the orchestrator runs a fleet: which accounts, which tokens (by
name), where the infrastructure state lives. It is owned by the **host
owner** — not necessarily the team whose repository runs on it.

It is **non-secret by construction**. Every credential is a `secret:NAME`
reference into the secrets store the spec names; no value ever appears in
the file. That is what lets a host spec sit in a public repository, travel
through a `repo:` reference, and be pasted into a support ticket.
A literal token anywhere a name is expected is refused.

```mermaid
flowchart TB
  spec["<b>.hq/hosts/acme.yml</b><br/>names only — secret:NAME"]
  spec --> machine["<b>machine, runtime, transport</b><br/>a server the orchestrator creates,<br/>one you already run, or this machine"]
  spec --> ingress["<b>ingress + dns</b><br/>a private tunnel to the host<br/>and the public names under your zone"]
  spec --> access["<b>access</b><br/>your private network,<br/>or ssh on the public address"]
  spec --> secrets["<b>secrets + state</b><br/>where names resolve,<br/>where infrastructure state lives"]
  spec --> res["<b>resources</b> (optional)<br/>a bucket, a cache, the coordination server"]
```

- What you need to own before you can write one: [Bring your own cloud](byoc.md).
- Example: `examples/.hq/hosts/acme.yml` in the repository (a generic host with its
  `gateway:` block; every account identifier in it is a placeholder).

## How a fleet finds a host

`host:` in the fleet file:

| Form                                   | Use when                                                                                                                                                             |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./hosts/<name>.yml`                   | a file relative to the fleet file, so in `.hq/hosts/`: your repository carries the spec (you own the host, or vendored the owner's copy)                             |
| `repo:<owner>/<repo>@<ref>:<path>.yml` | the owner keeps it in their repository; pin `@<ref>` to a tag. A private repository needs the workflow's `github_app_from` (or a read token, `FACTORY_GITHUB_TOKEN`) |

## Keys

### `id`, `namePrefix`

| Key          | Type | Meaning                                                                                                                                     |
| ------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | slug | Names the infrastructure state (`<app>/<id>`), the DNS ownership tag `managed-by=factory/<id>`, and the host's name on your private network |
| `namePrefix` | slug | Prefix of every cloud resource name: `{namePrefix}-key`, `{namePrefix}-firewall`, and `{namePrefix}` itself for the server and the tunnel   |

A prefix carries **names, never state**. Every host is built fresh by
`host-up`; nothing is imported. A state stack that already holds resources
the orchestrator did not create is refused before any action runs — the one that
holds someone else's live resources is exactly the one a preview would
replace and a `host-down` would destroy.

### `machine`, `runtime`, `transport`

Three keys say what the host is, each one question:

- **`machine`**: what the engine creates. `hetzner` and `aws` create a server in your account;
  `terraform` takes it from [a Terraform folder of yours](#a-server-from-your-terraform); `exec` asks
  [a program of yours](#a-machine-a-program-hands-over) for one (any machine a program can hand over);
  `existing` creates nothing: a server you already run (on any cloud), or this machine.
- **`runtime`**: how pods run. `compose`: Compose on the machine's container engine. `in-place`
  (the place the engine runs in is the developer environment) is no profile's host, so the schema refuses it.
- **`transport`**: how the engine reaches the host. `local`: the engine runs on it (this machine), with no ssh and
  no key. `ssh`: it logs in to a server with the key pair under `transport.ssh.keyFrom`.

A fourth, optional key names the engine on this machine. **Experimental:** `containerEngine: docker` (the default
when the key is absent) or `containerEngine: podman`, Podman rootful or rootless, and only with `runtime: compose`
and `transport.provider: local` (a server the engine installs for you always gets a container engine).
It is named in the host spec, never guessed: [`hq doctor --host <id>`](cli.md#doctor) reports the engine it finds
(its `engine` check), and `host up` and `host converge` read the same facts and refuse, with every reason, before they
create anything, when the machine has the other engine, an older release, no usable compose provider, no API socket or
a port it cannot publish; the engine never switches silently. A pod's `provision` does not look again: it relies on the
converge that made the host. Every command the engine runs speaks the container CLI, which Podman's is; one adapter binds the word `docker`
to `podman` for a Podman host, so the scripts of a host on the default engine are the same bytes as before. The named differences:

- **Compose provider.** `podman compose` hands off to an external provider, and `docker-compose` (Compose v2) is the
  one this release supports: the engine looks containers up as `<project>-<service>-1`, and `podman-compose` names them
  `<project>_<service>_1`, so a machine whose provider is `podman-compose` is refused, with that reason, until
  `docker-compose` is installed. `docker-compose` talks to Podman's API socket, which must be on
  (`systemctl --user enable --now podman.socket`, rootful: `systemctl enable --now podman.socket`).
- **Ports below 1024.** A rootless engine cannot publish them unless `net.ipv4.ip_unprivileged_port_start` allows it
  (or the host is rootful). The default web port is 80: `doctor` names the sysctl, or move the port with
  `transport.local.port`.
- **`host-gateway`.** `host.docker.internal` resolves on Podman 4.9 or later; an older Podman is refused.
- **The nested-container runtime.** It is not available under Podman: `features.innerDocker` runs under the engine's own runtime with a
  warning, and `host converge --sysbox` is refused.
- **Storage root.** The disk check reads Podman's graph root, not the default engine's data root.
- **Templates.** Podman has no `.Label` field in `ps --format`, no `.IPAM` or `.Containers` in `network inspect`, no
  `.SecurityOptions` or `.Runtimes` in `info`, and its default network is `podman`, not `bridge`. The scripts read a
  label with `inspect`, a network's members with `ps --filter network=`, and the gateway and the user-id remapping per
  engine; each was run against a real Podman.

`hq init host --profile <docker|ssh|hetzner|aws>` writes the three for the thing you hand HQ: the
container engine on this machine (`docker`, `.hq/hosts/local.yml`), a server you have (`ssh`), or a server HQ
creates in that cloud account (`hetzner`, `aws`)
([`init host`](cli.md#init-host)). The four profiles are one table: [`hq profiles --json`](cli.md#profiles) prints
each one's shape and what it gives, a host spec is one of those shapes or is refused, and
[`hq doctor --host <id>`](cli.md#doctor) checks what the host's profile needs from this machine and its accounts.

```yaml
machine:
  provider: existing # what the engine creates
runtime: compose # how pods run
transport:
  provider: ssh # how the engine reaches it
  ssh:
    address: 203.0.113.10
    user: ubuntu
```

A combination that cannot work is refused with the reason, before any cloud is touched:

| Refused                                                                 | Why                                                                   |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `runtime: in-place` with `transport.provider: ssh`                      | In place is where the engine runs, reached `local`ly                  |
| `transport.provider: local` with `machine.provider` other than existing | The engine does not create the machine it runs on                     |
| `machine.provider: existing` over `ssh` without `transport.ssh.address` | A server the engine did not create has an address only the spec knows |
| `transport.ssh.address` with a machine the engine creates               | Its address is the one the stack records                              |
| `transport.ssh.user` with `hetzner` or `aws`                            | The engine creates the server with its own login                      |
| Any other combination that is none of the four profiles' shapes         | A host is one of the profiles (`hq profiles` lists their shapes)      |

#### `machine`

| Key                        | Type                                                      | Default                       | Meaning                                                                                                                                                                                                                                                                                                             |
| -------------------------- | --------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                 | `existing` \| `hetzner` \| `aws` \| `terraform` \| `exec` | —                             | Create the server in your cloud provider's project or account, take it from [a Terraform folder of yours](#a-server-from-your-terraform) (`terraform`), ask [a program of yours](#a-machine-a-program-hands-over) for a machine (`exec`), or create nothing (`existing`: a server you already run, or this machine) |
| `exec.command`             | list of strings                                           | —                             | Required for `exec`: the program and its arguments, never a shell line. A first element with a `/` is relative to the host spec's folder; a bare name is looked up on `PATH`                                                                                                                                        |
| `exec.env`                 | `NAME: secret:NAME` map                                   | `{}`                          | Environment variables the program reads its credential from, each from the host's secret store. It gets these and a short allowlist, nothing else                                                                                                                                                                   |
| `exec.settings`            | map                                                       | `{}`                          | Anything the program needs (a pool, a region, a size). Handed to it as `config` on every call, untouched; never a secret                                                                                                                                                                                            |
| `exec.timeoutSeconds`      | 1 to 3600                                                 | `300`                         | How long one call may take; the program is stopped at the deadline                                                                                                                                                                                                                                                  |
| `terraform.folder`         | name                                                      | —                             | Required for `terraform`: the folder that declares the server, by its name under [`terraform`](#terraform)                                                                                                                                                                                                          |
| `terraform.addressOutput`  | output name                                               | `address`                     | The output that holds the server's IP address or host name: one string, or [a map](#several-servers-from-one-folder)                                                                                                                                                                                                |
| `terraform.addressKey`     | name                                                      | the host's `id`               | Where the output is a map of several servers: this host's name in it                                                                                                                                                                                                                                                |
| `terraform.apply`          | boolean                                                   | `false`                       | `false`: you apply the folder and HQ reads it. `true`: the folder is this host's, `host up` applies it and `host down` destroys it                                                                                                                                                                                  |
| `terraform.sshKeyVariable` | variable name                                             | `ssh_public_key`              | With `apply: true`: the variable that receives the host's public key                                                                                                                                                                                                                                                |
| `terraform.variables`      | map                                                       | `{}`                          | With `apply: true`: values for the folder's variables, on top of its `*.tfvars`; never a secret                                                                                                                                                                                                                     |
| `aws.region`               | region name                                               | —                             | Required for `aws`: where the instance runs                                                                                                                                                                                                                                                                         |
| `aws.instanceType`         | type name                                                 | `t3.large`                    |                                                                                                                                                                                                                                                                                                                     |
| `aws.architecture`         | `amd64` \| `arm64`                                        | `amd64`                       | The instance type's processor architecture; it picks the default image                                                                                                                                                                                                                                              |
| `aws.diskGb`               | 20–2000                                                   | `80`                          | The root volume (encrypted). Pod volumes live on it                                                                                                                                                                                                                                                                 |
| `aws.ami`                  | `ami-…` \| `ssm:/path`                                    | Ubuntu 24.04, looked up       | An image id, or a parameter that holds one. A running host is never replaced for a newer image                                                                                                                                                                                                                      |
| `aws.credentialsFrom`      | two `secret:NAME`                                         | — (the environment's own)     | `accessKeyId` and `secretAccessKey`, when the runner has no role or profile to use                                                                                                                                                                                                                                  |
| `hetzner.serverType`       | slug                                                      | `cpx32`                       |                                                                                                                                                                                                                                                                                                                     |
| `hetzner.location`         | slug                                                      | `hel1`                        | A location slug of the server provider, such as `nbg1` or `ash`; the ones your account may use are the provider's to say                                                                                                                                                                                            |
| `hetzner.image`            | string                                                    | `ubuntu-24.04`                | The host setup targets Ubuntu 24.04                                                                                                                                                                                                                                                                                 |
| `hetzner.tokenFrom`        | `secret:NAME`                                             | `secret:hetznerToken`         |                                                                                                                                                                                                                                                                                                                     |
| `firewall.sshFrom`         | list of CIDR ranges                                       | anyone                        | Who may open port 22 when it is open: these ranges only, in the cloud's firewall and in the host's own table. Name the range your converge runs from                                                                                                                                                                |
| `firewall.ssh`             | boolean                                                   | — (closed)                    | Open port 22 publicly. Closed by default: the converge reaches the host over the tailnet. **Must be explicitly `true`** for `transport.provider: ssh` with `access.provider: none`                                                                                                                                  |
| `firewall.mosh`            | boolean                                                   | `false`                       | Open the mosh port range on the public address. Mosh over the tailnet needs no rule                                                                                                                                                                                                                                 |
| `firewall.web`             | boolean                                                   | — (closed)                    | Open ports 80 and 443 publicly. **Must be explicitly `true`** for `ingress.provider: direct` on a host whose firewall the engine owns                                                                                                                                                                               |
| `firewall.host`            | boolean                                                   | on over the tailnet, else off | Harden the host itself, behind the cloud firewall: a table of its own that drops everything inbound but the tailnet's ssh and the lines above, keeps containers from the host's ssh and from its own tailnet identity, and an ssh drop-in (keys only, no forwarding). See below                                     |
| `capacity`                 | `{ cpus, memoryGb, diskGb }`                              | —                             | What this host can hold, stated by you, for any machine. A repository's `hostRequirements` are checked against it; without it the engine uses what it knows about the size the spec names, and says so when it knows nothing                                                                                        |

#### `runtime`

| Value      | Meaning                                                                                                                                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose`  | Every pod is a Compose project on the machine's container engine. The one runtime built in this release                                                                                                             |
| `in-place` | The place the engine runs in is the developer environment. No profile runs it and the schema refuses it: where there is no container runtime, [`hq sandbox setup`](sandboxes.md) renders the sandbox's setup script |

On a host that is this machine (`runtime: compose` with `transport.provider: local`), what the runtime runs is
declared like every other resource of the host, so a preview lists it and a removal takes it away:

- the host's own stage holds the front door, its network (`traefik-public`) and its file (`traefik.yml`);
- each container is a stage of its own, `<host>-<pod>`: its container, networks and volumes, named as the container engine names
  them (`alice-hello-app-1`, `alice-hello-front`, `alice-hello_repo-data`);
- the images `host images` builds are the stage `<host>-images`; `host down` removes the stage and leaves the images
  on the machine.

Before each apply the engine reads the machine back, so a container or network removed by hand is made again.
`container teardown --dry-run` and `host down --dry-run` list what would go, by name; teardown keeps the volumes
(`teardown.preserveVolumes`) and `purge` removes them. `host down` is refused while a container is still provisioned
on the host: tear it down first. On a server (`transport.provider: ssh`) the converge still starts the front door and each
container is still a Compose project. `host down` of a server you already had (`machine.provider: existing`) stops what
`host up` started on it (the gateway and the front door) and removes the credentials the host's folder
holds. The server, its container engine, the images, the volumes and the rest of `/opt/factory` stay. When the server does not answer,
the rest of the host is removed and a warning says that nothing on the server was stopped.

#### `transport`

| Key                      | Type                 | Default                    | Meaning                                                                                                                                                                                                                                                             |
| ------------------------ | -------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`               | `local` \| `ssh`     | —                          | `local`: the engine runs on the host (this machine). `ssh`: it logs in to a server                                                                                                                                                                                  |
| `ssh.address`            | host name or address | —                          | Required for `machine.provider: existing` over `ssh`: where the server is                                                                                                                                                                                           |
| `ssh.user`               | login name           | `root`                     | The login of a server you run, or of the machine your `exec` program hands over (it is told this login): root, or a user with passwordless `sudo`. A server `hetzner` or `aws` creates has its own                                                                  |
| `ssh.keyFrom.privateKey` | `secret:NAME`        | `secret:hostSshPrivateKey` | The host's root key, in the secrets store. **Minted by the first `host-up`** when both names are unset; half a pair is refused                                                                                                                                      |
| `ssh.keyFrom.publicKey`  | `secret:NAME`        | `secret:hostSshPublicKey`  | For `machine.provider: existing` the pair is yours to set (the orchestrator mints only for hosts it creates)                                                                                                                                                        |
| `local.runAs`            | `self` \| `root`     | `self`                     | `transport.provider: local` only: run the converge as the user who runs the verbs (a user who can use the container engine), or as root, with the folder `/opt/factory` and hq itself run as root (its containers, networks and files are made by hq's own process) |
| `local.port`             | port                 | `80`                       | `transport.provider: local` with `ingress.provider: none` only: the port of this machine's loopback the web answers on                                                                                                                                              |

**The host's own firewall.** The cloud firewall sits outside the machine, so it
says nothing about what a container on it can reach. Over the tailnet,
`host converge` also loads a table of the host's own (separate from the
orchestrator's firewall service, so stopping that never flushes it): inbound is
dropped except replies, ping, the tailnet's ssh and whatever the `firewall` lines
open to the world, and a container can neither reach the host's ssh on any of
its addresses, nor go out through the host's own tailnet device, nor ask the
cloud's metadata address (which answers as the server) for anything. The host's
own requests are not affected, so a host that needs that address keeps it. Rules are
checked, a five-minute rollback is armed, and only after a **fresh** ssh
connection works does the run cancel it; if the connection cannot be made the
verb fails and the host opens itself again. A converge reached on the public
address (the first one of `host up`) loads no table; the next one, over the
tailnet, does. `firewall.host: false` removes it. Every converge then
tests the table the way a developer would: one throwaway container on a fresh
network tries the host's network gateway, its private-network address, its
public address and the cloud's metadata address, and the converge fails if any
of them opens. If a rule or the private network ever shuts you out, the way
back in is [Break-glass](first-week.md#break-glass-the-way-back-in-to-a-host).

**What the converge sets on the container engine and the kernel.** Every
`host converge` writes the same few settings, so a host holding many pods does
not meet a hidden ceiling. Nothing here is a choice of the spec.

- _The engine's network pools._ Each pod takes a network of its own, and the
  engine's built-in pools hold only about thirty. The converge gives it
  `192.168.0.0/16` cut into small networks (1024 of them). The proxy networks
  are a separate range, `172.16.0.0/16`, handed out one slot per pod from a
  ledger on the host: a pod keeps its slot, `teardown` keeps it, `purge`
  releases it, and a full table is a refusal that names the 256 slots.
- _Log size._ A container's output is kept to three files of 20 MB, instead of
  everything, on the one disk every pod shares.
- _Live restore._ Containers keep running while the engine restarts.
- _What the host's own services keep._ The edge router, the coordination
  server and the tunnel client run with every capability dropped (the router
  keeps the one that binds a low port), no privilege gain, a process cap and a
  memory ceiling, and the router and the tunnel client with a read-only root. A
  tunnel client that started without these flags is recreated by the next
  converge.
- _Kernel limits._ File watchers, process ids, tracked connections and the
  neighbour table are counted for the whole host, and every pod's developer is
  the same user on it, so the stock values run out for a few dozen pods together.
  The converge raises them in `/etc/sysctl.d/90-factory.conf`, with the reason
  beside each line, and reads every value back: a limit that did not take ends
  the converge.

The engine settings are merged over the file already in use (a runtime the
nested-containers install registered stays), checked by the engine itself before they
replace it, and applied with one restart; a host that already says all of it is
left alone, and the run prints `docker-daemon=unchanged`.

With `machine.provider: aws` the engine creates a key pair, a firewall group built from
the same `firewall` lines, one instance and a static address (so the address
survives a stop and start), in the account's default network. It logs in as the
image's own user and becomes root with `sudo`; the instance's metadata service
answers session tokens only. It uses the credentials your cloud tooling already
finds (a role, a profile, the environment), and stores none unless you name
them with `credentialsFrom`. The state bucket, when it is in the same cloud
account, must be in the same region.

A server you already run (`machine.provider: existing` over `ssh`) may log in as root or as any user with
passwordless `sudo`. **Experimental:** `machine.provider: existing` has no end-to-end test against a VM of your own, so try `host-up` on a throwaway VM first
([Known limits](known-limits.md#what-is-experimental)).

#### A host on this machine

`transport.provider: local` with `machine.provider: existing` is the machine you run `hq` on. `hq init host --profile docker`
writes the whole spec (`examples/.hq/hosts/docker.yml`): `runtime: compose`, `ingress.provider: none`, `dns.provider: manual`
with the one zone `localhost`, `access.provider: none`, the state in your config folder (`backend: file`) and
`image.namespace: localhost/hq`. It needs no server, no zone, no ssh key, no registry and no token. **Experimental:**
what has run, and what has not, is [Known limits](known-limits.md#a-host-on-this-machine).

- _The converge._ The engine reaches the machine with no ssh. It checks that the container engine and its compose
  plugin are there and installs nothing; it writes only in the host's own folder (`hq/hosts/<id>` under `$XDG_DATA_HOME`, else under
  the `share` folder of `~/.local`, or `/opt/factory` with `transport.local.runAs: root`) and its own containers. The keys that
  would change the machine (`firewall`, `security.userns: remap`) are refused.
- _The images._ `hq host images --host <id>` builds the host's images on the machine, from the engine's own sources
  (the base image, and the gateway's when the spec has a `gateway:` block), and tags them under `localhost/hq`. They are never pulled, so there is no registry and no read token.
- _The names._ Every name is under `localhost`, which always resolves to the machine itself, so there is no record to
  write: a container answers at `http://<name>.localhost` (with `:<port>` when `transport.local.port` is not 80), and with a
  `gateway:` block the gateway is `gateway.localhost` and the app `app.localhost`. The reverse proxy is published on
  `127.0.0.1` only.
- _A shell._ `hq container shell --host <id> --user <login> --repo <file>` opens a shell in the container, as the
  repository's user, in the clone.
- _Removing it._ `hq host down --host <id> --yes` removes what `host up` started and refuses while a container is
  still provisioned. The images, the host's folder and the containers' volumes stay.
- _A host that ends itself._ A host whose state is `ephemeral` (`state.backend`, the default of `init host
--profile docker` where `CI` is set) is for a host that should not outlive its run (a CI job): `hq host up --host <id>
--ttl 2h` sets how long it lives. Before anything is created it writes the moment (`expiry/expires_at` in the host's folder, UTC) and
  starts a timer on the machine, in a session of its own and without the runner's `RUNNER_TRACKING_ID`, the variable
  a CI runner finds the processes of a job by when it ends the job: if the job is killed, cancelled or loses
  its runner, the timer is still there on a machine that outlives the job (a self-hosted runner, your own machine; a
  runner that is discarded with the job takes the host with it, and has nothing left to stop). At the moment it removes the scratch folders of `hq pod run` (`.runs`) from the host's running
  containers, stops every container of the host (the proxy, the pods, the gateway) and records `expired` in
  `expiry/state`. It stops and removes nothing else: the images, the volumes and the state stay, and `host up` starts
  the host again. `--ttl` takes `45s`, `90m`, `2h` or `1d` (at most `7d`; default `4h`); `host up` again
  moves the moment, and `host down` ends the timer. A developer's pod has no such clock:
  it sleeps when nobody uses it, only where the fleet sets `sync.sleep` ([Pods that sleep](fleet.md#pods-that-sleep)), and is never removed by time.

- _Pods share the machine._ A fleet with a `pod:` block must name `pod.limits.memory` and `pod.limits.cpus` for such a host
  (`validate` and `provision` refuse it otherwise): each member's compose file carries them, and `machine.capacity`,
  `pods.max` and `pods.memoryOvercommit` hold the pods to a share of the machine. `plan host --pods <n> --fleet <file>`
  prints the memory and processor ceilings of `n` pods against it. People other than you come in through the gateway
  ([Several people on one machine](teams.md#several-people-on-one-machine)).

Moving such a host to a server later is a second host spec and `hq host move --from <id> --to <id>`, which copies
the gateway's data and the pods' volumes ([Moving a host](moving-hosts.md)).

### `ingress`

| Key                 | Type                                                                     | Default                                                              | Meaning                                                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`          | `cloudflare-tunnel` \| `direct` \| `caddy-direct` \| `tailnet` \| `none` | —                                                                    | A private tunnel from your edge to the host's reverse proxy, with TLS at your edge; the host serving the web itself (`direct`); the gateway and the app of a host that is this machine on your tailnet (`tailnet`); or no public ingress |
| `tailnet.domain`    | `<tailnet>.ts.net`                                                       | —                                                                    | `tailnet`, required: your tailnet's DNS name (the admin console's DNS page shows it). It makes the gateway's name `<host id>-gateway.<domain>`, which is `gateway.host`                                                                  |
| `tailnet.device`    | DNS label                                                                | `<host id>-gateway`                                                  | `tailnet`: the gateway's device name under the tailnet, so `gateway.host` is `<device>.<domain>`. Name it when you want a name that is not tied to the host id; it is never the host's own device (`<host id>`, `<host id>-<n>`)         |
| `tailnet.tag`       | `tag:<name>`                                                             | —                                                                    | `tailnet`, required: the tag the gateway's device joins with                                                                                                                                                                             |
| `tailnet.oauthFrom` | `clientId`, `clientSecret` (`secret:NAME`)                               | `secret:tailscaleOAuthClientId`, `secret:tailscaleOAuthClientSecret` | `tailnet`: the tailnet's OAuth client that mints the device's join key (scopes `auth_keys` write and `devices:core` read)                                                                                                                |
| `accountId`         | string                                                                   | —                                                                    | Your DNS and edge provider's account id (non-secret). Required for the tunnel                                                                                                                                                            |
| `tokenFrom`         | `secret:NAME`                                                            | `secret:cloudflareApiKey`                                            | Tunnel permissions                                                                                                                                                                                                                       |
| `tls.email`         | email                                                                    | —                                                                    | `direct` and `caddy-direct`, required: the contact for the certificate authority's account                                                                                                                                               |
| `tls.caServer`      | URL                                                                      | the authority's production directory                                 | `direct` and `caddy-direct`: another authority's directory, a staging or test one to try the setup                                                                                                                                       |

`ingress: none` is legal (a host reachable over your private network only);
a repository with `public:` ports on it validates with a **warning**.

`ingress: direct` has the host terminate TLS itself: the proxy listens on 80 and
443, obtains one certificate per hostname from the authority over the HTTP
challenge on first use, keeps them in a host directory (so a restart or a
recreate keeps them) and redirects 80 to 443. It needs no cloud account and no
tunnel. Because the ports are public, you open them with an explicit line
(`machine.firewall.web: true` on a host whose firewall the engine owns; your own
firewall on an existing VM), the gateway's sign-in check does **not** trust
forwarded headers, and the host's names are plain address records at the
host's own address (written by the DNS provider, or by you under
`dns.provider: manual`: one wildcard record covers them). Certificates are issued
per name, so an authority's rate limits bound how many names one domain can
add in a week; point `tls.caServer` at a staging directory to rehearse.

`ingress: tailnet` (**experimental**) is for a host that is this machine
(`transport.provider: local`, `access.provider: none`) and lets other people
reach its gateway and its app over your tailnet, with no zone, no public port and
nothing installed on the machine. The engine runs ONE extra container, a
tailnet device of its own named `<host id>-gateway`, or `tailnet.device` when the spec says (the sidecar), on the
host's private container network. It has no published port, runs in userspace
networking with every capability dropped and a read-only root, and serves two
HTTPS ports of one name (`gateway.host`, which the schema holds to
`<host id>-gateway.<tailnet.domain>`):

| Address                                    | What answers                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| `https://<host id>-gateway.<tailnet>`      | the gateway: sign-in, and what `hq login --server https://<name>` takes |
| `https://<host id>-gateway.<tailnet>:8443` | the web app (`gateway.app.serve: host` is required)                     |

The gateway and the app are two ports of one device because the tailnet gives a
device one name and one certificate and nothing under it; one device keeps one
name, one certificate and one cookie scope, and counts once against the
tailnet's devices. Funnel is never used: only devices of your tailnet, and
only those your tailnet policy lets reach the tag, can connect, and a device
outside the tailnet gets no answer at all.

Pods keep their `*.localhost` names on this machine (`dns.zones: [localhost]`)
and reach the gateway through the proxy (`http://traefik`), because a pod does not
resolve a tailnet name. The sign-in's return address and the GitHub App's callback are
the app's tailnet origin. Other people reach a pod through the gateway's
sign-in, not by name: the zone path (one wildcard record to the machine's tailnet
address and a certificate from a DNS challenge) is not built.

What you do once, and what `host up` does:

1. In the tailnet's settings (DNS), switch **HTTPS certificates** on. `host up`
   asks the device for the tailnet's certificate domains and, if its name is not
   among them, stops and says this.
2. In the tailnet's policy, let the OAuth client own `tailnet.tag` and let the
   people who may sign in reach it. Store the client's id and secret
   (`hq setup plan --host <id>` lists the names).
3. `host up` asks the tailnet for its devices through the client. If no device
   named `<host id>-gateway` exists, it mints one single-use, tagged key, hands
   it to the sidecar in a private file (never a command line) and the device
   joins. If one exists, no key is minted and the device's own state is kept;
   a device whose state was lost must be deleted in the admin console first,
   and `host up` says so. The sidecar is recreated only when its serve
   configuration, image or flags change.
4. `host up` waits until the device is `Running` and the tailnet names it
   exactly as `gateway.host` says; if the tailnet gives it another name (a
   taken name gets a numeric suffix) it stops and names the real one.

5. Taking the device away is part of the spec: `host down` removes the sidecar, and so does a
   `host up` of a spec that no longer says `ingress: tailnet` (another provider, or no `gateway:`
   block). The device's state volume (`tailnet-gateway-state`) is kept, as the gateway's data
   volume is, and the tailnet's record of the device is deleted in the admin console.

The device's address is on the tailnet's `100.64.0.0/10` range. A home router
that blocks DNS answers in private ranges (DNS rebinding protection) can make
the name fail on a device behind it: allow the tailnet's domain there.

`ingress: caddy-direct` is `direct` with a second proxy of its own in front, which
owns ports 80 and 443 and obtains the certificates, while the proxy that carries
the routes is no longer published at all and sees plain requests on the host's
private network, as it does behind a tunnel. Everything else is the same as under
`direct`: the explicit line that opens the ports, the unproxied address records,
`tls.email` and `tls.caServer`, a host directory that keeps the certificates.
What differs is when a certificate is requested and for which names. It is
requested the first time a name is visited, and only for the names under the
host's own `dns.zones` (the proxy asks a check inside its own container, which
answers yes for a zone and its subdomains and no for anything else), so a request
for another domain never reaches the authority. Within a zone it is looser than
`direct`, which asks only for a name some route has: any name under the zone that
resolves to the host can make it ask. For that reason `dns.provider: route53`,
whose wildcard record makes every name resolve, is refused with it; a record
per name, or `manual` with a wildcard you control, is your decision. Two things
to know before choosing it: a service that reads the visitor's address from the
forwarding header sees the second proxy's address on the way (the gateway's
per-address limits are then shared), and the way the certificate requests are
made has been run with a local certificate authority only, not against a live
authority. `examples/.hq/hosts/caddy-direct.yml` is a complete host that uses it. **Experimental:** `caddy-direct` has
not run against a live authority ([Known limits](known-limits.md#what-is-experimental)).

### `dns`

| Key                                              | Type                                        | Default                   | Meaning                                                                                                                                                                                             |
| ------------------------------------------------ | ------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                                       | `cloudflare`, `route53`, `manual`, `custom` | `cloudflare`              | Where names are written: through an API per name, as one wildcard record the host keeps (`route53`), by you (`manual`), or by [a module of your own](#names-a-module-of-your-own-writes) (`custom`) |
| `route53.hostedZoneId`                           | zone id                                     | —                         | Required for `route53`: the hosted zone the wildcard record is written in                                                                                                                           |
| `custom.module`, `custom.env`, `custom.settings` | a path, a `NAME: secret:NAME` map, a map    | —                         | `provider: custom`: your module writes the records (`env` and `settings` as for any provider block: the credential from the store, and anything else, untouched)                                    |
| `custom.records`                                 | `wildcard` \| `per-name`                    | `wildcard`                | Whether your module covers every name with a wildcard record, or declares one record per developer name                                                                                             |
| `zones`                                          | zone[] (≥1)                                 | —                         | Zones the orchestrator may write into. `hostnames.zone` must be one of them; the first is the default                                                                                               |
| `tokenFrom`                                      | `secret:NAME`                               | `secret:cloudflareApiKey` | DNS edit on the listed zones. Ignored by `manual`                                                                                                                                                   |
| `records`                                        | `api` \| `program`                          | `api`                     | `cloudflare` only: how each developer's names are written. `api`: tagged writes from the runner. `program`: resources of that developer's own small program, applied like the host's                |

Only records carrying `managed-by=factory/<id>` are ever created, updated
or deleted — [DNS ownership](dns-ownership.md).

With `records: program` each developer's names are kept by a small program of
that developer's own: two developers never wait on each other, a provision
never touches the host, and a name that is no longer held is removed by the
next run. A host moves to it one developer at a time: on a developer's next
provision or sync, the records written the earlier way under their names are
removed and the program creates them. The name is missing for the seconds in
between.

With `provider: manual` the engine writes no record and holds no DNS
credential. You create the names yourself, at any DNS host (typically one
wildcard record per zone), and each provision or teardown logs which names
must resolve to what.

With `provider: route53` the host itself keeps one wildcard record per zone,
pointing at its own address, in a hosted zone of your cloud account. Every name
the engine serves is one label under a zone, so the wildcard covers them all and
a provision or a teardown writes nothing. It needs `ingress.provider: direct`
(a wildcard address record can only point at a host that answers on its own
address), and the record is removed with the host. A wildcard answers for every
name under it, so in a fleet of several hosts (`hosts` in the fleet file) each such
host needs a zone of its own: `validate` refuses two hosts that share one.

### `access`

| Key                                | Type                                 | Default                             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                         | `tailscale` \| `none`                | `none`                              | How engineers reach their pods: over your private network, or not over a network of the host's (`none`: the engine reaches the host over `transport`, and pods are opened with `hq container shell` on this machine or ssh on a server's public address)                                                                                                                                                                                                                                                            |
| `tailscale.tag`                    | `tag:…`                              | —                                   | The access tag every pod joins with; required for `tailscale`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `tailscale.podTag`                 | `tag:…`                              | the host's `tag`                    | The tag pods join with, when it should differ from the host's. Then your tailnet policy can say people reach pods and nothing starts from the host or a pod; `hq setup tailnet-policy` prints and checks it ([The tailnet policy](#the-tailnet-policy)). A device keeps its tag until it joins again                                                                                                                                                                                                                |
| `tailscale.group`                  | `group:…`                            | every tailnet member                | The policy group that holds this team's people, when several teams share one tailnet. The policy lets that group reach this team's pods and no one else's ([Several teams on one tailnet](#several-teams-on-one-tailnet))                                                                                                                                                                                                                                                                                           |
| `tailscale.oauthFrom.clientId`     | `secret:NAME`                        | `secret:tailscaleOAuthClientId`     | Join keys are minted **on your runner** from this, one per pod, and never stored on the host                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tailscale.oauthFrom.clientSecret` | `secret:NAME`                        | `secret:tailscaleOAuthClientSecret` |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tailscale.registration`           | `{ attempts, delayMs, maxDelayMs? }` | `{ 8, 5000 }`                       | How many times `provision` checks that a pod's device registered under its exact name (1–12 checks), and how long it waits between them: `delayMs` after the first check that finds nothing, doubling after each one up to `maxDelayMs` (default 30 000, or `delayMs` when that is longer; set it equal to `delayMs` for a fixed wait). Each is at most 60 000 ms, and all the waits together at most 5 minutes. The default waits 5, 10, 20, then 30 seconds between the eight checks, 155 seconds before it fails |

**The host itself is reached the same way.** Under `tailscale`, every host
action (`host-up`, `host-converge`, `host-diagnostics`, `fleet-sync`, and the
container verbs) ssh-es to the host's **tailnet address**, never its public
one, so the cloud firewall carries no TCP/22 (`machine.firewall.ssh` is unset
and stays unset). On a runner the control-plane workflow installs a pinned
`tailscale` daemon; the engine mints an **ephemeral**, single-use key under the
host's own `tailscale.tag`, joins as `<host id>-runner-<random>` for the length
of the job, and logs out at the end (a cancelled job's node expires on its own).
On a machine already on the tailnet, yours included, the engine uses it as is.
Two things your tailnet must allow: the OAuth client may mint keys for the tag
(`auth_keys` write, the same it needs for the host), and the tag may reach
itself on port 22 (the default policy allows everything; a restrictive one
needs `tag:X -> tag:X:22`). When the tailnet path is not usable the engine says
why and tries the public address, which fails by name once the firewall is
closed. `host-up` on a host that is not on the tailnet yet, a new server in
particular, applies the firewall **twice**: 22 open for the one converge that
joins it, then closed.

**Port 22 is checked, not assumed.** Every `host-up` and `host-converge` looks
at the host's public port 22 from the runner, so a run that stopped between the
two applies cannot leave it open unnoticed. When the port answers and the host
is reachable over the tailnet, the run applies the closed firewall itself and
waits (up to about 30 seconds) for the cloud to take it. When the port answers
and the host is **not** reachable over the tailnet, the run **fails** with a
message naming the port and the tailnet rule to fix: closing it from there
would lock you out, and leaving it open must not look like success. Fix the
tailnet path and run `host-up` again. `host-diagnostics` only reports an open
port and never changes anything. `tailnet-policy-check` prints the policy fragment for the host and then checks the live tailnet policy (`setup tailnet-policy --check`); it reads the tailnet's API with the host's own OAuth client and joins nothing. `FACTORY_TAILSCALE` names the CLI prefix (the
workflow sets `sudo -n tailscale`).

### The private network's client version

A host on `access.provider: tailscale` runs the `tailscale` client at version 1.106 or later, the first release with the hybrid
post-quantum key exchange (ML-KEM-768 with X25519) between two devices that both run it. The host
installs it from the client's stable apt repository, whose signing key is checked against a pinned
fingerprint. The first-boot script and every converge read `tailscale version`. A converge updates a host
below the minimum from the same stable repository, in a unit of its own so that the daemon's restart cannot
cut the update short, and stops with the update command (`apt-get update && apt-get install --only-upgrade tailscale`) if the repository has nothing newer. If the update
restarts the daemon under the session that runs the converge, the next converge finds the host current. The
minimum is the number the base image is built against (`images/base/tailscale.pin.json`). A host you already
run (`machine.provider: existing`) is updated by the bootstrap the same way.

Data between the host and any device that also runs 1.106 or later is protected against being recorded
today and decrypted later, which covers the control plane's ssh to the host and an engineer's ssh to a
pod. Engineers update the `tailscale` client on their own devices to the same version, and `hq doctor` shows
whether this device's connection to a pod is hybrid ([Bring your own cloud](byoc.md#what-the-private-network-protects)
has the whole picture, including the keys that stay as they are).

### The tailnet policy

Your tailnet's access policy decides who may open a connection to a pod. It lives in your tailnet, so the
engine never writes it: it prints the part your host implies and checks the live policy. Pods that join with the
host's own tag (no `podTag`) share that tag with the host, so no policy can tell them apart; `orchestrator
validate` warns about it, and `--check` cannot pass.

1. Pick a tag for pods, for example `tag:dev-pod`, and set `access.tailscale.podTag` to it in the host spec.
2. Let your OAuth client mint keys for that tag too (`auth_keys` write), in the tailnet's settings.
3. Print the policy the host implies: `hq setup tailnet-policy --host <id>`. It declares both tags,
   lets people reach pods on the pods' ssh ports (`--ports <a-b>`, default `2201-2299`) and mosh, and lets
   people and the runner reach the host's ssh. Nothing in it has the host or a pod as a source.
4. Merge that into your tailnet's policy file yourself (the tailnet's access controls page), and save it.
5. Check it: `hq setup tailnet-policy --host <id> --check` reads the live policy with the host's own
   OAuth client (the `policy_file` read scope) and exits `1` while a rule lets the host or a pod start a
   connection, a wildcard source included.
6. Run `provision` again for pods that already exist: a device keeps the tag it joined with until it joins
   again.

#### Several teams on one tailnet

Teams that share a tailnet (each team is a fleet with its own host or hosts) need one policy in which each team's
people reach that team's pods and no one else's. Each team's host spec says two things in its `access.tailscale`
block: the pod tag its pods join with (`podTag`) and the policy group that holds its people (`group`, for example
`group:acme-devs`: `group:`, then lowercase letters, digits and dashes).

```yaml
access:
  provider: tailscale
  tailscale:
    tag: tag:acme-host
    podTag: tag:acme-pod
    group: group:acme-devs
```

A tailnet policy names tailnet users and groups, not GitHub logins. The host spec only says which group is the
team's; **who is in the group is your identity-provider mapping in the tailnet**, set by the tailnet's admin. Put
each team's people in its own group there.

Print one fragment for all the teams by naming each fleet file (the first one, then `--against` for every other):

```sh
hq setup tailnet-policy acme/.hq/factory.yml --against beta/.hq/factory.yml
```

```text
// Policy fragment for 2 teams on one tailnet: acme/.hq/factory.yml, beta/.hq/factory.yml. Merge it into your tailnet's policy file; the engine never writes it.
// Each team's rule lets that team's group reach that team's pods and no other team's.
// The groups are group:acme-devs, group:beta-devs. Who is IN a group is your tailnet admin's identity-provider mapping: a policy names tailnet users and groups, not GitHub logins.
// Nothing here has a host or a pod as a SOURCE except each host's own ssh (the converge runs from a runner that joins with the host's tag).
"tagOwners": {
  "tag:acme-host": ["autogroup:admin"],
  "tag:acme-pod": ["autogroup:admin"],
  "tag:beta-host": ["autogroup:admin"],
  "tag:beta-pod": ["autogroup:admin"]
},
"acls": [
  // Team acme/.hq/factory.yml: group:acme-devs reaches the team's pods (tag:acme-pod): ssh on the pod's own ports, and mosh.
  { "action": "accept", "src": ["group:acme-devs"], "dst": ["tag:acme-pod:22,2201-2299,60000-61000"] },
  // Team acme/.hq/factory.yml: group:acme-devs and the runner (which joins with tag:acme-host) reach the team's host ssh.
  { "action": "accept", "src": ["group:acme-devs", "tag:acme-host"], "dst": ["tag:acme-host:22"] },
  // Team beta/.hq/factory.yml: group:beta-devs reaches the team's pods (tag:beta-pod): ssh on the pod's own ports, and mosh.
  { "action": "accept", "src": ["group:beta-devs"], "dst": ["tag:beta-pod:22,2201-2299,60000-61000"] },
  // Team beta/.hq/factory.yml: group:beta-devs and the runner (which joins with tag:beta-host) reach the team's host ssh.
  { "action": "accept", "src": ["group:beta-devs", "tag:beta-host"], "dst": ["tag:beta-host:22"] }
]
```

Each team has one rule for its pods, and no rule names another team's pod tag, so a person in `group:acme-devs`
cannot open a connection to `tag:beta-pod`. As with one team, nothing has a host or a pod as a source, apart from
each host's own ssh.

With several teams the command refuses what would let one team's rule admit another team's people, and says which
teams and which field:

- a team without a `group` or without a `podTag` (a rule for "every member" would admit the other teams);
- two teams in one group;
- a tag, host or pod, that two teams share.

A host that is a node of a gateway cluster (`gateway.cluster`) adds one more rule for its team: the nodes' tag
reaches that same tag on the cluster port (default 7000), so the nodes reach each other by tag, and nothing else
starts from that tag. The cluster's nodes share one host tag and the pods use another. The same rule appears in the
fragment for a single host.

Check the live policy with the same files and `--check`:

```sh
hq setup tailnet-policy acme/.hq/factory.yml --against beta/.hq/factory.yml --check
```

It reads the live policy with the first fleet's host OAuth client (the `policy_file` read scope) and reports
**each team on its own line**: `team acme/.hq/factory.yml: its rules are there`, or `team beta/.hq/factory.yml: 1 rule(s) missing`
followed by the rule it lacks (a rule for the team's group on the pod tag's port 22, and for a cluster node the
cluster port). After the teams it lists any rule that lets one team's people reach another team's pods (another
team's group, `autogroup:member` or `*` on a pod tag) and any rule that lets a host or a pod start a connection.
It exits `0` when every team has its rules and none of those rules is in the policy, and `1` otherwise.

### `terraform`

The Terraform folders this host reads, each under a name of your choice. [`machine.terraform.folder`](#machine) names the one that declares
the server; [`secrets.terraform`](#outputs-as-secrets) takes values from the outputs of any.

| Key                    | Type                    | Default          | Meaning                                                                                          |
| ---------------------- | ----------------------- | ---------------- | ------------------------------------------------------------------------------------------------ |
| `<name>.dir`           | folder                  | —                | Required: the Terraform folder, relative to the host spec's folder                               |
| `<name>.workspace`     | name                    | the folder's own | The Terraform workspace                                                                          |
| `<name>.backendConfig` | list                    | `[]`             | What `terraform init -backend-config` takes: files read from `dir`, or `key=value`               |
| `<name>.env`           | `NAME: secret:NAME` map | `{}`             | Environment variables for Terraform, its providers and its backend, from the host's secret store |
| `<name>.passEnv`       | list of names           | `[]`             | Variables handed on from the environment `hq` runs in, such as `AWS_PROFILE`                     |

The program and its version are the ones the folder's own files say, so they are written once, where Terraform's other tools read them:

- OpenTofu (`tofu`) when the folder has an `.opentofu-version`, a `.tofu` file, or a `.terraform.lock.hcl` that OpenTofu wrote; `terraform` otherwise.
- The exact version in `.opentofu-version` or `.terraform-version`, or an exact `required_version`. HQ refuses another version of the program,
  and the deploy workflow installs this one, so a workflow needs it said.

### `secrets`

| Key                          | Type                                                         | Meaning                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `provider`                   | `orchestrator` \| `factory-secrets` \| `aws-secrets-manager` | Where every `secret:NAME` resolves                                                                                            |
| `awsSecretsManager.region`   | region name                                                  | `aws-secrets-manager` only, required: the region the secrets are kept in                                                      |
| `awsSecretsManager.prefix`   | path                                                         | Each name is the secret `<prefix>/<NAME>`. Default `orchestrator/<host id>`                                                   |
| `awsSecretsManager.kmsKeyId` | key id, ARN or alias                                         | The key a secret created by `hq secrets set` is encrypted with (default: service)                                             |
| `terraform`                  | `NAME: <folder>.<output>` map                                | Secrets that are [outputs of a Terraform folder](#outputs-as-secrets), the folder by its name under [`terraform`](#terraform) |

- `orchestrator` — **the store**: the host's own encrypted store, kept beside its
  state in a bucket in your own cloud account, with nothing committed to any
  repository. Seed with
  `hq secrets set` (one name per call, the value on stdin).
- `factory-secrets` — a JSON `name → value` map handed to the workflow as ONE
  secret (`FACTORY_SECRETS`), for callers that cannot pass many names.
- `aws-secrets-manager` — one secret per name in your own cloud account's secrets
  service, `<prefix>/<NAME>`, holding the value as it is (a multi-line key needs no
  wrapping). The engine reads them with the credentials the runner holds: the
  standard `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`
  variables, which `state.oidc` fills with a role's session, so one role
  opens the state and the secrets and no key is held anywhere. Scope the role to
  the prefix: `secretsmanager:GetSecretValue` on `<prefix>/*` to run a host,
  and `CreateSecret`, `PutSecretValue` and `ListSecrets` for `secrets set` and
  `secrets list` (`kms:Decrypt`, and `kms:GenerateDataKey` for a key of your own,
  as well). `secrets list` shows names only; `secrets set` creates the secret, or
  puts a new version on one that exists. The requests are signed by the engine
  itself (no SDK); `examples/.hq/hosts/aws-oidc.yml` is a host that uses it. **Experimental:** it is tested against
  faked endpoints only ([Known limits](known-limits.md#what-is-experimental)).

### `state`

| Key         | Type                            | Default             | Meaning                                                                                                                                                                   |
| ----------- | ------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accountId` | 32 hex digits                   | —                   | The account that holds the state bucket (an identifier, not a credential). Required for `r2`, refused for `file`, `ephemeral` and `s3`                                    |
| `app`       | lowercase, digits, `-`          | `orchestrator-host` | The name the state is kept under (`<app>/<host id>`). Never change it after the first run: the secrets stored beside the state are keyed by it                            |
| `backend`   | `r2`, `s3`, `file`, `ephemeral` | `r2`                | Where the state lives: a bucket in your edge account, a bucket in your cloud account, this user's data folder, or a folder that ends with the machine ([State](state.md)) |
| `region`    | region name                     | —                   | `backend: s3` only, required: the region of the state bucket                                                                                                              |
| `bucket`    | bucket name                     | —                   | `backend: s3` only, required: the bucket, a name nobody else has. The first write makes it when it is not there                                                           |
| `oidc`      | block                           | —                   | `backend: s3` only: open the state with a role the runner assumes through its identity token, so no key is held anywhere (below)                                          |

The one credential a runner needs is `REPLICATOR_STATE_TOKEN`: a token scoped to
the account that holds the bucket. Pass it as a secret of that name in your
repository's workflow settings.

`backend: s3` keeps them in a bucket in your cloud account, opened with the credentials in the
environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` for a role); the engine
stores none, and no edge account is involved. Scope that role to the state bucket.

**Experimental:** `backend: s3` and `state.oidc` are tested against faked endpoints only; neither has
run against a real account ([Known limits](known-limits.md#what-is-experimental)).

`state.oidc` is how a CI runner holds no key at all. The runner proves who it is with
the identity token its CI mints (a job with `permissions: id-token: write`;
on any other runner, a token file named by `AWS_WEB_IDENTITY_TOKEN_FILE`), and the engine
swaps it for short-lived credentials of the role before it opens the state:

```yaml
state:
  backend: s3
  region: eu-west-1
  bucket: acme-hq-state
  oidc:
    roleArn: arn:aws:iam::123456789012:role/orchestrator-state
    # audience: sts.amazonaws.com   (the default: the role's trust policy must accept it)
    # sessionName: orchestrator-<host id>   (the default: what the cloud's audit log shows)
```

The role is an identifier, not a credential. Its **trust policy** is the whole access control:
it names the identity provider, the audience and the repository (and branch or environment)
allowed to assume it, and its permissions are the state bucket's (plus what the host's own
cloud calls need: the same session is the program's credential, so `machine.aws.credentialsFrom`
beside it is refused). The session lasts as long as the role allows, one hour by default,
and the engine renews it when under five minutes are left. `examples/.hq/hosts/aws-oidc.yml` is a
complete host that holds no key. The role, its trust policy and the identity provider are
yours to create; the engine neither creates nor checks them, and a role that refuses the
token fails the verb naming the role, the audience and the trust policy.

`backend: file` keeps the state and the encrypted secrets in the data folder
of the user who runs the verbs (`$XDG_DATA_HOME/hq/state`, else `hq/state` in the `share` folder of `~/.local`).
It needs no account and no token, so `hq secrets set` and `secrets list` work
offline. It lives on that one machine: back the folder up, carry it with `hq state export`
and `hq state import`, or move the state to a bucket (`hq state move --to r2`) when a
second runner (a workflow, a teammate) must open the same host.

`backend: ephemeral` is the same without the promise: the state is kept in the run's folder
(`$XDG_RUNTIME_DIR/hq/state`, else one in the system's temporary folder) and ends with the
machine, unless `hq state export` takes it along. It is the default of `--profile docker`
where `CI` is set: a sandbox or a CI job. [State](state.md) has the paths, the export and
import, and `state move`.

`examples/.hq/hosts/vendor-free.yml` is a complete host that names no vendor: your own VM,
`transport: ssh`, `ingress: direct`, `dns: manual`, `access: none` and the state in a folder. It needs no vendor
credential, but it needs the root key of your VM, because the engine mints keys only for servers
it creates. Store both halves first, then plan:

```bash
hq secrets set hostSshPrivateKey --host .hq/hosts/<your-id>.yml < ~/.ssh/id_ed25519
hq secrets set hostSshPublicKey  --host .hq/hosts/<your-id>.yml < ~/.ssh/id_ed25519.pub
hq plan host <your-id>
```

Run before the keys are stored, `plan host` stops with a line that names them.

State necessarily holds host secrets (the tunnel's credential, the key
resource). The control is **who holds the backend and the decryption key**
([what is in your state](byoc.md#what-is-in-your-state)).

### `image.pull.tokenFrom`

A registry read token, by name. The images your own pipeline builds are private
by default, so a host needs it unless you made the packages public.

### `image.namespace`

The registry namespace the host's images come from, such as `ghcr.io/acme`: the
one your own image pipeline pushes to. `gateway.image` defaults to
`<namespace>/factory-gateway` and `image.netImage` to
`<namespace>/factory-base:<float>`. Required, unless the host names both images in full. How to build the images first:
[quickstart](quickstart.md#build-your-images-first); moving an existing host: the "Your HQ now builds its images" section of
`UPGRADING.md`.

### `image.signedBy`

The repository and the branch whose image pipeline (`.github/workflows/images.yml`) built and signed the
host's images, as `owner/name@branch`, such as `acme/hq@main`. Required when `image.namespace`,
`image.netImage` or `gateway.image` names a registry: the signer is never assumed for an image you chose, and
the branch is never assumed either (it is your repository's default branch, the one the pipeline runs from).
The pipeline publishes each image as one multi-arch index (linux/amd64 and linux/arm64, with provenance and a
bill of materials) and signs it keyless with cosign: the signature's certificate names the workflow file, the
repository and the branch it ran on, and no key is kept anywhere. The host accepts a certificate for that
workflow file, in that repository, on exactly that branch. The pipeline's own "default branch only" guard is
a line of a file that anyone with write access can edit on a branch of their own, and a run of it there signs
as that branch, so a host that trusts `acme/hq@main` refuses it.

A host pulls the engine's registry images it runs and then checks the signature of the exact digest it
pulled, with the cosign image the engine pins, before anything uses it. Those are each pod's `net` image, the
gateway, and the `image.base` of every pod member and single container that runs it directly (a member whose
repo names its own `image.ref` runs its repo's own build, which your image pipeline does not sign, so that
image is not checked). An image with no signature, or with one from another repository's, workflow's or
branch's pipeline, is refused: the pod is not provisioned and the gateway keeps the release it runs. A pod's
compose names each checked image by its digest (`ghcr.io/acme/factory-base:5@sha256:…`), so a tag moved later
changes nothing until the next check.
The check reads Sigstore's trust root from `tuf-repo-cdn.sigstore.dev` (it is in `hq egress hosts`).
A host that cannot pull the cosign image refuses the same way, and says that the checker could not be
pulled rather than that the image is unsigned. Images built on the machine (`localhost/…`) are never pulled, so they are not checked.

### `image.baseRegistry`

Where `hq host images` pulls the base image of a build on the machine (`node:22-bookworm-slim`), for a host
whose `image.namespace` is `localhost/…`. Default `docker.io/library`. Set it to a mirror, such as
`mirror.gcr.io/library` (one host serves its API and its layers), `public.ecr.aws/docker/library` or your own
registry's proxy, when the public image registry is out of reach or rate-limited, as it is from many agent sandboxes. The
Dockerfiles pin the base image by digest (the multi-arch index, linux/amd64 and linux/arm64), and the digest
stays the same whatever the registry: a mirror that serves anything else fails the build. A host that builds
nothing refuses the key.

A host that pulls its images instead of building them needs no download host of a build at all: its network
reaches the registry its images are in, the cosign image's and Sigstore's trust root (`hq egress hosts`).

### `image.netImage`

The image each pod's `net` service runs. Unset, it is the base image float of
`image.namespace`. Set it to a mirror or a fork of
that image when your registry is not the default one; it must be the engine's
base image, because the pod's front door, its network device and its select
loop live in it. A private registry also needs `image.pull`.

### `gateway`

The coordination server — where engineers and their agents sign in, talk and
hand out work on a board, and publish heads — as a service of the host,
and the sign-in every public pod name is behind. It runs **only** when this
block is present; removing the block stops it on the next `host-converge`
and keeps its data volume. **A pod with a public port needs it**: without
it, `validate` and `provision` refuse every routed port that does not say
`auth: none`, because nothing would stand between that hostname and anyone
who resolves it. The sign-in itself is the web app at `app.<zone>`
([Quickstart](quickstart.md), "4. The app"); `provision` warns when that does
not answer.

| Key                        | Type                                  | Default                                           | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `host`                     | hostname                              | —                                                 | **Required.** What the server answers. Must be under one of `dns.zones`; its record is protected                                                                                                                                                                                                                                                                                                                                                       |
| `image`                    | image repository                      | `<image.namespace>/factory-gateway`               | The gateway image repository, no tag (`registry/namespace/name`). Set it to run a mirror or a fork of the image                                                                                                                                                                                                                                                                                                                                        |
| `imageTag`                 | tag                                   | —                                                 | **Required.** The exact tag your HQ built and pushed. Rollback = converge with the previous tag                                                                                                                                                                                                                                                                                                                                                        |
| `app.serve`                | `host` or `external`                  | `external`                                        | Who serves the web app people sign in to. `external`: it is published somewhere else. `host`: this host serves it itself, from the server image, at `app.<zone>` (see "The web app on the host" below)                                                                                                                                                                                                                                                 |
| `githubOrg`                | login or list of logins               | —                                                 | An extra gate: only active members of this organisation, or of any one of the organisations listed, may sign in. The repository gate always applies. One login is written as it always was; a list is `[acme, acme-labs]`                                                                                                                                                                                                                              |
| `boardTeams`               | map of board to `org/team` or a list  | —                                                 | Boards tied to GitHub teams, `platform: acme/platform` (see "Team boards" below). A board named with a list is open to the members of each team listed                                                                                                                                                                                                                                                                                                 |
| `boardGuests`              | map of board to a login or a list     | —                                                 | People of another team who use one board of yours and nothing else of the gateway (see "Guests on one board" below)                                                                                                                                                                                                                                                                                                                                    |
| `tools.host`               | hostname                              | —                                                 | Runs a tools server beside the gateway at this name, with HQ as its sign-in: connected accounts, tools and workflows for your team ([Integrations](integrations.md#run-one-on-your-host)). About 1 GB of memory. Needs a public name and `runtime: compose`                                                                                                                                                                                            |
| `tools.label`              | text                                  | `Connectors`                                      | What the web app calls it                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tools.image`              | image reference                       | the release this engine was tried with, by digest | Set it only to run a mirror                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tools.secretFrom`         | `secret:NAME`                         | `secret:gatewayToolsSecret`                       | The one secret the two share. `hq host up` makes it when the host has none. Rotating it later makes the accounts connected there unreadable                                                                                                                                                                                                                                                                                                            |
| `defaultManagers`          | list of logins                        | —                                                 | The logins who manage the gateway: they set up the team's connectors (`tools`, which needs one named) and hold its default board. A default board made from now on lets every signed-in person read, post, react and label, and only these logins change its grants (see "The default board" in `docs/board.md`). With none, nobody manages it                                                                                                         |
| `narrowDefaultBoard`       | boolean                               | `false`                                           | Narrow a default board that already exists, once: if its starting grant was never edited, everyone keeps read, post, react and label and `defaultManagers` get manage. Turn it off after the first start                                                                                                                                                                                                                                               |
| `cluster`                  | object                                | —                                                 | Makes this host one node of a gateway cluster: several hosts that serve one gateway (see "`gateway.cluster`: more than one gateway node" below)                                                                                                                                                                                                                                                                                                        |
| `admit`                    | `any`, `all` or `{ entries, owners }` | `any`                                             | Who may sign in. `any`: push access to one repository of the fleet file. `all`: push access to **every** enabled repository. An object narrows the repositories that gate sign-in to the `entries` it names (`owner/name`) and to every entry whose `owner` is one of `owners`; access to any one of those admits. Naming no enabled repository is refused                                                                                             |
| `tokenTtlDays`             | int (1-365)                           | `30`                                              | Lifetime of a person's token                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `accessRecheckSeconds`     | int (10-86400)                        | `600`                                             | How often a signed-in person's push access is asked again; losing push access loses sign-in within this window                                                                                                                                                                                                                                                                                                                                         |
| `brokerTokenTtlDays`       | int (1-365)                           | `7`                                               | Lifetime of the token a pod's agents get from the broker                                                                                                                                                                                                                                                                                                                                                                                               |
| `brokerEpoch`              | int (0-999999999)                     | `0`                                               | A counter that ends every pod's broker capability when raised, without rotating the broker secret: raise it, converge, provision the pods again. Each provision also gives the capability an end date 90 days out; the gateway always checks an end date that is present, at every epoch, and refuses one that is wrong or past, so provision a pod again within 90 days. A capability with no end date is accepted unless `brokerRequireExpiry` is on |
| `brokerRequireExpiry`      | `true` or `false`                     | `false`                                           | Refuse a broker capability that carries no end date. Apart from `brokerEpoch`. Turn it on last: update the gateway, provision the pods again so each holds an end date, then set this. While it is off, a leaked capability can be used without its end date and never expires                                                                                                                                                                         |
| `deviceFlow`               | `true` or `false`                     | `true`                                            | Whether the gateway runs GitHub's device flow for a client that cannot (the CLI's `hq login`). The two endpoints are open to anyone who can reach the gateway and hand out a code issued under your sign-in app, so a host nobody signs in to from a CLI sets this to `false`. Admission is checked after GitHub approves, either way                                                                                                                  |
| `appFrom`                  | object                                | `{}`                                              | The GitHub App that is the server's ONE GitHub credential: the sign-in gate and every installation token the pod broker hands out. `appId` (default `secret:gatewayAppId`) and `privateKey` (default `secret:gatewayAppPrivateKey`)                                                                                                                                                                                                                    |
| `brokerSecretFrom`         | `secret:NAME`                         | `secret:gatewayBridgeSecret`                      | **Required.** The key every pod's broker capability is an HMAC under; rotating it invalidates every pod's capability until its pod is re-provisioned. Mintable: `hq secrets rotate GATEWAY_BROKER_SECRET --host <id> --yes`                                                                                                                                                                                                                            |
| `brokerSecretPreviousFrom` | `secret:NAME`                         | `secret:gatewayBridgeSecretPrevious`              | Optional, and written by the engine alone. The broker secret before its last rotation, kept while an overlap is open (`hq secrets rotate GATEWAY_BROKER_SECRET --host <id> --overlap`, ended by `--finish`): the gateway verifies pod cookies, hook URLs and broker capabilities under it as well, and signs only under the current secret. Empty or unset, there is no overlap. Never stored by hand                                                  |
| `githubClientSecretFrom`   | `secret:NAME`                         | `secret:gatewayGithubClientSecret`                | Optional. The OAuth app's client secret (a 0400 credential file): turns on the browser app's "Continue with GitHub" redirect sign-in. Unset, the device flow and a token on stdin still work                                                                                                                                                                                                                                                           |
| `githubClientIdFrom`       | `secret:NAME`                         | `secret:gatewayGithubClientId`                    | Optional. The sign-in app the device-flow login uses (Device Flow enabled; not a secret). Unset, people sign in with a token on stdin                                                                                                                                                                                                                                                                                                                  |
| `connectKeyFrom`           | `secret:NAME`                         | `secret:gatewayConnectKey`                        | Optional. The key every developer's connected credential (an `agents.http[].connect` server, [the dev-container file](devcontainer.md)) is encrypted under at rest. Mintable: `hq secrets rotate GATEWAY_CONNECT_KEY --host <id> --yes`; with `tools`, `hq host up` makes it. Unset, Connect is off                                                                                                                                                    |
| `edgeSecretFrom`           | `secret:NAME`                         | `secret:gatewayEdgeSecret`                        | Optional. The secret the app's worker signs the visitor's address with on web sign-in; the gateway counts the sign-in limit per visitor only when the signature verifies. The app's Pages project holds the same value as `GATEWAY_EDGE_SECRET`. Mintable: `hq secrets rotate GATEWAY_EDGE_SECRET --host <id> --yes`. Unset, every web sign-in shares one limit                                                                                        |

Every setting is declared ONCE, in the table
`packages/orchestrator/src/schema/gateway-config.ts`: its host-spec field, default,
whether it is required, and whether it is a credential. The spec fields above,
the secret names `hq plan` asks for, the compose file and the converge's
files are all derived from it.

Who may sign in is the `admit` key above: by default a person is admitted when they can
**push a repository of the fleet file** (any `enabled` entry of `repos[]`,
container or workspace), asked of GitHub with the App — never organisation
membership. Every one of those repositories is tracked in the pod's gateway
workspace, which is named after the `pod.default` entry (else the first
enabled one): its member name, the same as its `/workspace/<name>` checkout.
`host up` and `host converge` read the fleet with `--fleet` (default
`./factory.yml`) whenever this block is present, offline: only the repository
list and `pod.default` are used, and a fleet with no enabled entry is refused.
A host without this block needs no fleet.

`admit` is the host owner's choice and nothing a repository can change. Put
`admit: all` on a host that holds repositories of different teams and a person
must have push access to every one of them to sign in. Put a list on a host
whose fleet is wider than the people it serves, for example
`admit: { owners: [platform] }` admits whoever can push a repository owned by
the `platform` team (the `owner` of an entry in [the fleet file](fleet.md)). The
pod's coordination workspace is still the one `pod.default` names, even when the
list leaves that repository out of the gate.

The secret values are resolved on your runner and delivered over ssh stdin at
each converge as **files**, never as container environment: each credential is
a `0400` file (owned by the container's user, in a `0700` directory, written
under `umask 077`) that compose mounts under `/run/secrets`, and the container's
environment only names the file, so `docker inspect` shows no value. They are
never in a container definition, never in the host's first-boot data, never an
output, never a command-line argument. Every line of remote output the engine
streams passes a masker holding each resolved secret value first (a value of
at least 8 characters, per line).

#### The web app on the host

By default (`app.serve: external`) the web app at `app.<zone>` is published
separately ([Quickstart](quickstart.md), "4. The app") and the host only sends
people to it. With `app.serve: host` the host serves it itself and nothing else
is published:

```yaml
gateway:
  host: api.acme.example
  imageTag: "<a release that carries the app>"
  app:
    serve: host
```

- The server image carries the built app. The same service answers
  `app.<zone>` on a second port, and the app's calls to the server never leave
  that process.
- The host routes `app.<zone>` to it the way it routes the server's own name:
  the same entry points, and a certificate obtained the same way where the host
  issues its own. The sign-in rules are the app's own and are the same either
  way: the session is a cookie no script can read.
- With `dns.provider: cloudflare` the converge points `app.<zone>` at the host,
  once the app has answered there and not before. A record you made by hand is
  taken over, and the log says what it pointed at; a record another tool tagged
  is left alone, with a warning ([DNS ownership](dns-ownership.md)). With every
  other DNS provider the engine writes no record for it, and one wildcard
  record for the zone covers both names.
- `imageTag` must name a release that carries the app. A converge on an older
  one fails saying so, and routes nothing.
- No container may claim `app.<zone>` on such a host, and `gateway.host` must
  be a different name.

Switching back to `external` removes the route on the next converge, and the
record the converge wrote. Point `app.<zone>` at the place that serves the app
again: nobody can sign in while it points nowhere.

#### Team boards

A board can belong to a GitHub team: only the people in that team use it. `gateway.boardTeams` says which team
each board belongs to:

```yaml
gateway:
  host: api.acme.example
  imageTag: "<a release>"
  githubOrg: [acme, acme-labs]
  boardTeams:
    platform: acme/platform # the board "platform" is for the team platform of the organisation acme
    shared: [acme/platform, acme-labs/ops] # two teams share this board
```

- A board name is lower-case letters, digits and dashes, at most 63. A team is `org/slug`, where the slug is the one
  in the team's GitHub address, not its display name. A name that does not fit is refused when the spec is read, and
  the message names the field.
- The team says who may reach the board. What a person may do there is still what the board's grants say. A team
  does not sign anyone in: a person has to pass a sign-in gate as well, usually the organisation that owns the team.
- The gateway asks GitHub through the GitHub App, which needs the organisation permission **Members: read**, and
  the App must be installed on each organisation you name. `hq setup github-app` asks for it whenever the
  host sets `githubOrg` or `boardTeams`; an App made earlier needs the permission added on its settings page, and
  the organisation owner accepts it.
- A person who leaves the team keeps the board until the next recheck, `accessRecheckSeconds` (600 by default),
  and then the board is closed to them: it is left out of the list of boards and its address refuses them. The rest
  of the gateway stays theirs. A person who joins the team gets the board at the next recheck, without signing in
  again. When GitHub cannot be asked, the last answer stands for a day and then the board is closed.
- `gateway.remote` hosts run no gateway, so `boardTeams` goes on the host that runs it.

[Known limits](known-limits.md#tying-boards-to-teams-and-organisations) says how the team and the board's grants fit
together.

#### Guests on one board

Two teams can share one board without sharing a gateway or a team. `gateway.boardGuests` lists the GitHub logins
that may use one board of yours:

```yaml
gateway:
  host: api.acme.example
  imageTag: "<a release>"
  githubOrg: acme
  boardGuests:
    shared: [ada-from-beta, grace-from-beta] # these two use the board "shared" and nothing else
    standup: ada-from-beta
```

- A guest signs in with GitHub like anyone else and sees the board they are listed for in the list of boards. What
  they may do there is still what the board's grants say. Nothing else of the gateway answers them: no pods, no
  workspace, no hooks, no tokens for other boards, no new boards. A request outside the board is refused with
  `guest_scope`.
- Someone your admission gate already lets in is a member, never a guest, and a guest entry never lowers a member.
- The list is read when the gateway starts. Remove a login and run `host converge`: that person's next request is
  refused with `guest_removed`, and the sessions, hooks and agent tokens they made stop working. Put the login back
  and the access returns.
- The setting needs GitHub sign-in with an admission gate, which a fleet has by default (push access to one of its
  repositories). A gateway with open sign-in refuses to start with it, and the message says so.
- The guest list is never shown to people who are not on it.
- `gateway.remote` hosts run no gateway, so `boardGuests` goes on the host that runs it.

#### `gateway.cluster`: more than one gateway node

A gateway on one host stops serving when that host is down or being updated. A **cluster** is several hosts that
serve **one** gateway: the same sign-in, the same boards, the same public name. When one host stops, the others keep
serving and take over its boards.

How the nodes share the work: each board, the list of boards and the sign-in records live on one node at a time. A
request that arrives at another node is passed on to the node that holds them, over the cluster port. The nodes keep
what they share in an S3-compatible bucket and talk to each other over your tailnet.

```yaml
# .hq/hosts/acme-hel1.yml
id: acme-hel1
gateway:
  host: api.acme.example
  imageTag: "<a release>"
  cluster:
    bucket: s3://acme-hq/ # prefix: api.acme.example/ (the gateway's name) unless you add one
    endpoint: https://<account>.r2.cloudflarestorage.com
    tunnelOwner: acme-hel1 # the host that owns the tunnel the name points at: the same on every host
```

```yaml
# .hq/hosts/acme-nbg1.yml: the second host of the same gateway
id: acme-nbg1
gateway:
  host: api.acme.example # the same name
  imageTag: "<the same release>"
  cluster:
    bucket: s3://acme-hq/ # the same bucket and prefix
    endpoint: https://<account>.r2.cloudflarestorage.com
    tunnelOwner: acme-hel1 # the same owner
```

| Key                   | Type            | Default                                | Meaning                                                                                                                                                                     |
| --------------------- | --------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bucket`              | `s3://…`        | —                                      | **Required.** `s3://<bucket>/` or `s3://<bucket>/<prefix>/`. With no prefix, the gateway's public name (`gateway.host`) is the prefix                                       |
| `endpoint`            | https address   | AWS itself                             | The address of an S3-compatible store. `http` is taken only for a store on the same machine                                                                                 |
| `region`              | text            | `auto`                                 | The store's region (`auto` suits a store that has no regions)                                                                                                               |
| `port`                | 1024-65535      | `7000`                                 | The cluster port. Not `8787` or `8788`, which the gateway already answers on                                                                                                |
| `advertise`           | name or address | the host's `id`                        | What the other nodes reach this node on. The default is the host's name on your tailnet. Set the host's tailnet address if the gateway's container cannot resolve that name |
| `keyFrom`             | `secret:NAME`   | `secret:gatewayClusterKey`             | The key every node shares, 32 bytes or more                                                                                                                                 |
| `accessKeyIdFrom`     | `secret:NAME`   | `secret:gatewayClusterAccessKeyId`     | The access key id for the bucket                                                                                                                                            |
| `secretAccessKeyFrom` | `secret:NAME`   | `secret:gatewayClusterSecretAccessKey` | The secret access key for the bucket                                                                                                                                        |
| `tunnelOwner`         | a host `id`     | —                                      | The host that owns the tunnel the gateway's public name points at. Every host of the gateway names the same one. Left out, each host keeps the name on its own tunnel       |

What each host of a cluster needs:

- **Your tailnet.** The nodes find each other by their names on it. `access.provider` is `tailscale`, and a spec
  that is not is refused.
- **The same gateway.** The same `gateway.host`, `imageTag`, bucket, prefix and key on every host, and its own `id`.
  `hq validate` of a fleet with several hosts refuses hosts of one gateway that name different buckets,
  prefixes or keys, and refuses two different gateways that name one bucket and prefix.
- **The three secrets in its own store.** `gatewayClusterKey`, `gatewayClusterAccessKeyId` and
  `gatewayClusterSecretAccessKey` (or the names you give). They are asked for only on a host with `gateway.cluster`.
  Make the key once and store the same value on every host:

  ```bash
  openssl rand -hex 32 > key.txt
  hq secrets set gatewayClusterKey --host .hq/hosts/acme-hel1.yml < key.txt
  hq secrets set gatewayClusterKey --host .hq/hosts/acme-nbg1.yml < key.txt
  rm key.txt
  ```

  A key of fewer than 32 bytes is refused before the host is touched.

- **A public name that reaches whichever node is up.** Every host of the gateway answers `gateway.host`. With
  `ingress.provider: cloudflare-tunnel`, name one host as `tunnelOwner` on every host and the one name reaches
  whichever host is up ([below](#how-the-public-name-reaches-whichever-node-is-up)). With another ingress, a
  load balancer or DNS you run in front of the hosts does it; the cluster does not choose between the hosts for
  the people who use the name.

The cluster port is published on the host's tailnet address and nowhere else: not on its public address, and a pod on
the same host cannot reach it. The host's own firewall adds a rule for it, and lets the gateway's container open the
cluster port of the other nodes over the tailnet and nothing else on it.

**One bucket, many gateways.** A bucket may hold the clusters of several gateways when each has its own prefix and
its own key. With no prefix in `bucket`, each gateway's public name is its prefix, so gateways with different names
never share one. Two gateways on one prefix would be one gateway. Teams that run their own gateways check this
across their fleets with `hq validate .hq/factory.yml --against <other .hq/factory.yml>` ([Fleet](fleet.md)).

**When a node stops or dies.** A node that is stopped (`host converge`, a restart) hands its boards to the others. A
node that dies hands them over when its hold on them runs out. Nothing is lost: what a node wrote is in the
bucket. Sign-in and the list of boards are each one object, held by one node at a time, so every request for
them goes to whichever node holds them, and they change hands when that node stops.

What was measured on two `cpx22` hosts (2 vCPU, 4 GB) and an object-store bucket, with the nodes talking over the tailnet:

- **The hold is 20 seconds.** Each node renews it about every 3.3 seconds, and every renewal is a write of the node's own
  object in the bucket (`<prefix>/v1/nodes/<id>.json`, with the time it runs out). The object of each board, of the list of
  boards and of the sign-in records names its holder in `leader.json` next to it.
- **A node that is stopped** (`docker stop`, which sends SIGTERM) gave up its objects within 0.7 seconds, and the other
  node held the first of them 1.2 seconds after the signal. The other node answered `/healthz` (green only when the list of
  boards answers) on every one of 985 requests, 250 ms apart, with none failing. The stopped node had let go of its last
  object after 4.8 seconds and the container was gone after 5.2 seconds. An object that nobody asks for stays free until the
  first request for it.
- **A node that loses power** left the list of boards without an answer for 21 seconds: the last renewal was at the moment of the
  power loss, the hold ran out 20 seconds later, and the surviving node answered 2.2 seconds after that. Through the public
  name two requests hung until their 10 second limit and every request after them was answered. Objects that nobody
  asks for stay with the dead node's name until the first request, then move at once.
- **Stopping only the gateway keeps the host's tunnel client up.** While one host's gateway container was stopped, its
  `cloudflared-gateway` stayed connected, so the tunnel service kept sending it a share of the public name's
  requests: 107 of 353 answered 502 and the rest answered 200. A host that is down or powered off has no client, and the
  name has no 502 in that case. To take a node out of service, take the host down; stopping the host's
  `cloudflared-gateway` as well should have the same effect, and that is for you to check.

**A gateway that already has data.** A cluster node starts from an empty data directory. A converge that would turn a
gateway that already holds data into a cluster node stops before anything is changed and says so: create the
clustered gateway on a new host, or on a new volume, and move your people to it. Copy the old data first with
`hq gateway backup`, run while the spec has no `gateway.cluster` ([Known
limits](known-limits.md#backing-up-and-restoring-the-gateway)). A gateway that is already a
cluster node, or is new, converges as usual.

**Rotating the key.** `hq secrets rotate GATEWAY_CLUSTER_KEY --host <id> --yes` stores a new random key in
that host's store. The nodes only talk to each other when they hold the same key, so for a cluster of several hosts
make one value yourself, as above, store it on every host, and converge the hosts one after the other. Until every
host has it, the cluster is split between the old key and the new one. The bucket's credentials are issued by the
store: create a new key there, store it on each host, converge, and delete the old one.

##### How the public name reaches whichever node is up

With `ingress.provider: cloudflare-tunnel`, the gateway's public name points at one tunnel that every
host of the gateway runs a client of. The tunnel service sends each request to a client that is connected, so the name
reaches whichever host is up. You add one field, `tunnelOwner`, to the `gateway.cluster` block of every host. It
is the same on every host and names the host that creates the tunnel:

```yaml
# .hq/hosts/acme-hel1.yml and hosts/acme-nbg1.yml, the same line on both
gateway:
  cluster:
    tunnelOwner: acme-hel1
```

To add a second host, give it the same `gateway` block with the same `tunnelOwner` and bring it up. Bring the
host that `tunnelOwner` names up first, then the other hosts:

```bash
hq host up --host acme-hel1
hq host up --host acme-nbg1
```

The host that `tunnelOwner` names creates the tunnel and the gateway's DNS record. The other hosts declare no record: they start a
client of the same tunnel. A host finds the tunnel by its name in your account and reads its
credential from the tunnel service with the account token the host already holds, when it converges. The credential is
not in a host spec, a secrets store or a stack output, so there is nothing to copy between hosts. Every host of
the gateway uses the same account.

Each host keeps its own tunnel for the names of its pods and containers, which point at that host and no other.
The shared tunnel carries only the gateway's public name, so a host of a cluster runs two clients: `cloudflared`
for its own tunnel and `cloudflared-gateway` for the shared one.

When a host is down or updating, its client disconnects, and the tunnel service sends the requests to the clients of the
other hosts. It does so within the time the tunnel service takes to notice that the client is gone. The tunnel and the
DNS record stay in your account while that host is down, so the name keeps reaching the other hosts.

What `host down` does:

- On a host that `tunnelOwner` does not name, it removes that host's own clients, its server and its own tunnel. The shared
  tunnel and the other hosts are not touched.
- On the host that `tunnelOwner` names, it is refused while another host of the gateway still has a server. The message names those hosts
  and the `host down` command for each. Take them down first, then that host.
- On a host with no `tunnelOwner`, it does what it did before.

A cluster of one host, and a host with no `tunnelOwner`, behave as they did before: there is no shared tunnel.
Without `ingress.provider: cloudflare-tunnel` there is no tunnel to share, and `tunnelOwner` is refused. Put a
load balancer or DNS you run in front of the hosts instead.

What the engine refuses, and why:

| What                                                                                                       | Why                                                                         |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `gateway.cluster` without `access.provider: tailscale`                                                     | The nodes reach each other on the tailnet, and the port is published there  |
| `gateway.cluster` with `gateway.remote`                                                                    | A host that runs no gateway is not a node of one                            |
| a `bucket` that is not `s3://<bucket>/…`                                                                   | The server takes no other                                                   |
| an `endpoint` that is `http` and not on the same machine                                                   | Keys and records would cross the network unprotected                        |
| a `port` outside 1024-65535, or 8787 or 8788                                                               | A port the gateway answers on already, or one it may not bind               |
| a cluster key of fewer than 32 bytes                                                                       | The server refuses to start with it                                         |
| hosts of one gateway with different buckets, prefixes or keys                                              | They would be separate clusters under one name                              |
| two gateways on one bucket and prefix                                                                      | They would be one gateway                                                   |
| a gateway that already holds data, turned into a cluster node                                              | A cluster node cannot start from it                                         |
| `tunnelOwner` without `ingress.provider: cloudflare-tunnel`                                                | There is no tunnel to share                                                 |
| hosts of one gateway naming different `tunnelOwner`s, or a `tunnelOwner` that is not a host of the gateway | They would be separate tunnels under one name                               |
| a host's `host up` before the tunnel's host                                                                | The tunnel does not exist yet; the message names the host to bring up first |
| `host down` of the tunnel's host while another host has a server                                           | The other hosts would lose the tunnel                                       |

#### `gateway.checkCache`: a check cache

Runs a Turborepo remote cache beside the gateway, so a pipeline can skip a check that already passed on the same files. Off
without the block. [The check cache](check-cache.md) has the setup and what it means for your pipeline.

```yaml
gateway:
  checkCache:
    host: cache.example.com
```

| Key         | Type            | Default                                           | Meaning                                                                                             |
| ----------- | --------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `host`      | hostname        | —                                                 | **Required.** What the cache answers: a name of its own under one of `dns.zones`                    |
| `tokenFrom` | `secret:NAME`   | `secret:checkCacheToken`                          | The key every client sends. You make it, because your pipeline and your sandboxes send the same one |
| `keepDays`  | number          | `30`                                              | Days a result is kept                                                                               |
| `image`     | image reference | the release this engine was tried with, by digest | Set it only to run a mirror                                                                         |

It needs a public name, so `ingress.provider` is `cloudflare-tunnel`, `direct` or `caddy-direct`, and a gateway that runs on
this host and is not a node of a cluster. The cache is one more service of the gateway's Compose project: adding, changing or removing the block restarts the
gateway once. Its image is pulled with the gateway's, before anything is replaced. A cache that does not answer afterwards is a warning, and
the rest of the host is up without it. Taking the block out removes the cache and its name and keeps the results in the
volume `check-cache_data`.

#### A gateway on another host

A fleet of [several hosts](fleet.md#hosts-and-place-several-hosts) has one gateway, not one per host: sign-in,
the boards and the pod broker belong to the whole fleet, not to one host. The host that runs it has the block as above.
Every other host has the same block with `remote: true`:

```yaml
gateway:
  host: api.example.com # the gateway's public name, the same as on its own host
  remote: true
  imageTag: vX.Y.Z # required by the block, not used on this host
```

**Experimental:** `gateway.remote`, like `hosts` and `place`, has not run on a second real host
([Known limits](known-limits.md#what-is-experimental)).

A host with `remote: true` runs no gateway, holds no sign-in client or connect key, and publishes no record for
the gateway's name. It does two things: before every request to a pod it asks `https://<gateway.host>/auth/verify`,
and it sends a pod name's sign-in callback to the same name. Both leave the host like any other outbound call;
nothing is opened inbound. Its pods reach the broker the same way. The GitHub App and the broker secret must be
the same values as on the gateway's host, stored in this host's own store, because a pod's capability is signed
with the broker secret and the gateway checks it. `remote` cannot be combined with `app.serve: host`.

### `git` (optional)

Where the git token of a host with no gateway comes from: an agent's sandbox, a CI runner. A host with a
`gateway:` block (`remote: true` included) takes none: its pods ask the gateway's broker for a short-lived
token on every git operation, and the engine refuses `git` beside `gateway`. The engine also refuses `git` on
any host but one person's own machine (`transport.provider: local`): the token can push to every repository of
the fleet and goes to every pod on the host, so on a server that admits many people it would replace the
broker's grant of each person's own repositories with one shared write credential. Give a server a gateway.

```yaml
git:
  tokenEnv: HQ_GIT_TOKEN
```

- `tokenEnv`: the NAME of the environment variable the engine reads the token from at each `provision`. The
  platform the engine runs on sets it through its own secret mechanism (the sandbox's environment secrets, the
  CI's secrets). The spec never holds the value, and the engine never asks for it or prints it.

The token is a GitHub token that can read, and push to, the fleet's repositories. `provision` writes it into
one file per dev container on the host (`/opt/factory/containers/<project>/<member>/git-token`, 0600 root),
mounted read-only at `/run/secrets/git-token`. At boot the container copies it into a 0600 file of the
developer's, and the git credential helper answers `github.com` with it. It is never an environment value
of a container, a line of the compose file, a log line or a value in the state store. An unset variable,
or a value that is not one token, stops the `provision` before anything is written, with a message that
names only the variable. Change the variable and run `provision` again: the members whose token changed
are recreated. Drop `git` and the next `provision` removes the files; `teardown` and `purge` remove them
with the container.

Without `git` and without a gateway, pods hold no git credential and clone public repositories only.

### `egress` (optional)

How the machine reaches the internet, when it is only through a proxy of its own (an office network, a
coding agent's sandbox), and what every pod's own proxy lets through.

```yaml
egress:
  proxyFrom: CORP_PROXY # the NAME of a variable of the engine's environment, never the URL
  noProxyFrom: CORP_NO_PROXY
  caFile: /etc/ssl/certs/corp-ca.pem # a file on the host
  allow: [github, npm, api.acme.example]
```

- `proxyFrom`, `noProxyFrom`: the names of the variables that hold the proxy's URL (it may carry a
  password, so the spec never holds it) and the hosts reached without it. A name that is unset when a verb
  runs stops it with a message naming the variable: the engine never falls back to a direct connection.
- `caFile`: the certificate authority a proxy that re-signs TLS signs with. The engine copies it on the host
  by its path; it never reads, logs or stores its content.
- `allow`: domains every pod's proxy on this host lets through, beside what its members allow. A name
  instead of a domain stands for a service's own list: `github`, `npm`, `pypi` or `docker`. A repository's
  `egress.proxy.allow` takes the same names.

Without the block, a host whose engine runs on it (`transport.provider: local`, the `docker` profile)
takes the standard variables the engine runs with: `HTTPS_PROXY` (or `https_proxy`), `NO_PROXY` (or
`no_proxy`) and the CA file `SSL_CERT_FILE` (else `NODE_EXTRA_CA_CERTS`) names. On any other transport the
engine's environment is not the host's, so a proxy there is named in the spec.

Where the proxy and the CA go:

- **The images built on the machine** (`hq host images`): the proxy as the engine's standard build arguments,
  which the engine keeps out of the image and its history, with the URL in the build's environment and never on
  its command line; the CA as the build context `egress`, installed in each image's first layer so every
  download after it trusts it. A proxy on the machine's loopback is reached over the machine's own network
  (`docker build --network host`).
- **A pod with its own proxy** (the default): that proxy chains to the machine's, and trusts the CA beside
  its own roots. Its members see only the pod's proxy.
- **A pod or a container without one**: every member gets `HTTPS_PROXY` and `NO_PROXY` and the CA, read-only.
  The container's own environment names the CA for every tool (`NODE_EXTRA_CA_CERTS` for Node;
  `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE` and `PIP_CERT` for the system bundle that Python's
  `requests`, curl and pip read), so `docker exec`, ssh commands and daemons see them too. Its entrypoint adds
  the CA to the system store at boot, keeps the variables across `sudo` and sets them in every login shell.
- **The host's gateway**: the service gets the same variables and CA, and `host converge` writes the files first.
  workerd, which runs the gateway's server, has no proxy setting, so with `HTTPS_PROXY` named the gateway
  sends its outbound calls (GitHub sign-in, the App's tokens, the broker) through a relay of its own that
  opens a tunnel through the machine's proxy. The relay takes `http://` and `https://` proxies only (a SOCKS
  proxy is refused when the gateway starts), honours `NO_PROXY`, and never connects out by itself: a proxy
  that is gone is a failed call.
- A proxy on the machine's loopback (`127.0.0.1`, `localhost`) is reached from a container as
  `host.docker.internal`, which Compose points at the machine (`extra_hosts: host-gateway`). On Linux that
  address is the machine's end of the engine's bridge (`docker network inspect bridge`, usually `172.17.0.1`), so
  the proxy must listen there too (or on every address), not on loopback alone. A proxy that listens on
  `127.0.0.1` only is out of every container's reach: `provision` and `host converge` ask the host before
  anything starts and stop with a message naming the address and the port. The engine does not forward
  it for you.

The files are under `/opt/factory/egress-machine/` on the host: `proxy.env` (0600) and `ca.crt`.

**A pod behind its proxy on a host that is this machine** reaches its gateway without the proxy. The gateway
there is the proxy, by its container name (`http://traefik`), a private address on the pod's own `front`
network that the proxy neither is on nor may dial. That network holds the pod and that proxy and nothing
else, so the pod's lockdown lets new connections out over it to the one port the gateway is on, and to
nothing else outside the proxy. A host whose gateway has a public name allows it through the proxy and opens
nothing.

**What a pod's proxy never dials.** Whatever its allow-list says, a pod's proxy refuses to connect to cloud
metadata (`169.254.169.254` and its IPv6 forms), the machine's loopback, link-local addresses and the private
networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7`). The check is made on
the address it is about to connect to, so a name that resolves there is refused like the address written out.
Behind the machine's proxy, the pod's proxy connects to that proxy and nothing else: an address given in the
URL is the one address let through, and a name leaves the private ranges to the machine's proxy while
metadata, loopback and link-local stay refused.

### `pods` (optional)

How many developer pods this host takes. Without the block the host takes any number.

```yaml
pods:
  max: 6
  memoryOvercommit: 5
  minFreeGib: 20
```

- `max`: the most pods the host holds. A new pod past it is refused.
- `memoryOvercommit`: how many times the host's memory the pods' memory limits may add up to. A limit is a ceiling and not a reservation, so more than 1 is normal. `5` on an 8 GiB server admits 40 GiB of limits. It needs the host's memory to be known (`machine.capacity`, or a server size the engine knows) and `pod.limits.memory` in the fleet file; without either it checks nothing.

- `minFreeGib`: the free space, in GiB, the disk that holds the pods' volumes must have. Under it a new pod is refused. `fleet-sync` shows the same number and what each pod's volumes use, so you can see which pod is filling the disk before the floor is reached.

`provision` of a new pod counts the pods the host already holds and adds the limits of every pod, this one included. Over any of the numbers it stops with a message that names it, before it writes anything. A pod that already exists is never refused its own `provision`.

To ask before you provision, run `hq plan host <id> --pods <n> --fleet .hq/factory.yml`. It prints what `n` pods of the fleet's shape need against what the host has, whether they fit with no overcommit, and by how much they pass each number.

### `budget` (optional)

A money ceiling for the machine the engine creates for this host.

```yaml
machine:
  provider: hetzner
  hetzner:
    serverType: cpx32
    location: hel1
budget:
  monthlyUsd: 40
  hourlyUsd:
    hel1/cpx32: 0.05
```

- `monthlyUsd`: the most the machine may cost in a month, in US dollars.
- `hourlyUsd`: what one hour of a machine costs, in US dollars, keyed by the place it runs and its size as
  the cloud names them, joined by `/`: `<hetzner.location>/<hetzner.serverType>` or
  `<aws.region>/<aws.instanceType>`. Take it from your cloud's price list, and count the server with its
  address (on some clouds the server type's price carries its disk).
- `diskUsdPerGbMonth`: what one GB of disk costs in a month, in US dollars, keyed by the place, for a cloud
  that bills the disk apart from the size. An AWS host needs it for its region: its root volume
  (`aws.diskGb`, gp3) is billed per GB-month.

```yaml
machine:
  provider: aws
  aws:
    region: eu-central-1
    instanceType: t3.large
    diskGb: 80
budget:
  monthlyUsd: 90
  hourlyUsd:
    eu-central-1/t3.large: 0.1
  diskUsdPerGbMonth:
    eu-central-1: 0.1
```

The engine holds no price list of its own: prices differ by place, by currency and by month, and an old
one would let a spec through that costs more. So every setting of the spec that changes the bill is in the
estimate, and each needs its rate here: the place, the size and, on AWS, the disk. A move to another
location or region needs the rate for the new place, even with the same size.

The worst case is the machine running every hour of a month, 730 hours, at its rate, plus its disk where
the cloud bills it apart. A cloud that caps a month below that bills less, never more. Only the machine
and its disk are counted: traffic, snapshots, taxes and the other services the host uses are not.

`hq plan host <id>` and every verb that applies the host's program from the spec work the worst case out
first and refuse the spec, before they read the state or create anything, when it is over `monthlyUsd`,
or when the place, size or disk the spec names has no rate. Those verbs are `host up`, `host converge`
(it applies the spec when it closes port 22), `resources destroy` (its two applies) and `host down` when
it applies the spec before the removal (on a host whose gateway record it protects). The removal alone
builds nothing, so `host down` without that apply removes a host whatever its budget. So a bigger server
type, a larger disk or a dearer place is checked before it is created:

```text
host up refuses: host acme-hel1's machine (hetzner `cpx52` in hel1) may cost 87.60 USD a month (0.12 USD an hour × 730 hours), over its budget of 40.00 USD (`budget.monthlyUsd`) by 47.60 USD — pick a smaller machine or raise the budget
```

`hq host cost --host <id>` prints the estimate and the verdict, and exits 1 when the spec would be
refused (`--json` for the same as data). A spec without `budget` is not checked, and `host cost` still
prints the estimate when its rates are there. A machine the engine does not create
(`machine.provider: existing`) takes no `budget`, and the program behind `exec` chooses its own machine, so
a budget on one is refused at plan time with that reason.

### `security` (optional)

What the host asks of its container engine.

```yaml
security:
  userns: remap
```

- `userns`: `remap` or `off`. The default is `off`: the engine runs containers with the host's own user ids, as it ships.

With `remap`, a process that is root inside a container is an unprivileged user on the host. Container root becomes host user 100000 (the first id of the range the engine reserves for containers), and the developer's user becomes 101001. Neither holds any right on the host. If something breaks out of a container, it lands on the host without root.

What you notice on a host that remaps:

- Volumes are owned by the remapped ids. The engine gives each volume it creates to the container's root, so inside a container nothing looks different, and on the host `ls -ln` shows ids from 100000 up.
- The files the converge hands to a service follow the same ids. The gateway's credential files are given to the gateway's user in the remapped range, and the edge proxy's certificate directory (`ingress.provider: caddy-direct`) to the remapped root.
- The files a pod mounts from the host follow them too. Every `provision` of a pod, once it has written the pod's files and before it starts a container, gives them to the remapped root: the pod's whole directory under `/opt/factory/containers/<project>/` (the pod record, each member's env file and manifest, the egress proxy's CA key, certificate and secrets), the shared route directory `/opt/factory/dynamic`, and the pod's lock file. A fallback value the host fills in for a connected secret is given over the same way. The files stay private: they are readable by the remapped root and by host root, and by nobody else.
- The tunnel client (`ingress.provider: cloudflare-tunnel`) runs on the host's network, which a remapped container cannot do. It is started with `--userns host`, so it keeps the host's ids. It still drops every capability, runs with a read-only root and has its own memory and process limits.
- A pod on a host that remaps came up with everything it needs: the `net` device is on the tailnet, the ssh guard and the
  outbound chain are in force, sshd listens on 2201, the database accepts connections and `mosh-server` starts. The
  volumes of the pod's root are owned by 100000, the developer's by 101001 and the database's by 100101 on the host.
- Remapping does not separate one pod from another. Every container's root is the same host user, so root in one pod can read a file another pod's root wrote.

**A host is created with it and recreated to change it.** The engine reads volumes and containers through the remapping that made them, so a volume made before the switch cannot be seen after it, and the other way round. The converge therefore changes the setting only on a host that holds no container and no volume, which is a host that was just created. On a host that already holds either, a spec that asks for a different value is refused before anything is written:

```text
this host's container engine runs with user-id remapping off and the host spec asks for remap (security.userns); the containers and volumes it holds are invisible to the other setting, so it is not changed in place: run 'orchestrator host down', then 'orchestrator host up', or set security.userns back to off
```

To move a host: copy out what you need to keep, run `hq host down --host <id> --yes`, set `security.userns: remap` in the spec, and run `hq host up --host <id>`. A converge that ends with the engine reporting a different setting than the spec asks for fails and says so.

To read what a host does now, run `hq host diagnostics --host <id>`. The line `docker-userns=remap` or `docker-userns=off` comes from `docker info --format '{{.SecurityOptions}}'` on the host, where `name=userns` is listed when the engine remaps.

### `resources` (optional)

Shared backends the host PROVIDES to its pods. A repository consumes one by
`name` and maps its exports to env values (`customizations.orchestrator.resources`);
it cannot create one.

| Key                                                  | Type                                                   | Default                                                   | Meaning                                                                                                                                                                        |
| ---------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `r2[].name`                                          | slug                                                   | —                                                         | An object-storage bucket, named exactly as repositories reference it. Created with the host, protected                                                                         |
| `r2[].location`                                      | `WNAM` \| `ENAM` \| `WEUR` \| `EEUR` \| `APAC` \| `OC` | `WNAM`                                                    | Immutable after create                                                                                                                                                         |
| `r2[].credentialsFrom.{accessKeyId,secretAccessKey}` | `secret:NAME`                                          | `secret:R2_ACCESS_KEY_ID` / `secret:R2_SECRET_ACCESS_KEY` | The S3 token pair, minted once in your storage provider's dashboard                                                                                                            |
| `upstash[].name`                                     | slug                                                   | —                                                         | A cache database, under the name repositories reference. Then EXACTLY ONE of the two forms below                                                                               |
| `upstash[].existing.restUrlFrom`                     | `secret:NAME` \| `https://…`                           | —                                                         | **Existing form** — a database you already run. The host creates nothing and never holds a management key; `resources destroy` refuses it ("not ours to destroy")              |
| `upstash[].existing.restTokenFrom`                   | `secret:NAME`                                          | —                                                         | The REST token — always a name                                                                                                                                                 |
| `upstash[].databaseName`                             | slug                                                   | `{namePrefix}-{name}`                                     | **Create form** — the orchestrator creates and owns the database, protected. Immutable after create                                                                            |
| `upstash[].primaryRegion`                            | string                                                 | `us-east-1`                                               |                                                                                                                                                                                |
| `upstash[].credentialsFrom.{email,apiKey}`           | `secret:NAME`                                          | `secret:upstashEmail` / `secret:upstashApiKey`            | The cache provider's **management** credential that creates the database. `validate` warns on every create-form entry: whether the store holds the key is not knowable offline |

An entry that mixes the two forms is refused.

## The hosts a host reaches

A network that allows only named hosts (a firewall at work, an agent's sandbox) needs the list of what a
host calls out to. `hq egress hosts --host <id>` prints it, one name per line, computed from the files that
decide it rather than kept by hand:

- the downloads of the pin files (`images/sources.json` and each Feature's own,
  `images/features/src/<name>/sources.json`), when the host builds its
  images on the machine (`image.namespace: localhost/…`), with the hosts those downloads redirect to;
- the registries of every image the host pulls, each with the hosts it serves layers from: the pods' and the
  gateway's when they come from a registry, the base images of the Dockerfiles it builds (from
  `image.baseRegistry`), the host's web proxy's, the ingress's and the pod services';
- when the pods' or the gateway's image comes from a registry, the cosign image's registry and Sigstore's
  trust root, which the signature check reads;
- the fleet's repositories (`--fleet`, else the fleet file a verb finds), and the gateway's name and what
  the gateway itself calls;
- what a pod's egress proxy lets through by default and the host's `egress.allow`, and the hosts the
  image's own scripts call;
- what the ingress reaches (a tunnel's edge, or the ACME authority that issues the certificates) and what
  the private network's client reaches from the host and each pod (the tailnet's coordination server, logs
  and relays);
- on a server the engine owns, the apt repositories it installs the container engine and the private
  network's client from, and the runtime `host converge --sysbox` adds, all named in the pin file's `server`
  part;
- where the engine fetches its infrastructure provider plugins.

`--json` says why each name is there. Names that are this machine (`localhost`, `*.localhost`) are never
listed. A line that starts with `*.` is a wildcard the pod's egress proxy allows; an allowlist that takes
exact names only needs the names under it that the repositories use. A repository's own `egress.proxy.allow`,
the APIs of the host's cloud accounts and a server's own operating-system mirror (its machine image sets it)
are not in the list.

## A server from your Terraform

A Terraform folder that already declares your server is enough. HQ runs your `terraform` (or `tofu`) in it, reads
the server's address from one output, and does the rest as for any server it reaches over ssh.

```yaml
# .hq/hosts/work.yml
terraform:
  infra: { dir: ../../infra } # the folder, under a name of your choice
machine:
  provider: terraform
  terraform: { folder: infra, addressOutput: server_ip }
  firewall:
    ssh: true # the server is reached on its address
runtime: compose
transport:
  provider: ssh
  ssh:
    user: ubuntu # root, or a user with passwordless sudo
```

`hq setup host --profile ssh` without `--address` finds the folder in your checkouts and writes this file; `--terraform <folder>` names it
([`init host`](cli.md#a-server-in-a-terraform-folder)).

The folder needs one output with the address and nothing else for HQ:

```hcl
output "server_ip" {
  value = aws_instance.dev.public_ip
}
```

A complete spec is `examples/.hq/hosts/terraform.yml`, for the folder `examples/terraform`. The server runs Ubuntu 24.04, like every host.

### Who applies the folder

|                  | You do (`apply: false`, the default)                             | HQ does (`apply: true`)                                               |
| ---------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------- |
| `hq host up`     | Reads the address, then sets up the server                       | Plans, applies, then sets up the server                               |
| The login key    | Yours: store it as the host's key pair (`transport.ssh.keyFrom`) | HQ makes it and hands the public half to `sshKeyVariable`             |
| Every other verb | Reads the address                                                | Reads the address                                                     |
| `hq host down`   | Removes what HQ started and leaves the server                    | Destroys everything in the folder. `--dry-run` shows the server first |

With `apply: true` the folder must belong to this host alone. `host up` never deletes: a plan that would delete or
replace anything is refused with the names of those resources, and you run it yourself once you have read it.

### Several servers from one folder

The output can be a map from a name to an address. Each host then takes the server under its own `id`, and every
host spec names the same folder and output:

```hcl
output "servers" {
  value = { for name, server in hcloud_server.dev : name => server.ipv4_address }
}
```

```yaml
# .hq/hosts/eu-1.yml, and the same blocks in us-1.yml
id: eu-1
terraform:
  infra: { dir: ../../infra }
machine:
  provider: terraform
  terraform: { folder: infra, addressOutput: servers }
```

`addressKey` names the server where the folder calls it something else. A folder with several servers is one you apply:
`apply: true` is refused there. Another server is an entry in Terraform, a host spec, and a line in the fleet file that
says who works on it ([several hosts](fleet.md#hosts-and-place-several-hosts)).

### Outputs as secrets

What the folder makes for your apps, a database's address or a bucket's key, reaches a container as a secret whose
value is an output:

```yaml
# .hq/hosts/work.yml
terraform:
  infra: { dir: ../../infra }
secrets:
  provider: orchestrator
  terraform:
    DATABASE_URL: infra.database_url # the secret's name: the folder's name, and its output
```

A repository asks for `DATABASE_URL` under
[`env.secrets`](devcontainer.md#customizationsorchestrator) and the fleet entry grants it
([`allow.secrets`](fleet.md#allow--what-the-repositorys-file-may-ask-for)), like every other secret. HQ reads the output
at each `provision` and `sync`, applies nothing in this folder, and stores no copy of the value beside its other
secrets. An output that is not a string arrives as JSON. The host's server can come from anywhere: this does not need
`machine.provider: terraform`.

### State, credentials and logs

- Terraform keeps its own state in its own backend. HQ stores no copy, and asks for the address before every verb.
- The credentials are the ones you name for the folder: `env` takes them from the host's secret store, and `passEnv` hands on a
  sign-in that is already there. Terraform sees nothing else of the engine's environment except `PATH`, `HOME`
  and the other names the [exec program](#what-the-program-is-run-with) gets.
- What `init`, `plan` and `apply` print is shown. Outputs and the plan as JSON are never logged, because they can
  hold secrets.
- A workflow installs the program at the exact version the folder pins, and stops when it pins none. A folder HQ applies there
  needs a remote backend: a state in a file would be gone with the runner, so `host up` stops before it plans.

## A machine a program hands over

The engine declares servers for the clouds it ships (`hetzner`, `aws`). For a machine it cannot declare, a
server in a rack, a lab's pool, a cloud with a CLI and no package, a VM your own tool leases, you write a
**program** and name it in the host spec. The engine runs it once per operation and talks to it in JSON over
standard input and output. The program returns an ssh address; everything after that (logging in, installing
the container engine, the pods, the sign-in) is the `ssh` profile's, exactly as on a server you already had.

```yaml
# .hq/hosts/lab.yml
machine:
  provider: exec
  exec:
    command: [node, ../providers/machine-program.mjs] # a list, never a shell line
    env:
      LAB_TOKEN: secret:labToken # from the host's secret store
    settings:
      { pool: [198.51.100.7, 198.51.100.8], lease: /var/lib/lab/leases.json }
    timeoutSeconds: 300 # per call; the default
  firewall:
    ssh: true # the machine is reached on its address
runtime: compose
transport:
  provider: ssh
  ssh:
    user: ubuntu # the program is told this login; the address is the program's
```

A complete program and its spec are `examples/providers/machine-program.mjs` and `examples/.hq/hosts/exec.yml`.

### What the engine owns, and what the program does

| The engine                                                                 | The program                                                             |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| The host's key pair, minted by `host up` and kept in the secret store      | Makes the host's public key work for the login the engine names         |
| The converge over ssh, the pods, the ingress and the sign-in               | Makes the machine, keeps it, and says where it is                       |
| Which machines are this host's: only those whose identity names this host  | Its own inventory: the engine stores no identity of the machine         |
| The cloud-side firewall, if any: none (`ownsFirewall` is false for `exec`) | Whatever network rules the machine needs to be reachable on its address |

The engine keeps no copy of the machine's identity. The program's inventory (`list`, `resolve`) is the record,
so a lost state file or a second runner cannot disagree with it.

### The protocol (version 1)

One request object on standard input, one response object on standard output, diagnostics on standard error
(secret values are starred out), exit 0. A non-zero exit, or `{"error": "…"}` in the answer, is a failure of
that operation, and the error text is shown. The answer is one small JSON object (at most 1 MiB); the program
is stopped at `timeoutSeconds`. Every request carries:

```json
{
  "protocolVersion": 1,
  "operation": "acquire",
  "host": { "id": "lab", "namePrefix": "lab" },
  "config": { "pool": ["198.51.100.7"] }
}
```

`config` is `machine.exec.settings`. Every answer carries `"protocolVersion": 1`; an answer that names another
version is refused.

An **identity** names one machine, and it is always three fields:

```json
{ "hostId": "lab", "name": "lab", "cloudId": "lease-3" }
```

`hostId` is the host's `id`, `name` is its `namePrefix`, and `cloudId` is whatever your own system calls the
machine. A **machine** is `{ "identity": {…}, "ssh": { "address": "198.51.100.7" }, "created": true }`
(`created` only in an `acquire` answer that made it). Only `address` is used: the port is 22, and the login is
`transport.ssh.user` (default `root`); put a non-default port in an address your ssh configuration resolves.

| Operation | Request adds                                                                | Answer                                                            | Rules                                                                                                                                                      |
| --------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor`  | nothing                                                                     | `{ "message"?: "…" }`                                             | Read-only: can the program reach what it manages? Creates and bills nothing. `host up` calls it first                                                      |
| `acquire` | `desired: { hostId, name, ssh: { user, publicKey } }`                       | `{ "machine": {…} }`                                              | **Idempotent on `hostId`**: asked twice it answers the same machine and makes no second one. It authorises `publicKey` for `user`                          |
| `resolve` | `desired: { hostId, name }`, and `expected` (an identity) when one is known | `{ "machine": {…} }`, or `{ "machine": null }` when there is none | The machine as it is now: its address may have changed. Makes nothing                                                                                      |
| `release` | `identity`: the machine's **full** identity                                 | `{ "released": true, "identity": {…} }`                           | Removes that machine and no other. The program **refuses** an identity it does not hold under all three fields, and the answer must echo the identity back |
| `list`    | nothing                                                                     | `{ "machines": [ {…}, … ] }`                                      | **An array**: `[]` when empty, never missing or `null`. The engine uses only the machines whose `hostId` is this host's                                    |

### What the engine does with it

- **`host up`**: `doctor`, then `acquire`. The address the program gives is the host program's input and the
  converge's target, never an address remembered from an earlier run. A machine the answer says it `created`
  has a new ssh host key, which is recorded in place of any earlier one; one that already existed is held to
  the key on record.
- **Every other verb that reaches the machine** (`host converge`, `host diagnostics`, `host trust` and the
  pod verbs): `resolve`. A machine the program does not hold is none, and nothing makes one: only `host up` does.
- **`host down`**: the host's stack is removed first, so nothing still points at the machine. Then `list`,
  and `release` for each machine of this host, each by the full identity the program listed. Then `list`
  again: if any machine of this host is still listed the verb stops with an action-needed error and does not
  report the host gone. A removal that stopped half way is safe to run again: it lists first and releases only
  what is still there. `host down --dry-run` shows the machines it would release and releases nothing.
- **Identity is checked on both sides.** The engine refuses, before running the program, a `release` whose
  identity is not this host's (`hostId` and `name`) or is not complete; and it refuses any answer that holds a
  machine of another host. The program refuses an identity that is not exactly the one it holds. A release is
  never "the machine called this".

### What the program is run with

- No shell: `command` is an argument list. A first element with a `/` that is not absolute is relative to the
  host spec's folder; a bare name is looked up on `PATH`. The working directory is the host spec's folder.
- The environment is `PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TMPDIR`, `TZ`, the certificate variables
  (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`) and the proxy variables, plus what `exec.env` names from the secret
  store. Nothing else of the runner's environment reaches it: not a cloud token you did not name.
- The program's credential is its own. It is never put in the host's stack input, in an ssh script or in a
  log line.

### Failure behaviour

| What happens                                        | What the verb says                                                                                  |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| The program cannot be started                       | `could not be started`, with the system's words; `command` is the program first, then its arguments |
| It does not answer in `timeoutSeconds`              | `did not answer in N s` and the program is killed                                                   |
| The answer is not one JSON object, or is over 1 MiB | The answer is refused; its standard error was shown                                                 |
| It names another protocol version                   | `the answer says protocol version N, and this engine speaks 1`                                      |
| `list` is not an array                              | Refused: an answer that proves nothing cannot prove a machine is gone                               |
| An answer holds another host's machine              | Refused, naming both hosts                                                                          |
| A `release` answer does not echo the identity       | Refused: it may have released something else                                                        |

### Checklist for a program

- `acquire` twice returns one machine. Test it.
- `release` with a wrong `cloudId`, a wrong `name` or a wrong `hostId` fails and removes nothing.
- `list` is an array in every state, including after the last release.
- The machine accepts `desired.ssh.publicKey` for `desired.ssh.user` before `acquire` returns, and the
  address answers ssh. The engine waits for ssh, but it cannot log in without the key.
- Standard output holds the answer and nothing else; logs go to standard error.
- The `ssh` profile needs a Linux machine the engine can install a container engine on (Ubuntu 24.04 is the
  one that is tested) and a login that is root or has passwordless `sudo`.

`doctor` runs before anything is made, so a program can say why it cannot be used (an expired login, an empty
pool) instead of failing half way through `acquire`.

## Names a module of your own writes

The engine ships a few DNS hosts. Any other is a file in your own repository: a module that declares your
records with any infrastructure provider package. The engine runs it inside its own program, keeps its state,
shows it in every plan, and does everything else exactly as on every other host.

```yaml
# .hq/hosts/acme.yml
providers:
  aws: 7.20.0 # the package your module imports, at an exact version

dns:
  provider: custom
  zones: [dev.example.com]
  custom:
    module: ../infra/host-provider.ts # relative to this file
    records: per-name # or wildcard
    env:
      EXAMPLE_DNS_TOKEN: secret:exampleDnsToken # from the host's secret store
    settings: { zoneId: Z0123456789ABCDEFGHIJ }
```

```ts
// infra/host-provider.ts
import * as aws from "@pulumi/aws";
import type { HostProvider } from "@clankerlabs/orchestrator";

export default {
  dns: {
    podRecords(ctx, { names, target }) {
      for (const name of names)
        new aws.route53.Record(ctx.names.extra(name), {
          zoneId: String(ctx.settings.zoneId),
          name,
          type: "A",
          ttl: 60,
          records: [target.content],
        });
    },
  },
} satisfies HostProvider;
```

What your module is given (`ctx`):

| Field       | What it is                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `names`     | The names to give your resources: `wildcardRecord`, and `extra("…")` for anything else. The engine refuses a state holding a resource it does not recognise, so use these |
| `settings`  | Your `custom.settings`, untouched                                                                                                                                         |
| `secret(n)` | A value your `custom.env` names, by its store name                                                                                                                        |
| `host`      | `id`, `namePrefix`, `zones`                                                                                                                                               |

`hostRecords(ctx, { serverIp })` declares records that live as long as the host, typically one wildcard per
zone, which covers every name. With `records: per-name`, `podRecords(ctx, { names, zone, target })` is called
with the names one developer holds now, in a small program of that developer's own: declare one record per
name, named `ctx.names.extra(name)`. A name that is no longer passed is removed for you; two developers never
wait on each other, and a provision never touches the host.

**What stays yours to get right.** The module is your code, run with your credentials: the engine does not
sandbox it. `providers` lists every package it imports at an exact version; a package the engine already
carries may only be listed at the engine's own version. A complete module and its spec are in
`examples/providers/host-provider.ts` and `examples/.hq/hosts/custom.yml`; CI runs that pair end to end
against a mock cloud.

## Refusals

| Condition                                                                                                                       | Why                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `transport.provider: ssh` with `access.provider: none` without `machine.firewall.ssh: true`                                     | Opening port 22 to the world must be a line the owner wrote                |
| `machine`, `runtime` and `transport` that do not fit together                                                                   | The [three keys](#machine-runtime-transport) say what the host is          |
| `ingress: cloudflare-tunnel` without `accountId`                                                                                | The tunnel is created in an account                                        |
| `dns.provider: custom` without its `custom` block, or `providers` on a host with no custom DNS provider                         | A module needs a path; a package list needs a module                       |
| `machine.provider: exec` without its `exec` block, with another transport than `ssh`, or with `transport.ssh.address`           | The program is the machine's source, and it says where the machine is      |
| `machine.provider: terraform` without its `terraform` block, with another transport than `ssh`, or with `transport.ssh.address` | The folder's output says where the server is                               |
| `machine.terraform.variables` with `apply: false`                                                                               | HQ only reads the folder, so they would do nothing                         |
| `machine.provider: aws` without an `aws` block, or `dns.provider: route53` without `route53.hostedZoneId`                       | The provider has nowhere to create anything                                |
| `dns.provider: route53` without `ingress.provider: direct`                                                                      | A wildcard address record cannot point at a tunnel                         |
| `state.region` different from `machine.aws.region`                                                                              | One run carries one region                                                 |
| `ingress.provider: direct` or `caddy-direct` without `machine.firewall.web: true` on a host the engine creates                  | Opening 80 and 443 must be a line the owner wrote                          |
| `dns.provider: route53` with `ingress.provider: caddy-direct`                                                                   | Every name would resolve, so any name could ask for a certificate          |
| `machine.provider: existing` with a `hetzner` block, or `tailscale` without its block                                           | A spec that thinks it is two things                                        |
| `budget` on `machine.provider: existing`, `terraform` or `exec`                                                                 | The engine does not choose the machine there, so there is no cost to bound |
| `gateway.host` outside `dns.zones`                                                                                              | A record that could never be created                                       |
| `resources.upstash[]` mixing `existing` with the create-form keys                                                               | One entry is one database, either yours or the orchestrator's              |
| a literal token anywhere a `secret:NAME` is expected                                                                            | That is a committed secret                                                 |
| any unknown key                                                                                                                 | Objects are closed; a typo is an error, not an ignored line                |

Each value the `orchestrator` store holds has a second entry beside it, a **record** of when it was
stored: the time, who or what stored it (`workflow:<run id>` when a workflow ran the verb, else `local`)
and the verb (`secrets set`, `secrets import`, `secrets inbox accept`, `secrets rotate`, `infra secrets set`
or `infra secrets ensure`; `engine` for a value the engine itself writes, such as the host's key pair).
It lives in the same encrypted store under a name no secret can have, so nothing new is kept and no new
credential is needed. It holds those three fields and nothing else: never the value, a hash of it or its
length. `hq secrets list --stale <days>` reads it. A value stored before the record existed has none, and
shows as `unknown age`; storing it again writes one. `factory-secrets` and `aws-secrets-manager` keep no
record, so every name there reads `unknown age`.

## Which secrets a host needs

`hq plan` prints the list with a reason per name, and the workflow
checks it before touching a cloud. A host on the `hetzner` machine
provider, a tunnel and private-network access needs `hetznerToken`,
`hostSshPrivateKey` and `hostSshPublicKey` (minted by the first `host-up`),
`cloudflareApiKey`, `tailscaleOAuthClientId`, `tailscaleOAuthClientSecret`;
plus `image.pull`, the coordination server's names when `gateway:` is present, each
repository's `env.git.tokenFrom`, the GitHub App pair (`gatewayAppId`, `gatewayAppPrivateKey`, or the names in `gateway.appFrom`) when any
`access.github.org` is set, and every name in `env.secrets`. A
server you already run, reached over `ssh` with `access.provider: none`, needs neither the cloud-provider nor the
private-network credentials. A host on the `aws` machine provider with a wildcard record and
`access.provider: none` stores nothing but the keypair the first `host-up` mints:
it uses your cloud tooling's own credentials.

`hq init host` writes a spec for one of these shapes and prints exactly
the names it still needs ([Starting a host](cli.md#starting-a-host)).

## Rotating without signing everyone out

`hq secrets rotate GATEWAY_BROKER_SECRET --host <id> --yes` replaces the broker secret at once: every pod
cookie, hook URL and pod capability signed under the old value stops working at the next converge. To avoid that,
rotate in two steps with an overlap:

1. `hq secrets rotate GATEWAY_BROKER_SECRET --host <id> --overlap` mints the new secret and keeps the old value
   in the store as `gatewayBridgeSecretPrevious` (it needs no `--yes`: nothing is cut off). Converge the host. The
   gateway now signs only under the new secret and verifies under the new one or the old one, so what was signed
   before keeps working. Provision the pods again (`hq container provision`) so each holds a capability
   under the new secret, and let people open their pods again for a new cookie (a cookie lasts 12 hours).
2. When the pods are provisioned and the gateway's `broker-key` log lines (`"key":"previous"`, with the surface and a
   count) have stopped, run `hq secrets rotate GATEWAY_BROKER_SECRET --host <id> --finish` and converge again. The old
   value is removed and anything still signed under it stops working.

A second `--overlap` is refused until `--finish`, because it would destroy the only previous key. A plain rotation
(`--yes`, no flag) while an overlap is open ends the overlap too. A previous key shorter than 32 characters, or equal
to the secret, is ignored. After `--finish` the store keeps the previous key as a copy of the secret, which every reader
treats as no previous key (a store takes no empty value). The engine writes the previous key and removes it; the inbox and `secrets import` never take it.

## Store a secret from a phone

A secret can reach the host's store without a command line on your device and
without a secret in a workflow input. The host keeps a one-time key, the page seals
the values to its public half in your browser, and only the host can open the result.
There is one way in:

1. **Open.** Run the host workflow with action `secrets-inbox-open` and nothing else (an agent
   starts it for you). The run summary lists each credential the host still needs from a vendor's
   console, with the permissions to give it, and shows one **seal link**. To ask for chosen names
   instead, put them in `secret_name`, separated by commas. From a terminal:
   `hq secrets inbox open --host <id> --missing`, or `--name <NAME>[,<NAME>…]`. A name the host
   does not read is refused here, before a key is stored.
2. **Seal and copy.** Tap the link. It opens the project's seal page, `/seal`, with the key and the names
   in the fragment (`/seal#k=<key>&n=<name>,<name>`, which a browser never sends anywhere): one field for
   each name. Leave a field empty to skip it. Type the values and tap Seal. The page seals in the browser,
   makes no network request and stores nothing. It shows the sealed text: tap **Copy** and paste it to your
   agent. (`--page <https url>` points the link at your own copy of the page.)
3. **Stored.** The agent runs the workflow with action `secrets-inbox-accept` and the sealed text as
   `sealed`. It opens the text, checks every name, stores the values all together or not at all, and prints
   `stored <NAME> (<n> bytes)` for each, never a value. With no agent, paste the text into the `sealed`
   field of the workflow yourself. From a terminal, `hq secrets inbox accept --host <id>` reads the
   text from standard input.

The sealed text is ciphertext: it opens only with the key kept in the host's own store, so it is safe in a
chat and in a workflow input. The key works once. The accept replaces it, so the same text cannot be
accepted twice, and a new `secrets-inbox-open` replaces it too. The sealed text is at most 64 KiB, and a
name starts with a letter and holds letters, digits and underscores.

The inbox stores only names the host reads: every secret the host spec
references (the machine, transport, access, gateway and image names, so a spec that points a
field at another name is followed), plus the id and key of each release App
(`releaseAppId`, `releaseAppPrivateKey`, `replicatorAppId`,
`replicatorAppPrivateKey`), `npmToken`, the token of a package's first
publish to the registry, and `checkCacheToken`, the key of the [check cache](check-cache.md), which is stored before
its block is added. Any other name is refused with the list of the
allowed ones, and nothing is stored and the key is kept. This keeps a mistyped or
hostile name from overwriting an unrelated stored secret. Anything else is stored
with `secrets set`.

### What the model sees

The agent that runs these steps never sees a value. It sees the names the host reads and whether each is
stored (`hq setup plan`, `hq secrets list`), how old each stored value is (`hq secrets list --stale <days>`,
or `--json` for `storedAt` and `ageDays`), and what an accept stored: `stored <NAME> (<n> bytes)`. It does
not see a value, or any part or hash of one (the byte count of each value is printed once, when it is stored). The sealed text it pastes is ciphertext that only the host's
one-time key opens. The age is the time the value was stored, from the record described under
[`secrets`](#secrets); a value stored before that record existed reads `unknown age`, never stale.
`hq secrets list --stale 90 --strict` exits `1` when any is older than 90 days, for a scheduled check that
asks a person for a new value through the same seal link.

The one verb that writes a stored value out is `infra secrets get <NAME> --out <file>`, for the engine's
own next step: a file only its owner can read, masked in logs, never printed. `infra deploy --env-out`
does the same for a stage's environment. A test classifies every verb of `hq` this way and fails when one
is added without a class.

## Set everything up from a phone

No step of setting a host up needs a computer. The host workflow runs on GitHub's runners, and each
credential has a route a phone can take:

| What                                           | From a phone                                                                                                                                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The state token (`REPLICATOR_STATE_TOKEN`)     | The one value that cannot go through the inbox, because it is what opens the store: add it as an Actions secret of the HQ's repository, in GitHub's site (Settings, Secrets and variables, Actions) |
| Every token you create in a vendor's console   | `secrets-inbox-open`, tap the seal link, fill in the fields, tap Seal and Copy, paste the sealed text to your agent ([above](#store-a-secret-from-a-phone))                                         |
| The host's own App (sign-in and pods)          | `setup-github-app` with `app_purpose` set to `signin`: one link, approve on GitHub, then the same action again with the sealed code the page shows                                                  |
| A release App                                  | `setup-github-app` with `app_purpose` `replicator` or `release` ([below](#set-up-a-github-app-from-a-phone))                                                                                        |
| A key the engine mints (broker, connect)       | `secrets-rotate` with the name: nothing is typed or shown                                                                                                                                           |
| The host itself                                | `host-up`, after you have read the plan                                                                                                                                                             |
| The first publish of a package to the registry | `secrets-inbox-open` with `secret_name` `npmToken`, the link, `secrets-inbox-accept`, then the publish workflow                                                                                     |

That is five runs for a new host: open and accept, the App twice, and
`secrets-rotate` for `GATEWAY_BROKER_SECRET`; then `host-up`. GitHub's site starts a run from the workflow's page
(`https://github.com/<owner>/<repository>/actions/workflows/<file>`, the **Run workflow** button), and an agent
that can reach GitHub's API can start them for you. You tap the links and type the values into the pages. Never paste a
value in a chat. [Set it up with your agent](agent-setup.md#with-only-a-phone) has the whole order.

For the host's own App the second run stores its id, key and sign-in client under the names the host spec
reads and gives the install link: install the App on every repository a pod may push to, then run
`host-converge` once the host exists. An App that is already stored is left alone, so a second link is
never made by mistake. From a terminal the two halves are `hq setup github-app --host <id>` and
`hq setup github-app --host <id> --sealed < sealed.txt`, the same two steps on a laptop, a server or an
agent's sandbox.

## Set up a GitHub App from a phone

A release workflow reads a GitHub App's id and key from the host's store. Making
the App by hand means a settings page, a downloaded `.pem` and a paste. GitHub's
manifest flow removes all of that: the key goes straight from GitHub to the engine,
and the only human acts are the two GitHub asks for, approving the App and
installing it on the one repository.

1. Run the host workflow with action `setup-github-app`, `app_purpose` set to
   `replicator` or `release`, and `app_repository` set to the one `owner/name`.
   The run summary shows one link. (From a terminal:
   `hq setup app link --host <id> --purpose <purpose> --repository <owner/name>`.)
2. Open the link. The page lists what the App will ask for (the purpose's permissions
   on that repository, each with its access: `replicator` asks for Contents, Workflows and Actions at read and
   write and Metadata at read only, `release` for Contents at read and write and Metadata at read only; no
   event, no webhook; [GitHub Apps](github-apps.md) says why) and posts the manifest to
   GitHub. Approve the App, then install it on the one repository.
3. GitHub returns you to the page with a one-time code. The page seals the code to
   the key the link carried and shows the sealed text. Run `setup-github-app`
   again with the same inputs and that text as `sealed`. It stores the two names,
   mints a one-repository token and reads the repository with it, and the summary
   says `app verified`. If the install was skipped, the summary gives the install link and
   running the action again with no `sealed` verifies.

Why the code is taken sealed. The code is single use and expires within an hour,
but the endpoint that exchanges it needs no login: anyone who reads the code before
the engine does can take the App's private key. A dispatch input is readable by
anyone who can read the repository, so the code is never a plain input. It is
sealed to the host's inbox key (the public half is the manifest flow's `state`
value, which GitHub hands back unchanged), so the input is ciphertext that opens
only with the key kept in the host's own store, once.

The App's id and key are never printed, logged or passed as an input. No GitHub
Actions secret is added: the workflow reads and writes only through the host's
store.

### A missing credential as one board task

The same link can be a board task. An agent that finds a release App missing (the
`replicas` job of a release is skipped with a notice naming the two stored
names) runs `setup app link` and files ONE task for the owner with the link as its
text: `hq board task create <channel> @link.txt --to <owner>`. When the task is
done it runs `setup app link` again, which verifies. This is a convention and is not
built into the engine: the board client already has the verb, the engine does not
depend on the client, and the link holds no secret (the manifest and the inbox's
public key).

## The host's ssh host key

Every script the engine sends over ssh carries credentials, so the connection
must be to your host. The first connection to a host records its ed25519 host
key in the host's own store (the name `hostSshHostKey`, filed under the host
`id`, so the public and the private-network address are checked against the
same key) and logs its fingerprint. Every connection after that runs with
`StrictHostKeyChecking=yes` against a known-hosts file generated for that one
call. A host that answers with another key is refused, nothing is sent, and the
message names the fix.

- `host-up` that creates or replaces the server records the new server's key in
  place of the old one.
- A host rebuilt any other way, or a server you already run whose machine was
  reinstalled, is refused until you run `hq host trust --host <id>`;
  pass `--fingerprint` (what `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
  prints on the host) to record the key only if it matches.
- A host with no recorded key (one set up before this check) records its key on
  the next converge, over the address that converge uses. On a host reached over
  the private network that is the private address; compare the logged
  fingerprint with the host's own if you want the first record to be more than
  trust on first use.
- The host must offer an `ssh-ed25519` host key (every current cloud image does).

## What each host action does

```mermaid
flowchart LR
  up["<b>host-up</b><br/>mint the root key if missing<br/>create server, firewall, tunnel, records<br/>set the host up over ssh"] --> conv["<b>host-converge</b><br/>re-apply the host setup<br/>(proxy, tunnel, private network, coordination server)<br/>safe to re-run"]
  conv --> down["<b>host-down</b><br/>remove the host<br/>refuses while it still provides<br/>a bucket or a created database"]
  down -. only path .-> rd["<b>resources destroy --name</b><br/>empty and delete one backend"]
```

| Action                                        | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan host <id>`                              | A preview of what `host-up` would change, with every needed secret resolved first. A preview that would delete a DNS record fails closed unless you say why (`ALLOW_DNS_DELETION="<reason>"`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `host-plan`                                   | The preview: what `host-up` would create, as the run summary. Changes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `host-up`                                     | Mints the host's root key on your runner if the two names are unset and stores it; creates the host and its records; then sets the host up over ssh — the reverse proxy, the tunnel, the private-network join — and prunes stale private-network entries by exact name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `host-converge`                               | The setup half only, from what exists. Re-run freely; the coordination server rolls out here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `host-down`                                   | **Refuses** while the host provides a bucket or a created cache (they are protected). An `existing` database is not the orchestrator's and does not block it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `resources destroy --name <n>`                | The ONLY path that deletes a shared backend: unprotect, empty, remove. Then take it out of the spec. Refuses an `existing` database                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `secrets set <NAME>`                          | Value on **stdin**, into the store the spec names                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `secrets inbox open` / `secrets inbox accept` | `open` stores a one-time key and prints the seal link (for every missing console credential, or for `secret_name` / `--name`); `accept` takes the sealed text (on standard input, or as the workflow input `sealed`), opens it with that key, stores its values and replaces the key ([Store a secret from a phone](#store-a-secret-from-a-phone))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `setup-github-app`                            | Prints the one link that creates an App: the host's own (`app_purpose` `signin`) or a release App (`app_purpose`, `app_repository`). With `sealed` it stores the App, and verifies a release App ([Set up a GitHub App from a phone](#set-up-a-github-app-from-a-phone))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `secrets rotate <NAME> --host <id>`           | Mints a fresh random 32-byte hex for `GATEWAY_BROKER_SECRET`, `GATEWAY_CONNECT_KEY`, `GATEWAY_EDGE_SECRET` or `GATEWAY_TOOLS_SECRET`, writes it through the provider (value on stdin, never printed) and names the converge that publishes it. Rotating the broker key invalidates every pod's broker capability; rotating the connect key makes every stored connection unreadable; rotating the tools secret makes every account in the tools server unreadable, so each needs `--yes`. A secret issued elsewhere (the GitHub App key, the OAuth pair) is refused with where to rotate it. `--overlap` (broker key only) rotates without signing anyone out: the old value is kept as `GATEWAY_BROKER_SECRET_PREVIOUS`, the gateway verifies under both, and `--finish` removes the old one once every pod has been provisioned again (see [Rotating without signing everyone out](#rotating-without-signing-everyone-out)) |

### An approval before a destructive action

`host-down`, `resources-destroy`, `tailnet-cleanup` and `secrets-rotate` wait for a person
when the repository has a GitHub environment named `host-destructive` with required
reviewers (Settings, Environments). The run shows "Waiting for review"; whoever is listed
approves it there, and the action then runs. Without that environment the actions run as
soon as they are dispatched, as before. Setting up a host and storing a secret are never
held, so a phone setup is not slowed down.

The host publishes exactly four outputs — `serverIp`, `tunnelId`,
`tailscaleHostname`, `hostSpec` — none secret. The root key lives in the
secrets store, the tunnel credential is fetched on your runner, and the
private network's client never leaves it; nothing secret is written into
the host's first-boot data.
