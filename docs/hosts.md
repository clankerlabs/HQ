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
  spec --> compute["<b>compute</b><br/>a server the orchestrator creates,<br/>or a VM you already run"]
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

### `compute`

| Key                     | Type                                              | Default                       | Meaning                                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`              | `hetzner` \| `aws` \| `existing-host` \| `custom` | —                             | Create the server in your cloud provider's project or account, converge a VM you already run (any cloud), or run [a provider of your own](#a-provider-of-your-own)                                                                                                              |
| `custom.module`         | path                                              | —                             | Required for `custom`: your provider module, relative to the host spec's folder                                                                                                                                                                                                 |
| `custom.sshUser`        | string                                            | `root`                        | The login your image gives: root, or a user with passwordless `sudo`                                                                                                                                                                                                            |
| `custom.env`            | `NAME: secret:NAME` map                           | `{}`                          | Environment variables your provider package reads its credential from, each from the host's secret store                                                                                                                                                                        |
| `custom.settings`       | map                                               | `{}`                          | Anything your module needs (a size, a region). Handed to it untouched; never a secret                                                                                                                                                                                           |
| `aws.region`            | region name                                       | —                             | Required for `aws`: where the instance runs                                                                                                                                                                                                                                     |
| `aws.instanceType`      | type name                                         | `t3.large`                    |                                                                                                                                                                                                                                                                                 |
| `aws.architecture`      | `amd64` \| `arm64`                                | `amd64`                       | The instance type's processor architecture; it picks the default image                                                                                                                                                                                                          |
| `aws.diskGb`            | 20–2000                                           | `80`                          | The root volume (encrypted). Pod volumes live on it                                                                                                                                                                                                                             |
| `aws.ami`               | `ami-…` \| `ssm:/path`                            | Ubuntu 24.04, looked up       | An image id, or a parameter that holds one. A running host is never replaced for a newer image                                                                                                                                                                                  |
| `aws.credentialsFrom`   | two `secret:NAME`                                 | — (the environment's own)     | `accessKeyId` and `secretAccessKey`, when the runner has no role or profile to use                                                                                                                                                                                              |
| `hetzner.serverType`    | slug                                              | `cpx32`                       |                                                                                                                                                                                                                                                                                 |
| `hetzner.location`      | slug                                              | `hel1`                        | A location slug of the compute provider, such as `nbg1` or `ash`; the ones your account may use are the provider's to say                                                                                                                                                       |
| `hetzner.image`         | string                                            | `ubuntu-24.04`                | The host setup targets Ubuntu 24.04                                                                                                                                                                                                                                             |
| `hetzner.tokenFrom`     | `secret:NAME`                                     | `secret:hetznerToken`         |                                                                                                                                                                                                                                                                                 |
| `existingHost.address`  | string                                            | —                             | Required for `existing-host`                                                                                                                                                                                                                                                    |
| `existingHost.sshUser`  | string                                            | `root`                        |                                                                                                                                                                                                                                                                                 |
| `sshKeyFrom.privateKey` | `secret:NAME`                                     | `secret:hostSshPrivateKey`    | The host's root key, in the secrets store. **Minted by the first `host-up`** when both names are unset; half a pair is refused                                                                                                                                                  |
| `sshKeyFrom.publicKey`  | `secret:NAME`                                     | `secret:hostSshPublicKey`     | For `existing-host` the pair is yours to set (the orchestrator mints only for hosts it creates)                                                                                                                                                                                 |
| `firewall.sshFrom`      | list of CIDR ranges                               | anyone                        | Who may open port 22 when it is open: these ranges only, in the cloud's firewall and in the host's own table. Name the range your converge runs from                                                                                                                            |
| `firewall.ssh`          | boolean                                           | — (closed)                    | Open port 22 publicly. Closed by default: the converge reaches the host over the tailnet. **Must be explicitly `true`** for `access.provider: ssh-direct`                                                                                                                       |
| `firewall.mosh`         | boolean                                           | `false`                       | Open the mosh port range on the public address. Mosh over the tailnet needs no rule                                                                                                                                                                                             |
| `firewall.web`          | boolean                                           | — (closed)                    | Open ports 80 and 443 publicly. **Must be explicitly `true`** for `ingress.provider: direct` on a host whose firewall the engine owns                                                                                                                                           |
| `firewall.host`         | boolean                                           | on over the tailnet, else off | Harden the host itself, behind the cloud firewall: a table of its own that drops everything inbound but the tailnet's ssh and the lines above, keeps containers from the host's ssh and from its own tailnet identity, and an ssh drop-in (keys only, no forwarding). See below |
| `capacity`              | `{ cpus, memoryGb, diskGb }`                      | —                             | What this host can hold, stated by you, for any provider. A repository's `hostRequirements` are checked against it; without it the engine uses what it knows about the size the spec names, and says so when it knows nothing                                                   |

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

With `provider: aws` the engine creates a key pair, a firewall group built from
the same `firewall` lines, one instance and a static address (so the address
survives a stop and start), in the account's default network. It logs in as the
image's own user and becomes root with `sudo`; the instance's metadata service
answers session tokens only. It uses the credentials your cloud tooling already
finds (a role, a profile, the environment), and stores none unless you name
them with `credentialsFrom`. The state bucket, when it is in the same cloud
account, must be in the same region.

An `existing-host` may log in as root or as any user with passwordless `sudo`. **Experimental:** `existing-host`
has no end-to-end test against a VM of your own, so try `host-up` on a throwaway VM first
([Known limits](known-limits.md#what-is-experimental)).

### `ingress`

| Key            | Type                                                        | Default                              | Meaning                                                                                                                                              |
| -------------- | ----------------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`     | `cloudflare-tunnel` \| `direct` \| `caddy-direct` \| `none` | —                                    | A private tunnel from your edge to the host's reverse proxy, with TLS at your edge; the host serving the web itself (`direct`); or no public ingress |
| `accountId`    | string                                                      | —                                    | Your DNS and edge provider's account id (non-secret). Required for the tunnel                                                                        |
| `tokenFrom`    | `secret:NAME`                                               | `secret:cloudflareApiKey`            | Tunnel permissions                                                                                                                                   |
| `tls.email`    | email                                                       | —                                    | `direct` and `caddy-direct`, required: the contact for the certificate authority's account                                                           |
| `tls.caServer` | URL                                                         | the authority's production directory | `direct` and `caddy-direct`: another authority's directory, a staging or test one to try the setup                                                   |

