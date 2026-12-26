# Several teams

More than one team can run on hq, and one person can belong to more than one of them. This page
is for the person who sets that up: which shape to choose, how two teams share one cloud account without
meeting, what a person in two teams holds, and what the checks refuse.

A **team is a fleet**: one HQ (`.hq/factory.yml`), the host or hosts it names, and the gateway those hosts run. A
fleet has one sign-in, one broker secret and one set of boards, so it is one trust domain. A person in two
teams is the same GitHub login in two fleets, and holds **one pod per team**.

## Multiplayer

A team here is people and their agents together. Each person has a pod, and each person runs agents in it:
Claude Code, Codex and the Antigravity CLI, each on that person's own subscription
([the coding agents in the image](byoc.md#the-coding-agents-in-the-image)). They meet on the same
[boards](board.md): an agent posts as itself with its owner's name beside it, tasks are claimed and handed back,
an agent asks its owner before it acts, and a pushed change is read and decided in a review
([Reviews](board.md#reviews)). The app shows, under **Agents**, what each of them is doing now ([The app](app.md)).

When one gateway on one host is not enough, the way to grow is a [cluster](#a-cluster): several hosts that serve
the same gateway, with the same sign-in, the same boards and the same public name. Each person keeps opening their
pod from their own tool ([Connect from your agentic development environment](ade.md)).

## Choose a shape

There are two ways to give each team its own place. Both use the same pieces.

|                                 | One gateway, a board per team                                                               | One hq per team                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Where the line between teams is | The board. Who may read and post is the board's own grants, and a GitHub team can feed them | The fleet. Each team has its own gateway, sign-in, secrets and hosts                        |
| Sign-in                         | One, for everyone the gateway admits                                                        | One per team                                                                                |
| Pods and hosts                  | One fleet, so one pod shape, one set of secrets and egress rules for everyone               | Each team states its own, on its own host                                                   |
| A person in two teams           | One identity, two boards on one gateway                                                     | One GitHub login, a sign-in on each gateway, one pod on each team's host                    |
| Sharing one thing               | Nothing to copy: both boards are in the same gateway                                        | One team's gateway holds a shared board and admits named logins of the other team as guests |
| Pick it when                    | One organisation, teams that trust one sign-in and need only separate conversations         | Teams that must not share a sign-in, secrets, hosts or tailnet access                       |

The rest of this page is about the second shape, because it is the one with moving parts. The first shape is
two settings of one host spec, and [Boards](#boards) shows them.

Worked files for both are in [Examples](examples.md#teams-and-gateways): `shared-boards` is the first,
`two-teams-two-gateways` is the second, and `small-team`, `cluster` and `large-org-hosts` are the rest of the way
from one team to a large organisation. `one-machine` is the other end: a few people on one computer, with no server
([Several people on one machine](#several-people-on-one-machine)).

## Several people on one machine

The host can be the computer you run `hq` on (`transport.provider: local`, [A host on this
machine](hosts.md#a-host-on-this-machine)), and a few people, or a few teams, can share it. Nothing is rented and no zone
is needed: each person holds a pod on the computer, and everyone signs in to the one gateway it runs, over your
tailnet (`ingress.provider: tailnet`, [`ingress`](hosts.md#ingress)). `examples/teams/one-machine` is the worked
files.

- **Teammates.** Run `container provision --user <login>` on the computer for each person: a pod of the fleet's
  repositories, with the sign-in and the boards of the gateway. A person on another device opens the app at the
  gateway's tailnet name, runs `hq login --server https://<name>`, and meets the others on the boards; their agents,
  which run in their pods on the computer, post there with their owner's name beside them. A pod on this host has no
  tailnet device of its own, so there is no ssh to it from another device: the owner opens one with
  `container shell --user <login>`.
- **Other teams.** One gateway serves several teams through boards (`gateway.boardTeams`, [Boards](#boards)), and a guest
  from another organisation is named for one board with `gateway.boardGuests` and reaches that board and nothing else.
  A person outside your tailnet reaches the gateway when you share its device with them in the tailnet's admin console;
  a guest still signs in with GitHub. Two gateways that talk to each other stay [experimental](#boards) and are not part
  of this shape.
- **What the pods may take.** The computer is the owner's, so the fleet file names the ceiling on each container of a pod
  (`pod.limits.memory` and `pod.limits.cpus`) and the engine refuses a pod fleet that names none on such a host. Both
  numbers are written into each pod's compose file. `machine.capacity` states the share of the computer the pods may
  use, and `pods.max` and `pods.memoryOvercommit` keep their number and their memory to it; `plan host --pods <n>` prints
  the sums, processors included. A fleet with no `pod:` block gets a process cap and a warning from `validate`.
- **What to write down for the people you admit.** A computer that sleeps takes the gateway and every pod with it. Pods
  share its processors and memory, and the ceilings are limits, not reservations. The people you admit run code on a
  computer you own, with the isolation pods have on a server and no more ([Known limits](known-limits.md#a-host-on-this-machine)).

## Set up two teams on one account

Two teams, `acme` and `beta`, share one cloud account, one private network (a tailnet), one bucket and one
DNS provider. Each team has its own repository, so the files below live in `acme/` and `beta/`. What the
two share is the account around them, and a name there can belong to one team only. Every line that differs
between the teams is marked.

**1. Give each team its own literals.** The first team's fleet file:

```yaml
# acme/.hq/factory.yml
version: 1
host: ./hosts/acme.yml
pod:
  default: acme/app
  hostnames:
    default: dev-{user}-acme.{zone} # the team's name is in the pod's name
    port: "{port}-dev-{user}-acme.{zone}"
  tailscale:
    hostname: dev-{user}-acme # and in its device name
  limits:
    memory: 3g
repos:
  - url: acme/app
    ref: main
    access: { github: { org: acme } }
```

The first team's host spec:

```yaml
# acme/.hq/hosts/acme.yml
id: acme-hel1 # one host, one id
namePrefix: acme-dev # the server, key and firewall names
machine:
  provider: hetzner
  hetzner:
    serverType: cpx32
    location: hel1
    image: ubuntu-24.04
    tokenFrom: secret:hetznerToken
runtime: compose
transport:
  provider: ssh
  ssh:
    keyFrom:
      privateKey: secret:hostSshPrivateKey
      publicKey: secret:hostSshPublicKey
ingress:
  provider: cloudflare-tunnel
  accountId: 0123456789abcdef0123456789abcdef
  tokenFrom: secret:cloudflareApiKey
dns:
  provider: cloudflare
  zones: [acme.example.dev] # the team's first zone: the app answers at app.acme.example.dev
  tokenFrom: secret:cloudflareApiKey
access:
  provider: tailscale
  tailscale:
    tag: tag:acme-host # the team's own tags and group
    podTag: tag:acme-pod
    group: group:acme-devs
    oauthFrom:
      clientId: secret:tailscaleOAuthClientId
      clientSecret: secret:tailscaleOAuthClientSecret
secrets:
  provider: orchestrator
state:
  provider: orchestrator
  orchestrator:
    accountId: 0123456789abcdef0123456789abcdef
    app: acme-hosts # the team's own stack of state
gateway:
  host: api.acme.example.dev # the team's own gateway name
  imageTag: "v3.0.0"
  appFrom: {}
  githubOrg: acme
  cluster:
    bucket: s3://hq-teams/ # one bucket for every team
    endpoint: https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com
    keyFrom: secret:acmeClusterKey # the team's own key
```

`beta/.hq/factory.yml` and `beta/.hq/hosts/beta.yml` are the same files with `beta` where these say `acme`, and the second
team's own account values. Everything marked above must differ. Five things carry the separation:

- **The pod's name and device** (`pod.hostnames.default`, `pod.tailscale.hostname`). A person in both teams
  gets `dev-alice-acme` and `dev-alice-beta`, never one pod that both teams rewrite.
- **The gateway's name and the app's zone** (`gateway.host`, the first of `dns.zones`). The two sign-ins
  would otherwise meet on one name.
- **The host** (`id`, `namePrefix`, `state.orchestrator.app`). One host belongs to one fleet.
- **The tailnet's tags and group** (`access.tailscale`). They let the policy say who reaches which pods.
- **The gateway's place in the bucket** (`gateway.cluster`). Each gateway has its own prefix and its own
  key, so one bucket serves both.

A bucket with no prefix in `bucket` uses the gateway's public name as the prefix, so `api.acme.example.dev/`
and `api.beta.example.dev/` never meet. The cluster block is optional for a team with one host; it is here
because a team that later adds a second host ([A cluster](#a-cluster)) needs no change to what is
shared. A team that leaves it out has nothing to name in the bucket.

Store each team's cluster key once, under its own name, in its own host's store (32 bytes or more):

```sh
openssl rand -hex 32 > key.txt
hq secrets set acmeClusterKey --host acme/.hq/hosts/acme.yml < key.txt
rm key.txt
```

The bucket's two credentials go in the same store under `gatewayClusterAccessKeyId` and
`gatewayClusterSecretAccessKey`, as [the host spec page](hosts.md#gatewaycluster-more-than-one-gateway-node)
lists them.

**2. Check the two teams together.** `hq validate` reads one fleet, so it cannot see the other.
`--against` reads both, with the host specs they name:

```sh
hq validate acme/.hq/factory.yml --against beta/.hq/factory.yml
```

```text
acme/.hq/factory.yml, beta/.hq/factory.yml: no collisions between 2 fleet files
```

It exits `0` when the two share no name, and `1` with one line per clash. It fetches nothing from GitHub and
changes nothing. Run it before either team converges, and again whenever a team changes a name. A third
team is a second `--against`; every pair is compared. [The command reference](cli.md#validate---against) has the
flags and the exit codes.

**3. Write one tailnet policy for both.** A tailnet policy names users and groups, not GitHub logins, so who is
in `group:acme-devs` is your identity provider's mapping in the tailnet, set by its admin. Print the fragment for
both teams:

```sh
hq setup tailnet-policy acme/.hq/factory.yml --against beta/.hq/factory.yml
```

Each team gets one rule that lets its group reach its own pods, one for its host's ssh and, for a cluster
node, one for the cluster port by tag. No rule names the other team's pod tag, so a member of one group
cannot open a connection to the other team's pods. Merge the fragment into your tailnet's policy yourself: the
engine never writes it. Then check the live policy with `--check`:

```sh
hq setup tailnet-policy acme/.hq/factory.yml --against beta/.hq/factory.yml --check
```

It prints one line per team and exits `1` while a rule is missing or a rule lets one team's group reach the
other's pods. [Several teams on one tailnet](hosts.md#several-teams-on-one-tailnet) shows the whole fragment.

**4. Bring each team up from its own repository.** Each team runs the same steps as a team on its own
([Quickstart](quickstart.md)): the host first, then each person's pod.

```sh
hq host up --host acme-hel1
```

## One person in two teams

Alice is in `acme` and `beta`. She holds one pod in each, so a person has **one pod per team**, never one
per repository: each pod holds all of that team's repositories. Two teams never share a container.

|                     | The same in both          | Different per team                                                            |
| ------------------- | ------------------------- | ----------------------------------------------------------------------------- |
| Who she is          | Her GitHub login          |                                                                               |
| Her pod             |                           | The container, its repositories, its secrets and egress rules                 |
| Her private network | Her laptop and its client | The device (`dev-alice-acme`, `dev-alice-beta`), its tag and who may reach it |
| Her public names    |                           | `dev-alice-acme.acme.example.dev` and `dev-alice-beta.beta.example.dev`       |
| Her sign-in         | GitHub                    | One session on each team's gateway                                            |
| Her boards          |                           | The boards of each gateway                                                    |

To tell the pods apart, read the names: the device list of the tailnet and the `~/.ssh/config` block each
`provision` prints both carry the team's literal. Because the names carry the team, her two `ssh` entries
never collide.

**One inbox over several gateways.** The app and the command line keep a sign-in for each gateway and send
each only to the gateway that gave it.

- **In the app.** Whoever runs the app lists the other gateways in its `GATEWAYS` variable, a JSON array such as
  `[{"id":"beta","label":"Beta team","origin":"https://api.beta.example.dev"}]`. In **Settings**, once Alice is
  signed in to the app's own gateway, each gateway is listed with **Sign in**, **Open** and **Sign out**; that is
  how she adds the second one. With two or more signed in, the board menu lists every gateway's boards and the
  Inbox lists what waits on her in all of them, each row named by its gateway. With one, nothing changes.
  A gateway can be added to an app only when that gateway's web app address is this app's address.
- **On the command line.** She signs in to each gateway once, and every sign-in is kept for its own server:

  ```sh
  hq login                                  # the default server
  hq login --server https://api.beta.example.dev
  hq whoami --all                           # every gateway she is signed in to
  hq board list --all                       # the boards of all of them
  ```

  A board is named by where it is: `ops` is the default server's, `ops@https://api.beta.example.dev` is that
  gateway's. A token set with `GATEWAY_TOKEN` or `--token-stdin` belongs to the default server and is never sent to
  another one.

[More than one gateway](quickstart.md#more-than-one-gateway) has the details.

Inside one team a person has one pod, on the one host the fleet's `place` rules name ([the fleet
file](fleet.md#hosts-and-place-several-hosts)). A fleet of several hosts can place people by GitHub team
([Placing people by GitHub team](fleet.md#placing-people-by-github-team)). To move a person to another
host, run `teardown` on the old one, change the rule, then `provision` on the new one.

## Boards

**Team boards.** A board can belong to a GitHub team: only the people in that team use it. One gateway
serves several organisations and ties each board to a team:

```yaml
gateway:
  host: api.acme.example.dev
  imageTag: "v3.0.0"
  githubOrg: [acme, acme-labs] # a person in any one of these may sign in
  boardTeams:
    platform: acme/platform # the board "platform" is for the team platform of acme
    shared: [acme/platform, acme-labs/ops] # two teams share this board
```

The team says who may reach the board; what a person may do there is still the board's own grants. A team does not
sign anyone in: a person has to pass a sign-in gate as well. Someone who leaves the team keeps the board
until the next recheck (`accessRecheckSeconds`, 600 by default) and then it is closed to them, while the rest of the
gateway stays theirs. The GitHub App needs the organisation permission **Members: read**, installed on each
organisation you name. [Team boards](hosts.md#team-boards) and [Tying boards to teams and
organisations](known-limits.md#tying-boards-to-teams-and-organisations) have the rules.

**Guests on one board.** Two teams that run their own gateways can share one board. It lives on one team's
gateway, and `gateway.boardGuests` names the logins of the other team who may use that board and nothing else:

```yaml
gateway:
  host: api.acme.example.dev
  imageTag: "v3.0.0"
  githubOrg: acme
  boardGuests:
    shared: [ada-from-beta, grace-from-beta]
```

A guest signs in with GitHub like anyone else and sees the board they are named for. Nothing else of the
gateway answers them: no pods, no workspace, no hooks, no other board. A request outside the board is refused
with `guest_scope`. Take a login out of the list and run `host converge`, and that person's next request is
refused with `guest_removed`. Only whoever sets up the gateway writes the list. [Guests on one
board](hosts.md#guests-on-one-board) and [Sharing one board with another
team](known-limits.md#sharing-one-board-with-another-team) have the rest.

**A team of another gateway on one board (experimental).** `boardGuests` names logins. When the other team has a
gateway of its own, there is a way that keeps no list of logins: the two gateways name each other and pin each
other's public key, and acme's gateway asks beta's whether a person is in the team before it lets them in. Acme
holds the board `ops` and lets the team `platform` of beta's organisation use it:

```yaml
# acme/.hq/hosts/acme.yml
gateway:
  host: api.acme.example.dev
  githubOrg: acme
  identity:
    id: acme # the name acme's gateway signs with
  peers:
    - id: beta
      origin: https://api.beta.example.dev
      key: "ed25519:<beta's public key>"
  boardPeers:
    ops:
      - peer: beta
        team: beta-org/platform # as beta knows the team
```

Beta says which of its teams it will answer for, and to whom:

```yaml
# beta/.hq/hosts/beta.yml
gateway:
  host: api.beta.example.dev
  githubOrg: beta-org
  identity:
    id: beta
  peers:
    - id: acme
      origin: https://api.acme.example.dev
      key: "ed25519:<acme's public key>"
      vouch: [beta-org/platform]
```

Each gateway signs with a private key that is a stored value of its host (`secret:gatewayIdentityKey`). Mint it with
`hq secrets rotate GATEWAY_IDENTITY_KEY --host <id> --yes`, never print it, and give every node of a cluster the same one.
The public half is what the other team pins: a person of that gateway reads it from `GET /peers` (the `identity` line),
and `/.well-known/hq-gateway.json` shows the same key. Beta's GitHub App needs **Members: read** on beta's organisation,
as for a team board; acme's App need not be installed there.

A person of beta's platform team reaches `ops` in two ways, under one rule:

- **By signing in to acme's gateway** with GitHub. Acme's gate does not admit them, so it asks beta whether they are in
  the team, and they are a guest of `ops` and of nothing else.
- **Through beta's gateway**, which tells acme's who is asking in a signed call that lives for a minute. They stay
  signed in to their own gateway.

Either way they are not a login of acme's gateway. On the board they are `gateway:peer:beta:<login>`, and a grant that
names an acme login does not cover them. What they may do is the entry's `can`, by default read, post, react and label,
and never `manage`; add `link: false` to the entry to allow only the first way. Someone who leaves the team keeps the
board until the next recheck (`accessRecheckSeconds`), as with a team board. Beta's `hq board list --gateway` lists acme's
boards that name the person's team beside beta's own, each with what waits on them; a gateway that does not answer is
said with its reason and the last answer it gave, and never fails the list. Nothing of a board is copied: a read goes to
the gateway that holds it. [Gateways that talk to each other](known-limits.md#gateways-that-talk-to-each-other) says what
has and has not been run.

There is no copying of boards between gateways. A copy would put one team's messages on a gateway whose
operators did not admit those readers. The merged inbox and the shared board give the same result without it.

## A cluster

A cluster is how a team grows past one gateway host: the boards and the sign-in stay one, and more hosts serve them. A
gateway on one host stops serving when that host is down or being updated. A **cluster** is several hosts that
serve **one** gateway: the same sign-in, the same boards, the same public name. Each board, the list of boards and
the sign-in records live on one node at a time; a request that reaches another node is passed on to that node over
the cluster port, on your tailnet. The nodes keep what they share in the bucket.

**What you add on a second host.** A second host spec (its own `id`, `namePrefix` and machine, like the first)
with the same `gateway` block: the same `gateway.host`, `imageTag`, bucket, prefix and key. The one new field is `gateway.cluster.tunnelOwner`, the same
on every host, which names the host that creates the tunnel the gateway's public name points at:

```yaml
# acme/.hq/hosts/acme-nbg1.yml, the second host of acme's gateway (acme-hel1 names itself too)
id: acme-nbg1
gateway:
  host: api.acme.example.dev
  imageTag: "v3.0.0"
  cluster:
    bucket: s3://hq-teams/
    endpoint: https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com
    keyFrom: secret:acmeClusterKey # the same key, stored in this host's store too
    tunnelOwner: acme-hel1
```

Bring the host that `tunnelOwner` names up first, then the others. Store the same key value on every host of the
gateway, and the bucket's credentials too. The second team's cluster is its own, with its own prefix and key, in the
same bucket.

**When a node stops.** The objects of the stopped node move to a running node, and a request for them goes
to whichever node holds them now. A node that is stopped on purpose (a converge, a restart) hands its objects
over; a node that dies without warning loses nothing, because what a node wrote is in the bucket, and its objects move
when its hold on them runs out. [The cluster section of the host spec
page](hosts.md#gatewaycluster-more-than-one-gateway-node) has the details, including what `host down` does and the
checks on a cluster of several hosts.

A cluster is per gateway, so a cluster of one team never carries another team's boards.

The example `cluster` (in [Examples](examples.md#teams-and-gateways)) is one gateway on two hosts with this checklist, and
`large-org-hosts` is a gateway that a few of many hosts run.

## What the checks refuse

`hq validate <fleet> --against <fleet>` prints one `error:` line per clash. Each line names both files,
the field each one writes the value in, what goes wrong and what to change. Two teams that kept the default
pod name:

```text
error: pod project name: acme/.hq/factory.yml (pod.hostnames.default: `dev-{user}.{zone}`) and beta/.hq/factory.yml (pod.hostnames.default: `dev-{user}.{zone}`): both name a person's pod `dev-{user}` ... Put each team's own literal in the template, for example `dev-{user}-acme.{zone}`.
```

Two teams that named one prefix of one bucket and one stored key:

```text
error: gateway cluster prefix: acme/.hq/hosts/acme.yml (gateway.cluster.bucket: `hq-teams/shared/`) and beta/.hq/hosts/beta.yml (gateway.cluster.bucket: `hq-teams/shared/`): the two prefixes are one object space (equal, or one inside the other), so the two gateways would become one: one set of boards, one sign-in. One bucket is fine; give each team its own prefix, for example `acme/` and `beta/`.
error: gateway cluster key: acme/.hq/hosts/acme.yml (gateway.cluster.keyFrom: `acmeClusterKey`) and beta/.hq/hosts/beta.yml (gateway.cluster.keyFrom: `acmeClusterKey`): both clusters read their data with the stored key of one name, and a bucket both can read is then open to both. Store a separate 32-byte key for each team under its own name.
```

Every clash it finds:

| Clash                   | The fix                                                         |
| ----------------------- | --------------------------------------------------------------- |
| Pod project name        | Put the team in `pod.hostnames.default`                         |
| Tailnet device name     | Put the team in `pod.tailscale.hostname`                        |
| Public name in one zone | Put the team in the template, or give the teams different zones |
| Gateway origin          | Give each gateway its own `gateway.host` and its own first zone |
| State stack             | Give each team its own host `id` or `state.orchestrator.app`    |
| Host name               | Give each team's host its own `id`                              |
| Cloud resource prefix   | Give each team's host its own `namePrefix`                      |
| Gateway cluster prefix  | Give each team its own prefix in the bucket                     |
| Gateway cluster key     | Store a separate key for each team under its own name           |

Two more checks sit beside it. `hq validate` of one fleet with several hosts refuses hosts of one
gateway that name different buckets, prefixes or keys (`hosts <a> and <b> both run the gateway <name> but name
different clusters ...: the hosts of one gateway share one bucket and prefix`), and two different gateways on one
bucket and prefix. `hq setup tailnet-policy` refuses two teams in one group, a team without a group or a
pod tag, and a tag that two teams share:

```text
error: teams acme/.hq/factory.yml and beta/.hq/factory.yml both name the group group:acme-devs (access.tailscale.group): one group is one set of people, so each team's rule would admit the other's. Give each team its own group
```

The check takes the fleets to share one tailnet. It takes them to share a cloud account unless a spec says
otherwise: a state kept in another account, another region or another `state.orchestrator.app`, or a zone of its
own, is not shared.

## Keeping teams apart

What separates two teams in the second shape:

- **Their own gateway.** Its own sign-in, its own boards, its own broker secret, and its own prefix and key in
  the bucket. A token belongs to the gateway that gave it.
- **Their own host.** A host belongs to one fleet (the check refuses a host id or a state stack two fleets
  write). Teams that need to be kept apart at the machine get separate servers. On one host,
  [`security.userns: remap`](hosts.md#security-optional) keeps container root off the host but does not
  separate one pod from another.
- **Their own tailnet group and pod tag.** The policy lets a team's group reach that team's pods and no one else's.
- **Their own literals.** Pod, device and public names say whose they are, so nothing is rewritten by the other
  team.
- **Their own secrets.** Each host keeps its secrets in its own store, beside its own state.

What does not separate them:

- **One cloud account.** Whoever administers the account can reach every team's resources in it. Teams that
  must be apart at that level use separate accounts.
- **One bucket.** The prefix and the key keep the gateways' data apart, but the access key you store is the
  bucket's. A team that must not be able to reach another team's objects at all gets its own bucket.
- **One tailnet.** The policy you merge is the line between teams, and who is in each group is your identity
  provider's mapping. The engine checks the fragment and the live policy, and writes neither.

In the first shape (one gateway, a board per team) the line is the board. The pods, secrets, sign-in and
tailnet are the whole fleet's, and a pod's public name is open to everyone the gateway admits
([One gateway for a fleet](known-limits.md#one-gateway-for-a-fleet)).

## A checklist

- Each team has its own `.hq/factory.yml` and host spec.
- `pod.hostnames.default`, `pod.hostnames.port` and `pod.tailscale.hostname` carry the team's name.
- `gateway.host`, the first of `dns.zones`, `id`, `namePrefix` and `state.orchestrator.app` differ between teams.
- `access.tailscale` names a `tag`, a `podTag` and a `group` for each team.
- Each cluster has its own prefix and its own `keyFrom`, and the key is 32 bytes or more.
- `hq validate acme/.hq/factory.yml --against beta/.hq/factory.yml` prints `no collisions` and exits `0`.
- The merged tailnet policy passes `hq setup tailnet-policy acme/.hq/factory.yml --against beta/.hq/factory.yml --check`.
- People in both teams sign in to each gateway once, and the app lists the second gateway in **Settings**.
- Every host of one gateway names the same bucket, prefix, key and `tunnelOwner`.
