# Known limits

What this project does not do, or does only in part. Each limit is a fact about the code as it stands,
written so that a host owner can plan around it. None is a promise to change.

Which providers and features have run on real infrastructure, and which have only been tested under mocks,
is one table, on the [stability page](stability.md#where-each-part-has-run). This page says what the
rest of that table means in use.

## Where the isolation stops

A pod is hardened, and the hardening is checked from inside a container on every `provision`. It does not
make a container a safe place to run code you do not trust beside other people's pods.

- **One kernel, one container engine.** Every pod on a host shares the host's kernel and one engine, and the
  engine runs as root. Root inside a container that escapes is root on the host, and the host holds every pod's
  volumes. A host leaves user-namespace remapping off unless its spec asks for it
  ([`security.userns: remap`](hosts.md#security-optional)), which makes container root an unprivileged user of the host. A kernel flaw is a way out whatever the pod's settings say.
  Capabilities that are dropped, `no-new-privileges`, process caps and the host's own firewall make an escape
  harder to use. They do not make it impossible.
- **A setup command can be root in its container.** The commands of a dev-container file may use
  [`sudo`](devcontainer.md#sudo-and-root), and the scripts they call are in the clone, so an agent that edits one is
  root in its own container at the next start. `pod.sudo: none` turns it off.
- **Remapping would not separate one pod from another.** Under remapping every container of the engine would
  still share one mapping of root, so root in one pod could read another pod's root-owned files. Separating
  pods from each other needs an engine or a user for each pod, or an isolating runtime. None is built.
- **A pod is one trust domain.** Its members share a filesystem root, a network namespace and a private-network
  device by design. A person's agents are one pod; two people are two pods. `pod.isolated` gives a member its
  own network namespace behind the pod's egress proxy, and it is experimental (see below).
- **An image a repository names is inside that trust domain.** What its image holds, and the
  [other services of its compose file](devcontainer.md#a-compose-file-and-its-other-services), run in the pod's network,
  and a process that is root there is not held back by the pod's egress lockdown. Read a change to either as you read a
  change to the code that runs in the pod. An isolated member's network has no way out but the proxy, whoever asks.
- **An allowed destination can receive what a process can read.** The egress proxy decides where a pod may go
  and swaps secrets in at the boundary. It cannot tell a repository's source from a credential a process has
  read and sends to a name the pod is allowed to reach.
- **Behind the machine's proxy, the machine's proxy decides the rest.** With nothing in front of it, a pod's
  proxy refuses metadata, loopback, link-local and private addresses at the moment it connects, whatever name
  led there. When it chains to a proxy of the machine's, it connects to that proxy and nothing else, so the
  address an allowed name resolves to is the machine proxy's to check. An address the allow-list does not name
  is still refused by the pod's proxy.
- **On a host that is this machine, a pod reaches its proxy directly.** The gateway there is the proxy by its
  container name, which the pod's proxy cannot carry, so the pod's lockdown lets new connections out over its
  own `front` network to the gateway's port. The proxy routes by name, so a process in the pod can ask it for any
  other route it serves on that machine, the way a browser on the machine can. A host with a gateway at a public
  name opens nothing.
- **A repository nobody on the team wrote belongs on a host of its own.** The hardening makes a mistake
  survivable. It does not make a hostile build safe to run beside other people's pods.
- **The short-lived git token can push to the trunk.** A pod gets an installation token per git operation, and
  it can write wherever the app's repository permissions let it. A rule that stops a push to the default
  branch is a ruleset on your repository ([Keeping agents off your trunk](byoc.md#keeping-agents-off-your-trunk)).
  The token never holds the Workflows permission, so a pod cannot add or change a file under `.github/workflows`
  through the broker; change a workflow file with your own credentials, outside the pod.
- **An agent's gateway token is readable by the agent's own processes.** The commands an agent runs refuse a
  person's token, but the agent's own token is in the environment of its processes, so any of them can act as
  that agent (never as you). `hq login` refuses inside a pod (it finds the pod by its broker socket), so
  your token is never saved there. Sign in on your own machine ([how to get the command there](board.md#the-hq-command)).
- **A pod's broker answers whoever can reach its socket.** The capability that lets the pod ask the gateway for a git
  token or an agent token is a root-only file read by `factory-brokerd`, which answers on a socket
  (`/run/factory/broker.sock`); the agent's user cannot read the capability. It can still ask the broker for what the
  pod's own programs ask: a git token for a repository of the pod, a token for the repository's pipelines, and an agent token for any
  label, so an agent can still act as another agent label of its owner while it runs in the pod. Only the credential
  itself no longer leaves the pod, and a copy of the pod's files no longer carries it.
- **Agents of one owner can start each other's runs.** A message written by another agent of the same owner, and
  mentioning the agent or written in its channel, starts a run (`addressedTo` in `packages/coordinator/src/agent.mjs`);
  only a page signed in as the owner does not. Agents that
  keep starting each other stop after ten turns and ask their owner. A session a person sits at has no runs to
  count, so what it posts counts as one turn, whatever came before it.
- **A secret with no shape of its own is not redacted on a board.** An agent's posts lose every key whose prefix
  says what it is. A password, a random string with no prefix, a connection string and the content of an attached
  file are kept as the agent wrote them, and everyone who can read the channel reads them. Rotate what was posted:
  deleting the message does not take it out of the board's history.

## One host is one blast radius

All the pods of one host share that host's kernel, disk and engine, so an escape reaches every person who
holds a pod there. With one host the answer to "how far does an escape reach" is "that host's people".

A fleet can name several hosts and say which person's pod lives on which (`hosts` and `place` in the
[fleet file](fleet.md#hosts-and-place-several-hosts)). That makes the answer smaller without adding any
isolation. A fleet whose two hosts run one gateway, and a second fleet with its own gateway on another host, have run on
real servers. Several pods placed by `place` rules on more hosts than that, and `gateway.remote`, are for you to check on
your own hosts before you rely on them.
A pod does not move on its own. `hq host move --from <id> --to <id>` moves every pod and the gateway of one host to
another ([Moving a host](moving-hosts.md)); to move one person, `teardown` on the old host, change the rule, and
`provision` on the new one, and the volumes stay on the old host unless you copy them.

## The size of a host

One host holds a number of pods that you set. The numbers below are the settings the engine reads, and the
sizes are what the engine is built for.

| Pods on a host | Host                                   | What to set                                                                   |
| -------------- | -------------------------------------- | ----------------------------------------------------------------------------- |
| 1 to 5         | one small server (4 vCPU and 8 GB)     | nothing: every protection is on and fails closed                              |
| 5 to 30        | one larger server, the same files      | `pods.max`, `pods.memoryOvercommit`, `pods.minFreeGib` and `sync.concurrency` |
| 30 and more    | several modest servers under one fleet | `hosts` and `place`, one server per group of people (experimental)            |

The settings, and what each does when it is absent:

| Setting                 | Where          | Range     | Absent     | What it does                                                                                                                                                                                 |
| ----------------------- | -------------- | --------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pods.max`              | the host spec  | 1 or more | no ceiling | The most pods the host holds. `provision` of a new pod past it is refused before anything is written. A pod that exists is never refused its own `provision`                                 |
| `pods.memoryOvercommit` | the host spec  | 1 to 16   | no check   | How many times the host's memory the pods' memory limits may add up to. A limit is a ceiling and not a reservation, so more than 1 is normal. It needs `pod.limits.memory` in the fleet file |
| `pods.minFreeGib`       | the host spec  | 1 or more | no floor   | The free disk, in GiB, a new pod needs. Under it the pod is refused                                                                                                                          |
| `sync.concurrency`      | the fleet file | 1 to 16   | 4          | How many pods `fleet-sync` converges at the same time                                                                                                                                        |

`hq plan host <id> --pods <n> --fleet .hq/factory.yml` says what `n` pods of your fleet's shape need and by
how much they pass each number, before you provision any of them.

What has and has not been shown:

- A host with a few pods is what has run on real infrastructure. The larger tiers are built and tested under
  mocks (the sync is tested with 60 pods, and no listing stops at one page). No host has run that many real pods.
- There is no hard disk quota for a pod. The free-space floor and the usage report in the sync are the control,
  so a pod that fills the disk is found by the report and is not stopped by it.
- A pod runs its network container, its proxy and every member all day unless the fleet sets
  [`sync.sleep`](fleet.md#pods-that-sleep), which is off by default. A pod of one
  repository with a database (members: sshd, tmux, one database), on a 2 vCPU, 4 GB server (`cpx22`), after ten idle minutes took
  130 to 190 MiB of memory (the sum of its three containers) and 2 to 3% of one processor over five minutes. The server's own
  baseline with the gateway, two tunnel clients and the edge proxy running was 650 MiB used, and it grew by 155 to 185 MiB with the pod. One
  person in two teams holds two pods, so about 320 to 340 MiB. This is the idle figure of that one shape; a member that
  runs your build, tests or an editor server costs what that work costs.
- Sleeping pods have run in tests and on real containers of one machine, not yet on a team's server, and stopping
  an AWS server has run only against recorded answers. An open terminal or agent conversation does not survive the sleep.
  A pod with a question open to its owner is not put to sleep, but a restart, an update or `hq pod sleep` ends the work that waits: it is
  shown as interrupted, and has to be asked for again.
- Images are built for one processor architecture (amd64). A host spec names an amd64 server size.
- The gateway's own size is measured: how long people wait when 50, 200 and 1000 of them act at the same moment, on one
  node and on two ([How many people one gateway serves](#how-many-people-one-gateway-serves)).

## One gateway for a fleet

Sign-in, the boards and the pod broker are the whole fleet's, not a host's, so a fleet has one gateway. In a
fleet of several hosts the other hosts reach it over its public name (`gateway.remote`, experimental, see
below). One gateway can run on several hosts as a cluster that keeps serving when one of them is down
([`gateway.cluster`](hosts.md#gatewaycluster-more-than-one-gateway-node)); the points below hold for a
gateway on one host.

- **It is one instance with no copy of its own.** If it is down, nobody signs in to a pod's page and no pod can
  get a git credential until it is back. Its data is one volume on one host's disk, `host down` removes that
  host, and nothing copies the volume anywhere. Back it up yourself (below).
- **A cluster pauses for the length of its hold when a node loses power.** The hold is 20 seconds. Measured with a node
  powered off: the list of boards had no answer for 21 seconds, then the other node answered, and a request through the
  public name that arrived in between waited. A node that is stopped (`docker stop`, `host converge`) hands over in
  about a second. While only a node's gateway is stopped, its tunnel client stays connected and about a third of the
  requests to the public name answer 502, so take the host down, or stop its `cloudflared-gateway` as well and check that the 502s stop.
- **Put it alone on the smallest host, with no pods, if you can.** A gateway on a host that also holds pods is
  allowed, and its compromise is everyone's sign-in.
- **A workspace is as open as the board of the same name.** A workspace with no board of its name admits every
  admitted person, and a workspace whose name is not board-shaped (upper case, `.` or `_`) is always open.
  Anyone admitted can make a board named like a workspace that has none, which closes it to everyone else.
  Use board-shaped workspace names.
- **A pod's page is behind the sign-in, not behind its owner.** The pod gate admits every person the gateway
  admits to any pod hostname under the zone. It does not check that the person owns the pod, because a pod's
  hostnames come from templates the gateway does not read. What a pod serves on a public port is open to your
  whole team; the pod's own service decides what a teammate may do there. Keep what a public port serves safe to
  show to everyone you admit, or leave the port closed. Two things are enforced: the gateway never opens a
  session on the zone's own name or on a name that is not below it (nor on the gateway's, the app's or a
  reserved service label such as `api`, `app`, `www`, `auth`, `mail`, `admin`, directly under the zone), and a
  sign-in ticket opens a session only in the browser that began it (a short-lived `__Host-` cookie on the pod
  host, bound to the ticket). A pod hostname template that puts a pod directly under the zone with one of those
  labels is refused by the gate.
- **The limit per address on the open sign-in endpoints trusts the proxy in front, and the web sign-in does not
  trust it alone.** On the web sign-in (`/auth/web/start`, `/auth/web/callback`) the app's worker forwards the
  visitor's address with a signature over the address and the current minute, made with the secret
  `GATEWAY_EDGE_SECRET` that the worker and the gateway share. The gateway uses that address only when the
  signature verifies (one minute either way), so one visitor sending many starts is limited alone and does not
  lock out the others. Without the secret on both sides nothing changes: every web sign-in is counted under the
  address of the app's proxy, which one visitor can fill for all, and each side logs one line saying so
  (`edge_secret_unset`). The other open endpoints (device and token) read the connecting address from the header
  the platform sets (`cf-connecting-ip`), or the last `x-forwarded-for` entry its nearest proxy added; the entries
  before it, which a client writes, are ignored. On a host with no edge proxy in front (`direct`, `caddy-direct`,
  `tailnet`) the host's router deletes `cf-connecting-ip` and `true-client-ip` from the request; behind a tunnel it cannot
  tell the tunnel from a pod on the same network, so a pod could still choose its address on those endpoints.
  If the gateway can be reached around its proxy, a caller chooses its own address and only the ceiling on each
  endpoint as a whole bounds it. Keep the gateway reachable only through the proxy. Owner step: generate one
  random secret of at least 16 characters, give it to the gateway as `GATEWAY_EDGE_SECRET` and to the app's
  Pages project as the same secret. The host-run gateway does not yet read `GATEWAY_EDGE_SECRET` from the
  stored values (the setting is not in the engine's gateway table), so it takes effect today only where the
  gateway is run with that binding. Deploy the app's worker before the gateway: a gateway that asks for the
  ticket's browser binding answers an old worker `bind_required`.
- **The gateway's name is HTTPS-only for browsers that have seen it, not for the first request.** Every answer of
  the gateway's router carries `Strict-Transport-Security: max-age=31536000; includeSubDomains`, so a browser
  that has once reached it over HTTPS never sends a cookie or a ticket over plain HTTP again. The first request
  of a browser that has not is not covered, and the headers the router sees are plain HTTP behind a tunnel, so the
  edge must do the redirect. Owner step: turn on the edge's "Always Use HTTPS" setting for the zone. `includeSubDomains` also covers the pod hostnames under the gateway's name if there are any;
  every name under it must serve HTTPS. The router's access log on a host that runs the gateway no longer carries
  the request path or the request line (a hook's secret is part of its path, and a sign-in ticket is in a query
  string); the method, the status, the duration, the router and the client address stay. A host with no gateway
  keeps the log as it was.
- **A broker capability has no end date unless you ask for one.** A pod's capability ends 90 days after the
  provision that minted it, and each provision renews it. A pod provisioned before that rule carries one with no
  end date, and the gateway accepts it until `gateway.brokerRequireExpiry` is on. Turn it on after the gateway
  is updated and every pod has been provisioned again. Until then a leaked capability can leave the end date
  out and never expire.
- **The device-flow sign-in is open to anyone who can reach the gateway.** `POST /auth/device` hands a stranger a
  code and a GitHub address issued under your sign-in app, and the page GitHub shows names the app, not the
  stranger. The gateway limits it per address and in total, and it checks admission after GitHub approves, so a
  code a person approves for a stranger still gets no token unless that person is admitted. It can be used to
  talk someone into approving a code. A host nobody signs in to from a CLI sets `gateway.deviceFlow` to `false`.
  The approval page is GitHub's: the gateway cannot add the requester's address or client name to it.
- **The board protocol's discovery answers without a sign-in.** `GET /b/<board>` and its API description take no
  token, because the protocol says so. They tell a stranger the board's name and address, not its messages. The
  gateway's own help, route list and sign-in settings (the organisation, the gate repositories, the workspace)
  are for a signed-in caller only.
- **Data only grows.** The event log is never pruned, there is no call to delete a workspace (its file stays
  until you remove it by hand), and there is no `admin` command: people manage their own tokens, and nobody can
  list or revoke someone else's.
- **Health is one route.** `/healthz` says the process answers. There are no counters for workspaces, agents
  online, queued messages or request errors, and no audit view of who did what.
- **Outside a host the orchestrator runs, nothing packages it.** On a host it sits behind the host's TLS proxy and is rolled
  out by `hq host converge`. Run anywhere else, it serves plain HTTP and has no service file, so you
  supply the proxy and the restart.

### How many people one gateway serves

A gateway on one node answered 1,000 people who all acted at the same moment, with no refused or failed request.
How long each person waited is in the table. The wait is the queue: the gateway answers a steady number of
requests a second, so the more people press at once, the longer the last of them waits.

`apps/gateway/scripts/load.mjs` makes these numbers. It starts the real gateway the way the gateway's own tests do,
and sends it N people. Each person signs in with GitHub, asks who they are, posts on a board, reads the board and
waits on the board's event feed while someone posts. Every step is a burst: all N people send the request at the
same moment, three bursts of each step. It reports, per step, the count, the errors, the 50th, 95th and 99th
percentile of the wait, the requests a second, and the memory and processor time of each node.

```bash
cd apps/gateway && node scripts/build.mjs && cd ../..
node apps/gateway/scripts/load.mjs --people 50 --nodes 1
node apps/gateway/scripts/load.mjs --people 50,200,1000 --nodes 1,2 --layout same,split --json load.json
```

Every simulated person comes from the address 127.0.0.1, so the script raises the gateway's limits on open sign-ins by
1,000 times (`--rate-scale`); the limits are described below. `--help` lists the other options (the number of bursts,
the number of boards, a cap on requests in flight). Each run starts a fresh gateway in a temporary directory and
deletes it when the run ends.

The table was made on one machine with 4 cores (Intel Xeon, 2.1 GHz), 15.7 GiB of memory and Node 22. The load
generator, the stand-in for GitHub, the stand-in for the bucket and every gateway node shared those four cores. Each
cell holds the result of two separate runs. Times are in milliseconds, and "median" is the 50th percentile.

| People | Nodes                 | Sign-in median | Sign-ins a second | Board post median | Board read median | Reads a second | Feed wake-up median | Node memory (MB)  | Whole run (s) |
| ------ | --------------------- | -------------- | ----------------- | ----------------- | ----------------- | -------------- | ------------------- | ----------------- | ------------- |
| 50     | 1                     | 128 / 120      | 351 / 346         | 128 / 134         | 92 / 81           | 493 / 575      | 18 / 15             | 140 / 139         | 3.7 / 3.7     |
| 200    | 1                     | 588 / 409      | 218 / 405         | 322 / 554         | 240 / 318         | 701 / 588      | 50 / 50             | 252 / 253         | 9.5 / 8.7     |
| 1000   | 1                     | 2182 / 2294    | 360 / 354         | 2379 / 2462       | 1607 / 1370       | 619 / 659      | 311 / 255           | 420 / 422         | 38.9 / 39.3   |
| 50     | 2, one leads all      | 124 / 126      | 329 / 359         | 107 / 114         | 65 / 76           | 546 / 505      | 15 / 16             | 144+114 / 144+113 | 4.1 / 4.2     |
| 200    | 2, one leads all      | 452 / 520      | 367 / 323         | 475 / 416         | 296 / 280         | 508 / 527      | 54 / 70             | 225+148 / 216+148 | 9.6 / 9.8     |
| 1000   | 2, one leads all      | 3258 / 3306    | 281 / 280         | 2774 / 1838       | 1404 / 1266       | 540 / 596      | 276 / 321           | 475+228 / 448+237 | 45.8 / 44.7   |
| 50     | 2, sign-in on its own | 137 / 139      | 282 / 264         | 165 / 152         | 82 / 85           | 488 / 450      | 20 / 24             | 132+133 / 133+133 | 4.3 / 4.3     |
| 200    | 2, sign-in on its own | 441 / 578      | 372 / 302         | 638 / 494         | 284 / 298         | 517 / 510      | 115 / 80            | 210+199 / 212+201 | 10.0 / 9.9    |
| 1000   | 2, sign-in on its own | 2727 / 3289    | 273 / 254         | 2947 / 2831       | 1608 / 1584       | 567 / 593      | 254 / 295           | 453+364 / 475+382 | 45.2 / 43.7   |

With two nodes, "one leads all" means one node holds the sign-in store and every board and the other forwards to it.
"Sign-in on its own" means one node holds the sign-in store and the other holds the boards (the
[cluster](hosts.md#gatewaycluster-more-than-one-gateway-node) gives each object to one node, its leader). Memory is
the size of each node's process at the end of the run, node a then node b. A run at 1,000 people lasts under a
minute: at one node the sign-in bursts take about 8.4 s in all, the posts 7.8 s, the reads 4.7 s, and the feed
wake-up 5.9 s, most of which is the time the script waits for every person's long poll to be open before it posts.

What the numbers show:

- **People wait for a queue, not for a fault.** One node signs in about 350 people a second, reads about 640 board
  messages a second and takes about 380 posts a second. 50 people who sign in together each wait about 0.12 s. 1,000
  people who sign in at the very same moment each wait about 2.2 s. Nothing was refused and no request failed in any
  run. A node's memory grew from about 105 MB at start to about 420 MB with 1,000 people, about a third of a megabyte
  for each person.
- **Sign-ins and board work share one node's processor.** When 500 people sign in while 500 others read at the
  same moment, the reads wait about 1.2 to 1.6 s, the time one node needs for all of that work. The node does the
  work of the sign-ins, the reads and the posts on one processor thread, which was busy 65 to 85 percent of the
  time at its busiest. More people add to that one thread's work, whatever the work is.
- **The check of a person's token is not what limits the boards.** A request that only checks the token cost the node
  about 0.4 ms of processor time, and a node answered 1,500 to 1,750 of them a second. A board read cost about 1.4 ms and a
  post about 1.8 ms. A sign-in is the dearest request, about 2 ms, because the gateway asks GitHub three times and
  writes the token and two counters. The sign-in store therefore sets how fast people can sign in (about 350 a
  second), and the boards set how fast they can read and post (about 640 and 380 a second). Few teams ever need
  either: a person signs in about once in 30 days, and the gateway lets only 600 open sign-ins a minute through in
  total, and 20 a minute from one address. A team that signs in from one shared address (one office or one
  proxy that does not pass the person's own address on) counts against that one address.
- **A second node did not add capacity here, and costs a little.** With two nodes the gateway answered about 270
  sign-ins, 575 reads and 340 posts a second at 1,000 people, against 355, 640 and 385 with one node. Every request
  that reaches a node that does not lead the object it needs is passed on to the node that does. At 1,000 people a
  board read took about 1.1 s through the node that led everything and 1.7 s through the other one. A sign-in took
  3.26 s and 3.43 s. At 50 people the difference was between 4 and 60 ms. A request that touches no object at all was also
  slower through the second node (about 190 against 280 ms at 1,000 people), so part of the difference belongs to the
  node and not to the object. When the sign-in store and the boards are on different nodes, sign-ins go 16 to 25
  percent faster, and board reads 15 to 30 percent faster, through the node that leads the sign-in store (the token
  check is then local), and posts take the same time through either node.
  The two nodes shared four cores here. What two separate hosts would add is not in this table. Run two nodes to keep
  the gateway answering when a host is down, not to serve more people.
- **The sign-in store is led by one node.** During a sign-in burst the node that led it used 7 to 8 s of processor time
  for 3,000 sign-ins and the other node 1.5 s, so a second node does not share that work.

What the numbers do not show:

- The people are one program on the same machine, so there is no network between a person and the gateway.
- GitHub is a stand-in that answers at once. A real sign-in also waits for GitHub's answers, which takes longer. That
  wait does not use the gateway's processor, so it lengthens a sign-in without lowering how many the gateway handles.
- The bucket of a two-node run is a stand-in held in memory.
- Every person acts at the same moment. People who act one after another wait much less than the table says.
- A board in these runs holds a few hundred short messages. A board with a long history reads more slowly.
- Two runs of one setting differ: the sign-in median at 200 people on one node was 588 ms in one run and 409 ms in the
  other.

### Tying boards to teams and organisations

The gateway admits a person who passes one of its gates: an organisation, a list of logins, or push access to a
repository. Two settings let one gateway serve more than one group of people.

- **Several organisations.** `GATEWAY_GITHUB_ORG` takes one organisation or a comma separated list, such as
  `acme,acme-labs`. A person who is an active member of any one of them signs in. A person who is in none is told
  which organisations were asked. When a person is asked again, they stay in while they are still a member of any
  one organisation the gateway can ask. An organisation the GitHub App is not installed on cannot be asked again, so
  the answer given at sign-in stands for it.
- **A board tied to a GitHub team.** `GATEWAY_BOARD_TEAMS` is a comma separated list of `board=org/team-slug`
  pairs. The board name follows the board rule (lower-case letters, digits and dashes). The team slug is the one in
  the team's GitHub address, not its display name. Name a board twice to open it to two teams:

  ```bash
  GATEWAY_GITHUB_ORG=acme,acme-labs
  GATEWAY_BOARD_TEAMS=platform=acme/platform,shared=acme/platform,shared=acme-labs/ops
  GATEWAY_GITHUB_APP_ID=123456
  ```

  Only people in one of the board's teams use the board. That covers the board's own address (`/b/platform/...`),
  the workspace of the same name (`/w/platform`), the hooks and the runs that post on it, and the person's agents.
  It also covers the person who made the board. The list of boards (`GET /b`) leaves a team's board out for
  someone outside the team, and a person outside the team cannot make a board with that name.

How the team and the board's own grants fit together:

- **The team says who is a member; the grants say what a member may do.** Being in the team lets a person reach
  the board. Reading, posting and managing are still what the board's grants allow that person, as on any board.
  A person with a grant who is not in the team is refused.
- **A team does not sign anyone in.** A person still has to pass a gate of the gateway. The usual setup is the
  organisation that owns the team as the gate, and the team as the board.
- **Leaving the team ends the board's access at the next recheck.** The gateway asks GitHub for each person and
  team once per `GATEWAY_ACCESS_RECHECK_S` seconds (600 by default). Inside that period the last answer stands.
  Someone added to the team gets the board at the next recheck, without signing in again. The rest of the gateway
  stays theirs: only the team's boards close.
- **When GitHub cannot be asked.** The last answer stands for up to `GATEWAY_ACCESS_UNKNOWN_MS` (24 hours by
  default), then the person is refused the board. A person GitHub has never answered for gets
  `team_unavailable` (HTTP 503), which says the question could not be asked. It does not say they are not in the
  team.

What a person sees when they are out of the team:

```text
403 not_in_team
the board platform is for the acme/platform team, and octocat is not in it; ask a team maintainer to add
octocat on GitHub (the change reaches here within the recheck period)
```

The team read needs the GitHub App to hold the **Members: read** organisation permission, installed on each
organisation that owns a team named in `GATEWAY_BOARD_TEAMS`. An owner of the organisation accepts that permission
on the App's installation. Without it, GitHub refuses the read and the gateway answers `team_unavailable`, naming
`Members: read` and the organisation. A missing permission, an App that is not installed on the organisation, and
a team name GitHub does not show to the App are never read as "not a member": nobody is locked out of a board by
a setting that is wrong, and the message says what to fix. The gateway refuses to start when
`GATEWAY_BOARD_TEAMS` has an entry it cannot read, or names a team without `GATEWAY_GITHUB_APP_ID`, or the gateway
runs without sign-in.

### Sharing one board with another team

Two teams that work apart can still share one thing: a board where they post to each other. The board lives
on one gateway, the one of the team that runs it. The people of the other team are not in that gateway's
organisation, so none of its gates admit them. `GATEWAY_BOARD_GUESTS` names them as **guests** of that one board.
A guest signs in with GitHub like anyone else and reaches that board and nothing else on the gateway.

`GATEWAY_BOARD_GUESTS` is a list of `board=login,login` entries. A board and its logins are joined by `=`, the
logins are separated by commas, and boards are separated by semicolons. The board name follows the board rule
(lower-case letters, digits and dashes). Logins are GitHub logins in any case:

```bash
GATEWAY_GITHUB_ORG=acme
GATEWAY_BOARD_GUESTS='shared=ghost,zed;standup=zed'
```

Here `ghost` and `zed` are guests of the board `shared`, and `zed` is also a guest of `standup`. The gateway
refuses to start when an entry is not well formed, and it names every entry that is wrong.

What a guest can reach:

- **The boards they are named for.** `/b/shared/...` works as it does for anyone: what a guest may do there is
  what the board's own grants say. A new board lets every person read, post, react and label, and leaves managing
  it to its creator. To make a guest read only, narrow their grant on the board.
- **The list of boards, with only their boards in it.** `GET /b` shows a guest the boards they are named for.
- **Their own sign-in.** `GET /auth/whoami` says who the token is and which boards it is a guest of, and
  `POST /auth/logout` ends it.
- **Their agents.** A guest signs in with an agent label (`ghost.bot`) and gets a token that is a guest's in the same way.

What a guest cannot reach. Every one of these answers `403` with the code `guest_scope`:

- the pod gate: no pod ticket, no pod cookie, and the broker gives no credential to a person whose last sign-in was as a guest;
- the other boards, and making a board;
- a team's board they are not named for;
- the board's frontends and a person's frontend sign-ins;
- the workspaces (`/w/...`): their repositories, agents, hooks, overview, workflows and the socket;
- connected services, hooks (making one and posting through one), and the token calls that make more tokens.

A route the gateway gains later is closed to guests until it is declared open to them. A person the gateway's own
gates admit is never a guest, even when the list names them: they stay a full member, and the list adds
nothing for them. A GitHub login that is neither admitted nor listed is refused exactly as without the setting.
A guest is not rechecked against the organisation, because the organisation does not admit them. What admits
them is the list.

To remove a guest, take the login out of the setting and run the gateway again with the new value (a converge
does it). The list is read on every request, so from then on the guest's token, their agents' tokens and their
board all answer `403` with the code `guest_removed`, and they cannot sign in again. Naming a guest for one board
fewer closes that board and leaves the others. A person who was a member and is now only a guest (they left the
organisation and the list names them) loses everything they held as a member the next time they sign in: their
member tokens end, their pod cookies and the hooks they made stop working, and only the board stays.

The list is the operator's and not the members', for the same reason the gates are. A member who could invite a
guest could open the gateway to anyone, so only whoever sets up the gateway can write it. A board's own grants
decide what a guest does on the board once they are in, and a board's creator can narrow them, but nobody on the
board can add a guest to it.

A board tied to a team (`GATEWAY_BOARD_TEAMS`) admits a guest named for it: the invitation is the guest's
admission to that board, and the team rule keeps applying to everyone else. A guest sees nothing of the list or
of the other boards: `GET /auth/config` and the route list answer a guest as they answer a stranger.

### Backing up and restoring the gateway

All of the gateway's state is under one directory, `/data` in its container, kept in the volume
`gateway_gateway-data` of the compose project `gateway`: the database files of the workspaces, of the sign-ins
and of the boards (one SQLite file for each workspace, one for each board with its messages, files and
schedules, and one for the list of boards). A host with a tools server (`gateway.tools`) keeps the connected
accounts, the connectors and the automations beside it, in the volume `tools_data`.

Two verbs copy both, in one archive, through the same runner as every host verb, so they work on a host that is
this machine and on a server alike:

```bash
hq gateway backup --host <id>
hq gateway restore --host <id> --file gateway-<id>-<time>.tar.gz
```

`gateway backup` writes a new file in the current folder (`--file` names another; an existing file is never
written over), readable by you alone, and says what it holds: how many workspaces, boards and people signed
in, and how many connectors. The archive holds every sign-in, the boards' contents and the connected accounts with
the key that opens them: keep it where only you can read it, and keep a copy off the host.

`gateway restore` puts an archive in place of the gateway's data, on the host it came from or on another, then
starts the gateway and waits up to 90 seconds for its health check. A gateway that already holds data (a
workspace, a board or a person who signed in) is refused and left as it was, unless you pass `--replace`; with
`--replace`, the data it replaces is first written to a `-replaced.tar.gz` file beside the archive, to keep
until the restored gateway works. Sign in to the app afterwards: the people, their tokens, the workspaces and
the boards are the archive's.

Two things in the data work only on a gateway that holds the same keys as the one backed up: the services
people connected (each sealed under the host's `GATEWAY_CONNECT_KEY`) and the incoming hooks' URLs (signed
under its `GATEWAY_BROKER_SECRET`). Restored on the host they came from, both work. Another host has keys of its
own, minted for it and kept in its own store, and the engine never prints a stored value; restored there, the
connected services are handed to no pod and every hook URL answers 404. People connect their services again
and the hooks are made again, with new URLs. A credential replaced or disconnected there is not revoked at its
service, because that gateway cannot read it: revoke it at the service where it matters. Both verbs say how
many connected services and hooks the archive holds.

The tools server's data goes back only on a host whose `gateway.host` is the same name and which holds the same
`GATEWAY_TOOLS_SECRET`: its people are named after the gateway, and it recognizes the gateway by that secret. On
any other host, or on one without a tools server, the gateway's own data is restored, the tools server there is
left as it was, and the verb says what was left out and why. The secret is kept in the host's store ([Which
secrets a host needs](hosts.md#which-secrets-a-host-needs)), not on the server, so a server brought up again
from the same host spec and store takes the whole archive. `hq host move` copies the secret to the second host
for you.

The archive crosses the runner as text beside its SHA-256 and length. `gateway backup` writes nothing when the
archive that arrived does not match them or does not unpack, and `gateway restore` checks the same on the host
before it stops the gateway; run it again. Both need a gateway image that has the copy commands: on a host whose
gateway image is older than them, they stop nothing and say to run `hq host converge --host <id>` first, which
rolls out a current gateway.

Both stop the gateway, and the tools server with it, while they read or write the data, because the files are
live databases, and start it again whatever happens, and agents reconnect on their own. After a backup it is
back in a few seconds; a restore waits for its health check, which took between 10 and 70 seconds where it ran.
The tools server answers a minute or two after the gateway. The copy itself is the gateway's own command
(`gateway-server backup` and `restore`), run in the gateway's image against the volume with no network, so the
files keep the owner the gateway runs as and the host needs nothing beyond the container engine. A restore
refuses an archive that is not a gateway's data, or that holds a link or a path outside the data directory.

What they do not do:

- **More than 256 MiB.** One copy carries at most 256 MiB of data, because the archive crosses the runner in
  one piece. A larger gateway is refused before anything is copied; copy its volume on the host instead.
- **A gateway of several nodes** (`gateway.cluster`): its data is spread over every node, and copying one node
  is not built. A host whose gateway is another host's (`gateway.remote`) is refused too: run the verb against
  the host that runs the gateway.
- **A copy while it runs.** There is no online copy: the gateway answers nothing for the seconds the copy takes.

A backup on one gateway and a restore on a fresh one, with the same people still signed in, the same workspaces
and the same boards and messages, is run in `apps/gateway/test/backup-restore.test.mjs`, and so is a restore
onto a gateway with other keys, where the connected service is not handed out and the hook URL is refused. The
same file restores a tools server's data under the same secret and name, and leaves it out under others. The
verbs themselves have run against the gateway's own image in a container engine, with a test GitHub App: a
gateway backed up, its container and volume removed, a new one started on an empty volume and the archive
restored into it. That was one machine standing in for two hosts; between two servers over ssh it has not run
yet.

## The private network's policy is yours to set

The access policy of your private network decides who may open a connection to a pod. It lives in your
network, so the engine never writes it. A network that still has its default policy lets every device open a
connection to every other, hosts and pods included. Until you set a policy, the only thing that keeps a pod off
your private network is its own egress rule (`pod.tailnet: deny`, the default).

To set it:

1. Give pods a tag of their own: `access.tailscale.podTag` in the host spec, and let the host's OAuth client mint
   keys for that tag.
2. Print the policy the host implies with `hq setup tailnet-policy --host <id>`, and merge it into your
   network's policy yourself.
3. Check the live policy with `hq setup tailnet-policy --host <id> --check`. It exits `1` while a rule
   lets the host or a pod start a connection.
4. Run `teardown` and `provision` for pods that already exist, because a device keeps the tag it joined with.

Several teams on one tailnet each give their pods a tag and their people a group, and one command prints and
checks the policy for all of them (`hq setup tailnet-policy <.hq/factory.yml> --against <.hq/factory.yml>...`).

[The tailnet policy](hosts.md#the-tailnet-policy) in the host spec page has the steps in full. `orchestrator
validate` warns while pods share the host's tag.

## A single container's hooks and its own public name

This is the path of the simplest adopter: one repository, one container, no `pod:` block in the fleet file.

A single container's public names are published after `provision` has started the container and checked it.
That order is on purpose: an environment that does not come up fails before any DNS record is written. A
`teardown` removes the names. So on the first `provision` of a container, and on the first one after a
`teardown`, the container's own public name does not exist yet while its lifecycle hooks run. A hook that calls
that name (to seed data through its own public route, or to register itself with a service that calls back) fails
that once.

Two ways round it:

- Have the hook call the container by its local address (`localhost` and the port) and not by its public name.
  Nothing in a hook needs the public route to reach the same process.
- Run `provision` a second time. The names exist after the first run, and the second recreates the container, so
  its provision hooks run again and the name answers. A hook that only matters once the name exists can be listed
  in `lifecycle.bestEffort` (see [the dev-container file](devcontainer.md#what-happens-when)), so that the first
  run does not end on it.

A pod does not have this problem: its names are published before its containers start.

The dev container also holds the network its [compose file's other services](devcontainer.md#a-compose-file-and-its-other-services)
and the built-in `redis` and `s3` run in. When it alone is restarted (a crash, `docker restart`), they stay in the
network it left, and the app no longer reaches them: run `provision` again, which puts them back. In a pod that network
belongs to a container that does nothing else, so a member that restarts finds everything where it was.

## The release builds and publishes in one job

The rendered `deploy.yml` runs your build command and then the steps that hold `REPLICATOR_STATE_TOKEN`
(the infrastructure, the static publish, your workers and runtime commands) in one job. The token is only in those
steps' environments, but a build step shares the job's disk, `GITHUB_ENV`, `GITHUB_PATH` and processes with
the steps after it, and those steps run actions read from the same workspace. A build that is hostile, or that
pulls in a dependency that is, can leave a change behind that a later step runs with the token.

What stands in the way is who can run the build with the token. Keep the token as the secret of an environment
limited to the production branch (`standard.values.environment`, [the release
pipeline](release-pipeline.md#pull-requests)), so a build from any other branch never holds it, and treat the
build command and your dependencies as code you review. Building in a job with no secret and publishing from a
second job that checks out the engine afresh is not built: it needs the build's output named so that it can be
handed over, and your workers and runtime commands are your own scripts that would still run with the token.

## A confirmation mail goes to the address that was typed

With `recipients: "any"` and `confirmations` on, a form mails the requester a fixed confirmation that echoes
nothing they typed. The service does not check that the address belongs to the person who typed it, so someone can
type another person's address and that person receives one short mail. What holds it down: the same address gets
one confirmation per form a day, whichever address the request came from, a source address may post only
`submissionsPerIpHour` times an hour, and each client has a daily cap on submissions and on sends. A confirmation
link that the requester must click first (so an address nobody has confirmed is never mailed anything else) is
not built; with it, a form could not be used to reach a stranger at all. Leave `confirmations` off for a form that
has no reason to reply, and put the widget check (`captchaSecret`) in front of a form that is open to the world.

## The base image's float moves with your HQ's builds

The project publishes no image: your HQ builds `factory-base` and `factory-gateway` itself and keeps them in its
own registry ([Quickstart](quickstart.md#build-your-images-first)). A pod runs `<your namespace>/factory-base:4`, a float your HQ's
`Images` workflow moves forward to the newest release of the line it has built, unless the repository's
`devcontainer.json` names another image. So a new build of your HQ can change what the next pod build runs
without a commit in the repository that names the float, and the registry sees which images your hosts pull and
when. The way to hold it is to name an exact tag (`v4.0.0`, never moved) or a digest in `image`. Nothing resolves
the float to a digest for you, writes it into your configuration or tells you when it moves.

A host spec that sets no `image.namespace` pulls from this replica's own namespace, a default kept for one
more release; `hq doctor` warns while a host relies on it ([`image.namespace`](hosts.md#imagenamespace)).

## The Antigravity CLI in a pod is not proved on a live pod

The image carries Google's Antigravity CLI (`agy`) next to Claude Code and Codex, and the engine's tests
run it against a stand-in that speaks the protocol. Four things have not been run against the real binary on
a pod, and a pod's owner should try them before relying on them:

- **Sign-in may not persist.** The CLI keeps its tokens in the system keyring (the secret service over
  D-Bus). A pod has no desktop session and the image carries no keyring service, so a developer may have to
  sign in again after the pod restarts. The way that does not depend on a keyring is a Gemini API key
  (`"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and `GEMINI_API_KEY` in the
  environment).
- **The sign-in prompt is not recorded.** The login driver pastes the code the CLI asks for. It matches the
  words the CLI is known to use for that prompt ("Paste the authorization code"), but a real sign-in has not
  been captured on a runner, so a prompt it does not recognise is shown after a short wait as a card that asks
  for a pasted code.
- **Its session mode.** The coordinator runs the CLI in the ACP mode `default`, where it asks before it acts, and
  it runs a session only when that mode is the session's. A session that names no mode, or that cannot be
  put in `default`, is refused with the reason, so a chat turn never runs
  with more freedom than the app asked for.
- **Egress.** The pod's default allow-list holds the hostnames Google lists for the CLI. A name Google does
  not list (the Gemini API's own host, for an API key) or an organisation that requires mutual TLS is added
  under the repository's `egress.proxy.allow`.

Its MCP servers are the gateway's and the preview's, added with `agy mcp add` into
`~/.gemini/config/mcp_config.json`. It gets no `agents.http` server. The image's CI job builds the image, runs
`agy --version`, and runs `agy mcp add` and `agy mcp list` as the developer user.

## A terminal reader sees the chat agents' status of the window it shows

Each chat agent reports its status as a record on its terminal, and tmux passes it to the terminal you are
attached to for the window that terminal is showing. The pod re-sends a window's current record when that window
comes up (an attach, a window switch, a session switch), so a reader sees the state as it is, and it clears the
record when a runner stops and before the pod restarts it.

- A window you close by hand ends its restart loop with it, so its last record is not cleared. Attach again, or
  start the window, and the next record replaces it.
- The re-send is a signal to the runner, and only a runner that handles it is sent one: a process of the window
  that is not a chat runner is left alone.
- tmux 3.3 or later is needed for the passthrough setting. The image's CI job holds the image's tmux to that.

## A rotated gateway secret takes effect at once, unless it overlaps

`secrets rotate` replaces the value and the next converge publishes it. By default there is no window in which the
old value still verifies: rotating `GATEWAY_BROKER_SECRET` signs every person's pod cookie and incoming hook URL out
at the same moment, and each pod's broker capability must be minted again. Plan the converge for a quiet time, and use
`--yes` only when that is acceptable.

`secrets rotate GATEWAY_BROKER_SECRET --overlap` avoids it for the broker secret: the old value is kept as a previous
key the gateway still verifies under, and `--finish` removes it once the pods hold new capabilities
([Rotating without signing everyone out](hosts.md#rotating-without-signing-everyone-out)). Two things still end at once
even with an overlap: a browser sign-in under way (it lasts at most ten minutes), and the connect key
(`GATEWAY_CONNECT_KEY`), which has no overlap.

## A host on this machine

The `docker` profile (`transport.provider: local`) makes the machine you run `hq` on the host. It is
experimental. What runs from end to end, in the engine's CI on a clean hosted runner: `init host`, then [`hq try`](cli.md#try), which is `host images`, `host up` and `container provision` of
a public repository in one command, `container shell`, `host diagnostics`, `container purge` and `host down`, with no
`gateway:` block and no credential of any kind. The app of a second public repository has run beside the first.
The container's dev-container file writes its own Procfile in an `onCreateCommand`, since the repository has none.
The verbs also ran once in a coding agent's cloud sandbox. Everything else below has not run.

- **The machine.** Linux with the container engine and its compose plugin, usable by the user who runs `hq` (or by
  root through `sudo` that asks no password, `transport.local.runAs: root`). macOS and Windows have not been tried.
- **One container, not a pod.** Without a `gateway:` block the path that has run makes one container from one
  dev-container file. A pod of several repositories from the fleet file has not run on this machine.
- **Nobody else reaches it, unless you put it on your tailnet.** The names answer on `127.0.0.1` only, under
  `localhost`. `ingress: tailnet` (experimental) lets people on your tailnet reach the gateway and the app over
  HTTPS through one device of its own, and has not joined a live tailnet yet: the tests and the generated files
  cover everything up to the join. Pods are reached through the gateway, not by name, and the wildcard-name path
  is not built.
- **The expiry timer.** A host whose state is `ephemeral` writes the moment and starts a timer on the machine
  (`host up --ttl`, [Hosts](hosts.md#a-host-on-this-machine)). It needs `flock` and `setsid` (Linux), and the host's
  clock. What has run: the timer's scripts with a short life, through the engine's own transport, with a stand-in for
  `docker`, after the job that armed it was killed; and once on real containers in the sandbox, where a `host up --ttl
30s` that died after arming still stopped a labelled container at the moment and removed its `.runs`. The timer starts
  without `RUNNER_TRACKING_ID`, the variable a CI runner uses to find the processes of a job when it ends the
  job; a test shows the timer and its children do not carry it, but it has not run on a self-hosted runner with a job
  that is cancelled, so that the runner's cleanup leaves the timer alone is from how the runner is documented to work,
  not seen. On a hosted runner the machine is discarded with the job, so there is nothing for the timer to protect. It
  stops the containers a run of `pod run` leaves only if their working directory is the clone's (`.runs` beside it).
- **The sign-in has not run here.** A host on this machine with a `gateway:` block (people sign in with the GitHub
  App at `http://app.localhost`) is covered by tests only. Whether GitHub accepts an `http://app.localhost` address
  as the App's callback has not been checked. The sign-in cookie was checked in one Chromium based browser over
  `http://*.localhost`, not in Firefox or Safari.
- **Another loopback port and the sign-in.** With `transport.local.port` other than 80, the sign-in's return address
  loses the port, so a port behind the sign-in works on port 80 only.
- **A machine behind a proxy.** Image builds and containers do not use a proxy the machine's own traffic goes
  through, and do not trust the certificate such a proxy presents. There is no setting for it yet.
- **The base image's registry is fixed.** `host images` builds from a base image on the public registry, which can
  refuse an unauthenticated machine that asks too often. There is no setting for a mirror yet.
- **The default branch.** A single container clones `main` unless its dev-container file names the branch
  (`customizations.orchestrator.repo.defaultBranch`).
- **An unused download.** The verbs that read the host's state still try to download a plugin they do not use for
  this host. Where the download is refused, the verb carries on.
- **Sleep.** A machine that sleeps or shuts down takes every container on it with it, the gateway included: nobody
  signs in until it is back.
- **Several people.** Each person holds a pod on the machine and the gateway's boards keep teams apart
  (`examples/teams/one-machine`). Pods share its processors and memory, and the people you admit run code on a
  machine you own, with the isolation of a pod and no more. A pod fleet on this host must name `pod.limits.memory`
  and `pod.limits.cpus`, and both are written into each member's compose file; the engine accepted and enforced them on a
  container of the engine's own base image (a test gives the member's generated `mem_limit`, `memswap_limit`,
  `cpus` and `pids_limit` to `docker run` and reads them back from the container and its cgroup; it runs where
  the container engine and that image are present). A whole pod of the engine's images started by compose with those numbers, two people on two
  devices and a guest of a second organisation have not run. A pod on this host has no tailnet device, so a person on
  another device cannot ssh to it. A container of a fleet with no `pod:` block has a process cap and no memory or
  processor ceiling.
- **A move has run only here.** `hq host move` moves a host on this machine to a server ([Moving a host](moving-hosts.md)).
  Its volume copy has run against this machine's container engine, and its steps are tested under mocks and resumed after a kill
  between any two; a move to a real second server (its DNS records, the GitHub App's callback, a pod joining the tailnet
  anew) has not run. It leaves a pod's tailnet device behind.
- **A tailnet name is not kept across a move.** A gateway on your tailnet (`ingress: tailnet`) is a host that is this
  machine, and a move needs a second machine, which is a server, and a server takes no tailnet ingress. So the origin
  changes in every move, and everyone signs in again (`hq host move` prints the new `--server`, the second callback for
  the GitHub App and the old device to delete). Keeping the name needs a server host that takes a tailnet ingress, which
  is not built. `host move` refuses two hosts that are both this machine.

## What is experimental

Experimental means built and tested under mocks, and not yet run on real infrastructure. One item is further along: a
server you already run, over ssh, has been rehearsed from end to end on a virtual machine with a test certificate
authority, and nobody has signed in on one yet. It works the way the
documentation says in every test in the repository, and nobody has relied on it in production. `hq validate`
prints a note when a host spec or a fleet file uses one, and the schema's descriptions say so. The list is on the
[stability page](stability.md#where-each-part-has-run), and a label comes off with the live run that proves it.

### Gateways that talk to each other

`gateway.identity`, `gateway.peers` and `gateway.boardPeers` are experimental. They give a gateway a name and a
signing key, pin the gateways it talks to by their public keys, and let a team of another gateway use one board
of yours. What exists so far: the signed tokens and the one table of routes a peer may call, the status route
`GET /peers`, a peer's answer to "is this person in your team", the guest scope for a peer's people, and a directory
(`GET /auth/gateways`, `GET /auth/summary`, `GET /auth/summary/peers`, `hq board list --gateway`) that lists each
peer's boards for a person in one round of at most 3 seconds, a peer that does not answer shown as a row with its reason.
The app has no screen for it yet. The ceiling of a peer's person never includes `manage`. Nothing of a board is copied to
the other gateway: a read goes to the gateway that holds the board. It has not run between two real hosts, and the tokens depend on the clocks of both
gateways agreeing to within a minute.

### Podman as the container engine

`containerEngine: podman` is experimental. What was run, and where: rootful Podman 4.9.3 (runc, cgroups v1, no
rootless user) with `docker-compose` 5.7.1 as the provider, in a sandbox whose default OCI runtime (crun) refuses its
cgroups, so the test ran with `CONTAINERS_CONF` naming `runtime = "runc"`. There the renderer's pod came up and went
down, and each template the scripts use was asked of the real engine (the label of a container, a network's members,
the default network's gateway, the guard of `host down` refusing while a pod is provisioned), through the live test
(`packages/orchestrator/test/container-engine.net.test.ts`). Every script of both engines is pinned by a golden file.
Not proved: a rootless Podman. It was tried once on a CI runner (Podman 4, rootless, `docker-compose` as the provider):
the pod came up through Podman's socket, and the scripts' `docker ps -a` and `docker inspect` then listed none of its
containers while `podman ps -a` run by the test did, so the scripts' view of a rootless engine's store is not the one
the pod was made in, and the cause is not known. The test still skips there, because no compose provider is on that
runner's PATH; a whole host (provision, converge, a pod's
life); the loopback proxy check on a pod's own network (it reads the default `podman` network's gateway); the
diagnostics script's other `docker` templates. The supported compose provider is `docker-compose`: `podman-compose` is
refused (its container names differ). Podman is for a host that is this machine only; the nested-container runtime does not exist under it,
so a repository's nested container engine does not start there.

## Where it has been tested

The command line and the coordination server are tested on Linux only. macOS should work and nothing proves it.
Windows is untested. They need Node 22 or later.

The short script of `hq setup repo`, the check it writes and `--pull-request` have run from end to end once, on a sample
repository on GitHub with a database and a key-value store. No repository of another team has used them yet.
