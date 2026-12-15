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
  volumes. The engine does not turn on user-namespace remapping, so there is no setting that makes container
  root an unprivileged user of the host. A kernel flaw is a way out whatever the pod's settings say.
  Capabilities that are dropped, `no-new-privileges`, process caps and the host's own firewall make an escape
  harder to use. They do not make it impossible.
- **Remapping would not separate one pod from another.** Under remapping every container of the engine would
  still share one mapping of root, so root in one pod could read another pod's root-owned files. Separating
  pods from each other needs an engine or a user for each pod, or an isolating runtime. None is built.
- **A pod is one trust domain.** Its members share a filesystem root, a network namespace and a private-network
  device by design. A person's agents are one pod; two people are two pods. `pod.isolated` gives a member its
  own network namespace behind the pod's egress proxy, and it is experimental (see below).
- **An allowed destination can receive what a process can read.** The egress proxy decides where a pod may go
  and swaps secrets in at the boundary. It cannot tell a repository's source from a credential a process has
  read and sends to a name the pod is allowed to reach.
- **A repository nobody on the team wrote belongs on a host of its own.** The hardening makes a mistake
  survivable. It does not make a hostile build safe to run beside other people's pods.
- **The short-lived git token can push to the trunk.** A pod gets an installation token per git operation, and
  it can write wherever the app's repository permissions let it. A rule that stops a push to the default
  branch is a ruleset on your repository ([Keeping agents off your trunk](byoc.md#keeping-agents-off-your-trunk)).
  The token never holds the Workflows permission, so a pod cannot add or change a file under `.github/workflows`
  through the broker; change a workflow file with your own credentials, outside the pod.
- **An agent's gateway token is readable by the agent's own processes.** The commands an agent runs refuse a
  person's token, but the agent's own token is in the environment of its processes, so any of them can act as
  that agent (never as you). If you run `hq login` inside a pod, every process of that pod can read
  your token. Sign in on your own machine ([how to get the command there](board.md#the-hq-command)).

## One host is one blast radius

All the pods of one host share that host's kernel, disk and engine, so an escape reaches every person who
holds a pod there. With one host the answer to "how far does an escape reach" is "that host's people".

A fleet can name several hosts and say which person's pod lives on which (`hosts` and `place` in the
[fleet file](fleet.md#hosts-and-place-several-hosts)). That makes the answer smaller without adding any
isolation. A fleet whose two hosts run one gateway, and a second fleet with its own gateway on another host, have run on
real servers. Several pods placed by `place` rules on more hosts than that, and `gateway.remote`, are for you to check on
your own hosts before you rely on them.
A pod does not move on its own. Moving a person is `teardown` on the old host, a change of the rule, and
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
- Nothing stops an idle pod. A pod runs its network container, its proxy and every member all day. A pod of one
  repository with a database (members: sshd, tmux, one database), on a 2 vCPU, 4 GB server (`cpx22`), after ten idle minutes took
  130 to 190 MiB of memory (the sum of its three containers) and 2 to 3% of one processor over five minutes. The server's own
  baseline with the gateway, two tunnel clients and the edge proxy running was 650 MiB used, and it grew by 155 to 185 MiB with the pod. One
  person in two teams holds two pods, so about 320 to 340 MiB. This is the idle figure of that one shape; a member that
  runs your build, tests or an editor server costs what that work costs. Pods that sleep when idle are not built.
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
  show to everyone you admit, or leave the port closed.
- **The limit per address on the open sign-in endpoints trusts the proxy in front.** The gateway reads the
  connecting address from the header the platform sets (`cf-connecting-ip`), or the last `x-forwarded-for` entry
  its nearest proxy added; the entries before it, which a client writes, are ignored. If the gateway can be
  reached around its proxy, a caller chooses its own address and only the ceiling on each endpoint as a whole
  bounds it. Keep the gateway reachable only through the proxy.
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

All of the gateway's state is under one directory, `/data` in its container, kept in the volume `gateway-data` of
the compose project `gateway`:

- `objects/` has the database files of the workspaces, of the sign-in tokens and of the boards: one SQLite file
  for each workspace, one for each board (its messages, files and schedules together) and one for the list of
  boards.

The files are live databases, so a copy taken while the gateway runs can miss writes that are not yet in the
main file. Take the copy with the gateway stopped. It is back in a few seconds, and agents reconnect on their
own. These commands run on the host, in `/opt/factory`, where converge keeps the gateway's compose file:

```bash
cd /opt/factory
GW="docker compose -p gateway --env-file gateway.env -f docker-compose.gateway.yml"
IMAGE=$(docker inspect -f '{{.Config.Image}}' gateway)

$GW stop gateway
docker run --rm --entrypoint tar -v gateway_gateway-data:/data:ro "$IMAGE" \
  -C /data -czf - . > "gateway-data-$(date +%F).tar.gz"
$GW start gateway
```

The archive holds every sign-in token's record and the boards' contents: keep it where only the host owner can
read it, and keep a copy that is not on the host.

To restore, first list the archive with `tar -tzf gateway-data-YYYY-MM-DD.tar.gz` and check that it reads
without an error. Then stop the gateway, empty the volume, unpack the archive into it and start the gateway
again. Emptying the volume deletes what is in it, so keep a copy of the current volume until the restored
gateway works:

```bash
$GW stop gateway
docker run --rm -i --entrypoint sh -v gateway_gateway-data:/data "$IMAGE" \
  -c 'find /data -mindepth 1 -delete && tar -xzf - -C /data' < gateway-data-YYYY-MM-DD.tar.gz
$GW start gateway
```

Check `/healthz` and sign in to the app afterwards. The commands use the gateway's own image so that the files
keep the owner the gateway runs as, and they need no tool on the host beyond the container engine. The steps
themselves (stop, pack the data directory with `tar`, empty it, unpack, start) are run on a real gateway in
`apps/gateway/test/backup-restore.test.mjs`: the workspace's state and a board with its messages are back after
the restore, and the gateway takes writes again. What that test does not run is the compose project and the volume
of your host, so rehearse a restore on a throwaway host before you rely on one.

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
own registry ([Quickstart](quickstart.md#build-your-images-first)). A pod runs `<your namespace>/factory-base:1`, a float your HQ's
`Images` workflow moves forward to the newest release of the line it has built, unless the repository's
`devcontainer.json` names another image. So a new build of your HQ can change what the next pod build runs
without a commit in the repository that names the float, and the registry sees which images your hosts pull and
when. The way to hold it is to name an exact tag (`v1.45.0`, never moved) or a digest in `image`. Nothing resolves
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

## What is experimental

Experimental means built and tested under mocks, and not yet run on real infrastructure. It works the way the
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

## Where it has been tested

The command line and the coordination server are tested on Linux only. macOS should work and nothing proves it.
Windows is untested. They need Node 22 or later.