`ingress: none` is legal (a host reachable over your private network only);
a repository with `public:` ports on it validates with a **warning**.

`ingress: direct` has the host terminate TLS itself: the proxy listens on 80 and
443, obtains one certificate per hostname from the authority over the HTTP
challenge on first use, keeps them in a host directory (so a restart or a
recreate keeps them) and redirects 80 to 443. It needs no cloud account and no
tunnel. Because the ports are public, you open them with an explicit line
(`compute.firewall.web: true` on a host whose firewall the engine owns; your own
firewall on an existing VM), the gateway's sign-in check does **not** trust
forwarded headers, and the host's names are plain address records at the
host's own address (written by the DNS provider, or by you under
`dns.provider: manual`: one wildcard record covers them). Certificates are issued
per name, so an authority's rate limits bound how many names one domain can
add in a week; point `tls.caServer` at a staging directory to rehearse.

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
made has been checked against the generated files only, not against a live
authority. `examples/.hq/hosts/caddy-direct.yml` is a complete host that uses it. **Experimental:** `caddy-direct` has
not run against a live authority ([Known limits](known-limits.md#what-is-experimental)).

### `dns`

| Key                                              | Type                                        | Default                   | Meaning                                                                                                                                                                                    |
| ------------------------------------------------ | ------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `provider`                                       | `cloudflare`, `route53`, `manual`, `custom` | `cloudflare`              | Where names are written: through an API per name, as one wildcard record the host keeps (`route53`), by you (`manual`), or by [a provider of your own](#a-provider-of-your-own) (`custom`) |
| `route53.hostedZoneId`                           | zone id                                     | —                         | Required for `route53`: the hosted zone the wildcard record is written in                                                                                                                  |
| `custom.module`, `custom.env`, `custom.settings` | as under `compute`                          | —                         | `provider: custom`: your module writes the records                                                                                                                                         |
| `custom.records`                                 | `wildcard` \| `per-name`                    | `wildcard`                | Whether your module covers every name with a wildcard record, or declares one record per developer name                                                                                    |
| `zones`                                          | zone[] (≥1)                                 | —                         | Zones the orchestrator may write into. `hostnames.zone` must be one of them; the first is the default                                                                                      |
| `tokenFrom`                                      | `secret:NAME`                               | `secret:cloudflareApiKey` | DNS edit on the listed zones. Ignored by `manual`                                                                                                                                          |
| `records`                                        | `api` \| `program`                          | `api`                     | `cloudflare` only: how each developer's names are written. `api`: tagged writes from the runner. `program`: resources of that developer's own small program, applied like the host's       |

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
| `provider`                         | `tailscale` \| `ssh-direct`          | —                                   | How engineers reach their pods: over your private network, or ssh on the host's public address                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tailscale.tag`                    | `tag:…`                              | —                                   | The access tag every pod joins with; required for `tailscale`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `tailscale.podTag`                 | `tag:…`                              | the host's `tag`                    | The tag pods join with, when it should differ from the host's. Then your tailnet policy can say people reach pods and nothing starts from the host or a pod; `hq setup tailnet-policy` prints and checks it ([The tailnet policy](#the-tailnet-policy)). A device keeps its tag until it joins again                                                                                                                                                                                                                |
| `tailscale.group`                  | `group:…`                            | every tailnet member                | The policy group that holds this team's people, when several teams share one tailnet. The policy lets that group reach this team's pods and no one else's ([Several teams on one tailnet](#several-teams-on-one-tailnet))                                                                                                                                                                                                                                                                                           |
| `tailscale.oauthFrom.clientId`     | `secret:NAME`                        | `secret:tailscaleOAuthClientId`     | Join keys are minted **on your runner** from this, one per pod, and never stored on the host                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tailscale.oauthFrom.clientSecret` | `secret:NAME`                        | `secret:tailscaleOAuthClientSecret` |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tailscale.registration`           | `{ attempts, delayMs, maxDelayMs? }` | `{ 8, 5000 }`                       | How many times `provision` checks that a pod's device registered under its exact name (1–12 checks), and how long it waits between them: `delayMs` after the first check that finds nothing, doubling after each one up to `maxDelayMs` (default 30 000, or `delayMs` when that is longer; set it equal to `delayMs` for a fixed wait). Each is at most 60 000 ms, and all the waits together at most 5 minutes. The default waits 5, 10, 20, then 30 seconds between the eight checks, 155 seconds before it fails |

**The host itself is reached the same way.** Under `tailscale`, every host
action (`host-up`, `host-converge`, `host-diagnostics`, `fleet-sync`, and the
container verbs) ssh-es to the host's **tailnet address**, never its public
one, so the cloud firewall carries no TCP/22 (`compute.firewall.ssh` is unset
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
run (`existing-host`) is updated by the bootstrap the same way.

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

### `secrets`

| Key                          | Type                                                         | Meaning                                                                           |
| ---------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `provider`                   | `orchestrator` \| `factory-secrets` \| `aws-secrets-manager` | Where every `secret:NAME` resolves                                                |
| `awsSecretsManager.region`   | region name                                                  | `aws-secrets-manager` only, required: the region the secrets are kept in          |
| `awsSecretsManager.prefix`   | path                                                         | Each name is the secret `<prefix>/<NAME>`. Default `orchestrator/<host id>`       |
| `awsSecretsManager.kmsKeyId` | key id, ARN or alias                                         | The key a secret created by `hq secrets set` is encrypted with (default: service) |

- `orchestrator` — **the store**: the host's own encrypted store, kept beside its
  state in a bucket in your own cloud account, with nothing committed to any
  repository. Needs `state.provider: orchestrator`. Seed with
  `hq secrets set` (one name per call, the value on stdin).
- `factory-secrets` — a JSON `name → value` map handed to the workflow as ONE
  secret (`FACTORY_SECRETS`), for callers that cannot pass many names.
- `aws-secrets-manager` — one secret per name in your own cloud account's secrets
  service, `<prefix>/<NAME>`, holding the value as it is (a multi-line key needs no
  wrapping). The engine reads them with the credentials the runner holds: the
  standard `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`
  variables, which `state.orchestrator.oidc` fills with a role's session, so one role
  opens the state and the secrets and no key is held anywhere. Scope the role to
  the prefix: `secretsmanager:GetSecretValue` on `<prefix>/*` to run a host,
  and `CreateSecret`, `PutSecretValue` and `ListSecrets` for `secrets set` and
  `secrets list` (`kms:Decrypt`, and `kms:GenerateDataKey` for a key of your own,
  as well). `secrets list` shows names only; `secrets set` creates the secret, or
  puts a new version on one that exists. The requests are signed by the engine
  itself (no SDK); `examples/.hq/hosts/aws-oidc.yml` is a host that uses it. **Experimental:** it is tested against
  faked endpoints only ([Known limits](known-limits.md#what-is-experimental)).

### `state`

| Key                      | Type                         | Default             | Meaning                                                                                                                                        |
| ------------------------ | ---------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`               | `orchestrator`               | —                   | The orchestrator's own state, in a bucket in your account                                                                                      |
| `orchestrator.accountId` | 32 hex digits                | —                   | The account that holds the state bucket (an identifier, not a credential). Required for `cloudflare`, refused for `local`                      |
| `orchestrator.app`       | lowercase, digits, `-`       | `orchestrator-host` | The name the state is kept under (`<app>/<host id>`). Never change it after the first run: the secrets stored beside the state are keyed by it |
| `orchestrator.backend`   | `cloudflare`, `aws`, `local` | `cloudflare`        | Where the state lives: a bucket in your edge account, a bucket in your cloud account, or this machine's config folder (no account, no token)   |
| `orchestrator.region`    | region name                  | —                   | `backend: aws` only, required: the region of the state bucket                                                                                  |
| `orchestrator.oidc`      | block                        | —                   | `backend: aws` only: open the state with a role the runner assumes through its identity token, so no key is held anywhere (below)              |

The one credential a runner needs is `REPLICATOR_STATE_TOKEN`: a token scoped to
the account that holds the bucket. Pass it as a secret of that name in your
repository's workflow settings.

`backend: aws` keeps them in a bucket in your cloud account, opened with the credentials
your cloud tooling already finds (environment, profile or role); the engine reads and stores
none, and no edge account is involved. Scope that role to the state bucket.

**Experimental:** `backend: aws` and `orchestrator.oidc` are tested against faked endpoints only; neither has
run against a real account ([Known limits](known-limits.md#what-is-experimental)).

`orchestrator.oidc` is how a CI runner holds no key at all. The runner proves who it is with
the identity token its CI mints (a job with `permissions: id-token: write`;
on any other runner, a token file named by `AWS_WEB_IDENTITY_TOKEN_FILE`), and the engine
swaps it for short-lived credentials of the role before it opens the state:

```yaml
state:
  provider: orchestrator
  orchestrator:
    backend: aws
    region: eu-west-1
    oidc:
      roleArn: arn:aws:iam::123456789012:role/orchestrator-state
      # audience: sts.amazonaws.com   (the default: the role's trust policy must accept it)
      # sessionName: orchestrator-<host id>   (the default: what the cloud's audit log shows)
```

The role is an identifier, not a credential. Its **trust policy** is the whole access control:
it names the identity provider, the audience and the repository (and branch or environment)
allowed to assume it, and its permissions are the state bucket's (plus what the host's own
cloud calls need: the same session is the program's credential, so `compute.aws.credentialsFrom`
beside it is refused). The session lasts as long as the role allows, one hour by default,
and the engine renews it when under five minutes are left. `examples/.hq/hosts/aws-oidc.yml` is a
complete host that holds no key. The role, its trust policy and the identity provider are
yours to create; the engine neither creates nor checks them, and a role that refuses the
token fails the verb naming the role, the audience and the trust policy.

`backend: local` keeps the state and the encrypted secrets in the config folder
of the user who runs the verbs (`$XDG_CONFIG_HOME`, else `~/.config`). It needs
no account and no token, so `hq secrets set` and `secrets list` work
offline. It lives on that one machine: back the folder up, and use the bucket
home when a second runner (a workflow, a teammate) must open the same host.

`examples/.hq/hosts/vendor-free.yml` is a complete host that names no vendor: your own VM,
`ingress: direct`, `dns: manual`, `access: ssh-direct` and a local state. It needs no vendor
credential, but it needs the root key of your VM, because the engine mints keys only for servers
it creates. Store both halves first, then plan:

```bash
pnpm hq secrets set hostSshPrivateKey --host .hq/hosts/<your-id>.yml < ~/.ssh/id_ed25519
pnpm hq secrets set hostSshPublicKey  --host .hq/hosts/<your-id>.yml < ~/.ssh/id_ed25519.pub
pnpm hq plan host <your-id>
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
`<namespace>/factory-base:<float>`. Unset, this replica's namespace
(`imageNamespace` of `replica.json`) is used for one more release, and
`doctor` warns while a host relies on it. How to build the images first:
[quickstart](quickstart.md#build-your-images-first); moving an existing host: the "Your HQ now builds its images" section of
`UPGRADING.md`.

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

| Key                        | Type                                  | Default                              | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `host`                     | hostname                              | —                                    | **Required.** What the server answers. Must be under one of `dns.zones`; its record is protected                                                                                                                                                                                                                                                                                                                                                       |
| `image`                    | image repository                      | `<image.namespace>/factory-gateway`  | The gateway image repository, no tag (`registry/namespace/name`). Set it to run a mirror or a fork of the image                                                                                                                                                                                                                                                                                                                                        |
| `imageTag`                 | tag                                   | —                                    | **Required.** The exact tag your HQ built and pushed. Rollback = converge with the previous tag                                                                                                                                                                                                                                                                                                                                                        |
| `app.serve`                | `host` or `external`                  | `external`                           | Who serves the web app people sign in to. `external`: it is published somewhere else. `host`: this host serves it itself, from the server image, at `app.<zone>` (see "The web app on the host" below)                                                                                                                                                                                                                                                 |
| `githubOrg`                | login or list of logins               | —                                    | An extra gate: only active members of this organisation, or of any one of the organisations listed, may sign in. The repository gate always applies. One login is written as it always was; a list is `[acme, acme-labs]`                                                                                                                                                                                                                              |
| `boardTeams`               | map of board to `org/team` or a list  | —                                    | Boards tied to GitHub teams, `platform: acme/platform` (see "Team boards" below). A board named with a list is open to the members of each team listed                                                                                                                                                                                                                                                                                                 |
| `boardGuests`              | map of board to a login or a list     | —                                    | People of another team who use one board of yours and nothing else of the gateway (see "Guests on one board" below)                                                                                                                                                                                                                                                                                                                                    |
| `cluster`                  | object                                | —                                    | Makes this host one node of a gateway cluster: several hosts that serve one gateway (see "`gateway.cluster`: more than one gateway node" below)                                                                                                                                                                                                                                                                                                        |
| `admit`                    | `any`, `all` or `{ entries, owners }` | `any`                                | Who may sign in. `any`: push access to one repository of the fleet file. `all`: push access to **every** enabled repository. An object narrows the repositories that gate sign-in to the `entries` it names (`owner/name`) and to every entry whose `owner` is one of `owners`; access to any one of those admits. Naming no enabled repository is refused                                                                                             |
| `tokenTtlDays`             | int (1-365)                           | `30`                                 | Lifetime of a person's token                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `accessRecheckSeconds`     | int (10-86400)                        | `600`                                | How often a signed-in person's push access is asked again; losing push access loses sign-in within this window                                                                                                                                                                                                                                                                                                                                         |
| `brokerTokenTtlDays`       | int (1-365)                           | `7`                                  | Lifetime of the token a pod's agents get from the broker                                                                                                                                                                                                                                                                                                                                                                                               |
| `brokerEpoch`              | int (0-999999999)                     | `0`                                  | A counter that ends every pod's broker capability when raised, without rotating the broker secret: raise it, converge, provision the pods again. Each provision also gives the capability an end date 90 days out; the gateway always checks an end date that is present, at every epoch, and refuses one that is wrong or past, so provision a pod again within 90 days. A capability with no end date is accepted unless `brokerRequireExpiry` is on |
| `brokerRequireExpiry`      | `true` or `false`                     | `false`                              | Refuse a broker capability that carries no end date. Apart from `brokerEpoch`. Turn it on last: update the gateway, provision the pods again so each holds an end date, then set this. While it is off, a leaked capability can be used without its end date and never expires                                                                                                                                                                         |
| `deviceFlow`               | `true` or `false`                     | `true`                               | Whether the gateway runs GitHub's device flow for a client that cannot (the CLI's `hq login`). The two endpoints are open to anyone who can reach the gateway and hand out a code issued under your sign-in app, so a host nobody signs in to from a CLI sets this to `false`. Admission is checked after GitHub approves, either way                                                                                                                  |
| `appFrom`                  | object                                | `{}`                                 | The GitHub App that is the server's ONE GitHub credential: the sign-in gate and every installation token the pod broker hands out. `appId` (default `secret:gatewayAppId`) and `privateKey` (default `secret:gatewayAppPrivateKey`)                                                                                                                                                                                                                    |
| `brokerSecretFrom`         | `secret:NAME`                         | `secret:gatewayBridgeSecret`         | **Required.** The key every pod's broker capability is an HMAC under; rotating it invalidates every pod's capability until its pod is re-provisioned. Mintable: `hq secrets rotate GATEWAY_BROKER_SECRET --host <id> --yes`                                                                                                                                                                                                                            |
| `brokerSecretPreviousFrom` | `secret:NAME`                         | `secret:gatewayBridgeSecretPrevious` | Optional, and written by the engine alone. The broker secret before its last rotation, kept while an overlap is open (`hq secrets rotate GATEWAY_BROKER_SECRET --host <id> --overlap`, ended by `--finish`): the gateway verifies pod cookies, hook URLs and broker capabilities under it as well, and signs only under the current secret. Empty or unset, there is no overlap. Never stored by hand                                                  |
| `githubClientSecretFrom`   | `secret:NAME`                         | `secret:gatewayGithubClientSecret`   | Optional. The OAuth app's client secret (a 0400 credential file): turns on the browser app's "Continue with GitHub" redirect sign-in. Unset, the device flow and a token on stdin still work                                                                                                                                                                                                                                                           |
| `githubClientIdFrom`       | `secret:NAME`                         | `secret:gatewayGithubClientId`       | Optional. The sign-in app the device-flow login uses (Device Flow enabled; not a secret). Unset, people sign in with a token on stdin                                                                                                                                                                                                                                                                                                                  |
| `connectKeyFrom`           | `secret:NAME`                         | `secret:gatewayConnectKey`           | Optional. The key every developer's connected credential (an `agents.http[].connect` server, [the dev-container file](devcontainer.md)) is encrypted under at rest. Mintable: `hq secrets rotate GATEWAY_CONNECT_KEY --host <id> --yes`. Unset, Connect is off                                                                                                                                                                                         |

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
- The app's name must resolve to the host the way `gateway.host` does. The
  engine writes no record for it; one wildcard record for the zone covers both.
- `imageTag` must name a release that carries the app. A converge on an older
  one fails saying so, and routes nothing.
- No container may claim `app.<zone>` on such a host, and `gateway.host` must
  be a different name.

Switching back to `external` removes the route on the next converge.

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
  pnpm hq secrets set gatewayClusterKey --host .hq/hosts/acme-hel1.yml < key.txt
  pnpm hq secrets set gatewayClusterKey --host .hq/hosts/acme-nbg1.yml < key.txt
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
clustered gateway on a new host, or on a new volume, and move your people to it. Copy the old data first with the
backup steps in [Known limits](known-limits.md#backing-up-and-restoring-the-gateway). A gateway that is already a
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
pnpm hq host up --host acme-hel1
pnpm hq host up --host acme-nbg1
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

### `pods` (optional)

How many developer pods this host takes. Without the block the host takes any number.

```yaml
pods:
  max: 6
  memoryOvercommit: 5
  minFreeGib: 20
```

- `max`: the most pods the host holds. A new pod past it is refused.
- `memoryOvercommit`: how many times the host's memory the pods' memory limits may add up to. A limit is a ceiling and not a reservation, so more than 1 is normal. `5` on an 8 GiB server admits 40 GiB of limits. It needs the host's memory to be known (`compute.capacity`, or a server size the engine knows) and `pod.limits.memory` in the fleet file; without either it checks nothing.

- `minFreeGib`: the free space, in GiB, the disk that holds the pods' volumes must have. Under it a new pod is refused. `fleet-sync` shows the same number and what each pod's volumes use, so you can see which pod is filling the disk before the floor is reached.

`provision` of a new pod counts the pods the host already holds and adds the limits of every pod, this one included. Over any of the numbers it stops with a message that names it, before it writes anything. A pod that already exists is never refused its own `provision`.

To ask before you provision, run `hq plan host <id> --pods <n> --fleet .hq/factory.yml`. It prints what `n` pods of the fleet's shape need against what the host has, whether they fit with no overcommit, and by how much they pass each number.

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

## A provider of your own

The engine ships a few clouds. Any other is a file in your own repository: a
module that declares your server (and, if you want, your names) with any
infrastructure provider package. The engine runs it inside its own program,
keeps its state, shows it in every plan, and does everything after the server
exists (logging in, configuring it, the containers, the sign-in) exactly as on
every other cloud. Adding a cloud does not mean changing the engine.

```yaml
# .hq/hosts/acme.yml
providers:
  examplecloud: 4.41.0 # the package your module imports, at an exact version

compute:
  provider: custom
  custom:
    module: ../infra/host-provider.ts # relative to this file
    sshUser: root
    env:
      EXAMPLECLOUD_TOKEN: secret:exampleCloudToken # from the host's secret store
    settings: { size: medium, region: north }
```

```ts
// infra/host-provider.ts
import * as cloud from "@pulumi/examplecloud";
import type { HostProvider } from "@clankerlabs/orchestrator";

export default {
  compute: {
    declare(ctx) {
      const server = new cloud.Server(ctx.names.server, {
        name: ctx.cloudNames.server,
        size: String(ctx.settings.size),
        sshKeys: [ctx.publicKey],
        userData: ctx.firstBoot,
      });
      return { serverIp: server.ipv4Address };
    },
  },
} satisfies HostProvider;
```

What your module is given (`ctx`):

| Field        | What it is                                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `names`      | The names to give your resources: `server`, `firewall`, `sshKey`, `address`, `wildcardRecord`, and `extra("…")` for anything else. The engine refuses a state holding a resource it does not recognise, so use these |
| `cloudNames` | Names for the cloud side, from `namePrefix`                                                                                                                                                                          |
| `publicKey`  | The public half of the key the engine logs in with                                                                                                                                                                   |
| `firstBoot`  | The first-boot script to pass as user data. It holds no secret                                                                                                                                                       |
| `firewall`   | What must be reachable from outside, from the spec's `compute.firewall` lines: open exactly these                                                                                                                    |
| `settings`   | Your `custom.settings`, untouched                                                                                                                                                                                    |
| `secret(n)`  | A value your `custom.env` names, by its store name                                                                                                                                                                   |
| `host`       | `id`, `namePrefix`, `zones`                                                                                                                                                                                          |

It returns `{ serverIp }`: the address the server answers on. If your cloud
gives a server a changing address, attach a static one and return that.

**Names.** With `dns.provider: custom` the same kind of module writes the
records. `hostRecords(ctx, { serverIp })` declares records that live as long as
the host, typically one wildcard per zone, which covers every name. With
`records: per-name`, `podRecords(ctx, { names, zone, target })` is called with
the names one developer holds now, in a small program of that developer's own:
declare one record per name, named `ctx.names.extra(name)`. A name that is no
longer passed is removed for you; two developers never wait on each other, and
a provision never touches the host.

**What stays yours to get right.** The module is your code, run with your
credentials: the engine does not sandbox it. `providers` lists every package it
imports at an exact version; a package the engine already carries may only be
listed at the engine's own version. A complete module and its spec are in
`examples/providers/host-provider.ts` and `examples/.hq/hosts/custom.yml`; CI runs
that pair end to end against a mock cloud.

## Refusals

| Condition                                                                                                      | Why                                                               |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `access.provider: ssh-direct` without `compute.firewall.ssh: true`                                             | Opening port 22 to the world must be a line the owner wrote       |
| `ingress: cloudflare-tunnel` without `accountId`                                                               | The tunnel is created in an account                               |
| `provider: custom` without its `custom` block, or `providers` on a host with no custom provider                | A module needs a path; a package list needs a module              |
| `compute.provider: aws` without an `aws` block, or `dns.provider: route53` without `route53.hostedZoneId`      | The provider has nowhere to create anything                       |
| `dns.provider: route53` without `ingress.provider: direct`                                                     | A wildcard address record cannot point at a tunnel                |
| `state.orchestrator.region` different from `compute.aws.region`                                                | One run carries one region                                        |
| `ingress.provider: direct` or `caddy-direct` without `compute.firewall.web: true` on a host the engine creates | Opening 80 and 443 must be a line the owner wrote                 |
| `dns.provider: route53` with `ingress.provider: caddy-direct`                                                  | Every name would resolve, so any name could ask for a certificate |
| `existing-host` with a `hetzner` block, or `tailscale` without its block                                       | A spec that thinks it is two things                               |
| `gateway.host` outside `dns.zones`                                                                             | A record that could never be created                              |
| `resources.upstash[]` mixing `existing` with the create-form keys                                              | One entry is one database, either yours or the orchestrator's     |
| a literal token anywhere a `secret:NAME` is expected                                                           | That is a committed secret                                        |
| any unknown key                                                                                                | Objects are closed; a typo is an error, not an ignored line       |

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
checks it before touching a cloud. A host with the `hetzner` compute
provider, a tunnel and private-network access needs `hetznerToken`,
`hostSshPrivateKey` and `hostSshPublicKey` (minted by the first `host-up`),
`cloudflareApiKey`, `tailscaleOAuthClientId`, `tailscaleOAuthClientSecret`;
plus `image.pull`, the coordination server's names when `gateway:` is present, each
repository's `env.git.tokenFrom`, the GitHub App pair (`gatewayAppId`, `gatewayAppPrivateKey`, or the names in `gateway.appFrom`) when any
`access.github.org` is set, and every name in `env.secrets`. An
`existing-host` + `ssh-direct` host needs neither the cloud-provider nor the
private-network credentials. A host on the `aws` provider with a wildcard record and
`ssh-direct` access stores nothing but the keypair the first `host-up` mints:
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
   `pnpm hq secrets inbox open --host <id> --missing`, or `--name <NAME>[,<NAME>…]`. A name the host
   does not read is refused here, before a key is stored.
2. **Seal and copy.** Tap the link. It opens the project's seal page, `/seal`, with the key and the names
   in the fragment (`/seal#k=<key>&n=<name>,<name>`, which a browser never sends anywhere): one field for
   each name. Leave a field empty to skip it. Type the values and tap Seal. The page seals in the browser,
   makes no network request and stores nothing. It shows the sealed text: tap **Copy** and paste it to your
   agent. (`--page <https url>` points the link at your own copy of the page.)
3. **Stored.** The agent runs the workflow with action `secrets-inbox-accept` and the sealed text as
   `sealed`. It opens the text, checks every name, stores the values all together or not at all, and prints
   `stored <NAME> (<n> bytes)` for each, never a value. With no agent, paste the text into the `sealed`
   field of the workflow yourself. From a terminal, `pnpm hq secrets inbox accept --host <id>` reads the
   text from standard input.

The sealed text is ciphertext: it opens only with the key kept in the host's own store, so it is safe in a
chat and in a workflow input. The key works once. The accept replaces it, so the same text cannot be
accepted twice, and a new `secrets-inbox-open` replaces it too. The sealed text is at most 64 KiB, and a
name starts with a letter and holds letters, digits and underscores.

The inbox stores only names the host reads: every secret the host spec
references (the compute, access, gateway and image names, so a spec that points a
field at another name is followed), plus the id and key of each release App
(`releaseAppId`, `releaseAppPrivateKey`, `replicatorAppId`,
`replicatorAppPrivateKey`), and `npmToken`, the token of a package's first
publish to the registry. Any other name is refused with the list of the
allowed ones, and nothing is stored and the key is kept. This keeps a mistyped or
hostile name from overwriting an unrelated stored secret. Anything else is stored
with `secrets set`.

### What the model sees

The agent that runs these steps never sees a value. It sees the names the host reads and whether each is
stored (`hq setup plan`, `hq secrets list`), how old each stored value is (`hq secrets list --stale <days>`,
or `--json` for `storedAt` and `ageDays`), and what an accept stored: `stored <NAME> (<n> bytes)`. It does
not see a value, or any hash or length of one. The sealed text it pastes is ciphertext that only the host's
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
never made by mistake. From a terminal the two halves are `pnpm hq setup github-app --host <id> --link` and
`pnpm hq setup github-app --host <id> --sealed < sealed.txt`.

## Set up a GitHub App from a phone

A release workflow reads a GitHub App's id and key from the host's store. Making
the App by hand means a settings page, a downloaded `.pem` and a paste. GitHub's
manifest flow removes all of that: the key goes straight from GitHub to the engine,
and the only human acts are the two GitHub asks for, approving the App and
installing it on the one repository.

1. Run the host workflow with action `setup-github-app`, `app_purpose` set to
   `replicator` or `release`, and `app_repository` set to the one `owner/name`.
   The run summary shows one link. (From a terminal:
   `pnpm hq setup app link --host <id> --purpose <purpose> --repository <owner/name>`.)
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
text: `pnpm hq board task create <channel> @link.txt --to <owner>`. When the task is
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
- A host rebuilt any other way, or an `existing-host` whose machine was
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

| Action                                        | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `plan host <id>`                              | A preview of what `host-up` would change, with every needed secret resolved first. A preview that would delete a DNS record fails closed unless you say why (`ALLOW_DNS_DELETION="<reason>"`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `host-plan`                                   | The preview: what `host-up` would create, as the run summary. Changes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `host-up`                                     | Mints the host's root key on your runner if the two names are unset and stores it; creates the host and its records; then sets the host up over ssh — the reverse proxy, the tunnel, the private-network join — and prunes stale private-network entries by exact name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `host-converge`                               | The setup half only, from what exists. Re-run freely; the coordination server rolls out here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `host-down`                                   | **Refuses** while the host provides a bucket or a created cache (they are protected). An `existing` database is not the orchestrator's and does not block it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `resources destroy --name <n>`                | The ONLY path that deletes a shared backend: unprotect, empty, remove. Then take it out of the spec. Refuses an `existing` database                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `secrets set <NAME>`                          | Value on **stdin**, into the store the spec names                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `secrets inbox open` / `secrets inbox accept` | `open` stores a one-time key and prints the seal link (for every missing console credential, or for `secret_name` / `--name`); `accept` takes no inputs: it opens the file the page's Send committed with that key, stores its values and replaces the key ([Store a secret from a phone](#store-a-secret-from-a-phone))                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `setup-github-app`                            | Prints the one link that creates an App: the host's own (`app_purpose` `signin`) or a release App (`app_purpose`, `app_repository`). With `sealed` it stores the App, and verifies a release App ([Set up a GitHub App from a phone](#set-up-a-github-app-from-a-phone))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `secrets rotate <NAME> --host <id>`           | Mints a fresh random 32-byte hex for `GATEWAY_BROKER_SECRET` or `GATEWAY_CONNECT_KEY`, writes it through the provider (value on stdin, never printed) and names the converge that publishes it. Rotating the broker key invalidates every pod's broker capability; rotating the connect key makes every stored connection unreadable, so each needs `--yes`. A secret issued elsewhere (the GitHub App key, the OAuth pair) is refused with where to rotate it. `--overlap` (broker key only) rotates without signing anyone out: the old value is kept as `GATEWAY_BROKER_SECRET_PREVIOUS`, the gateway verifies under both, and `--finish` removes the old one once every pod has been provisioned again (see [Rotating without signing everyone out](#rotating-without-signing-everyone-out)) |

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
