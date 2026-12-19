# One machine: a few people and their pods on one computer

## Who it is for

A few people (up to four here) who work from their own devices, and one computer that is on while they work: a
desktop, a workstation or a small server in a cupboard. You want each person to hold a pod and everyone to sign in
to one gateway, with no cloud account, no server to rent and no zone. If the computer is a laptop that sleeps, read
"Good to know" first.

## What it shows

- **The host is the computer** (`transport.provider: local`, `machine.provider: existing`). The engine reaches it
  with no ssh and installs nothing; the pods run on its Docker.
- **The way in is your tailnet** (`ingress.provider: tailnet`). The gateway and the web app are served over HTTPS by
  one device of their own, so people on your tailnet sign in with GitHub and nothing answers outside it. No port is
  published, no zone is needed.
- **A ceiling on every pod.** The computer is the owner's, so the fleet file must say what a pod may take of it
  (`pod.limits.memory` and `pod.limits.cpus`, the ceiling on each container of a pod); the engine refuses a pod
  fleet without them on such a host, and the numbers land in each pod's compose file. `machine.capacity` states the
  share of the computer the pods may use, and `pods` holds the count and the memory to it, so the pod after the last
  one that fits is refused before anything is written.
- **Other teams on the same gateway.** One gateway serves more than one team through boards. `team` is for the
  GitHub team `acme/engineering`. `shared` is the board that team shares with one guest, `guest-ada`, a login that
  need not belong to `acme` (a person of a second GitHub organisation, say). A guest signs in with GitHub and reads
  the board they were named for and nothing else: no pod, no workspace, no other board. A guest outside your tailnet
  is let in by sharing the gateway's device with them in the tailnet's admin console.

| File                        | What it is                                                                                           |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `.hq/factory.yml`           | The fleet file: one repository, one pod for each person, the ceiling on what a pod takes.            |
| `.hq/hosts/one-machine.yml` | The host spec: this computer, the tailnet ingress, the pods' count and memory, the gateway's boards. |

## Check it

Nothing is fetched and nothing is changed:

```sh
pnpm hq validate examples/teams/one-machine/.hq/factory.yml --offline
pnpm hq plan host examples/teams/one-machine/.hq/hosts/one-machine.yml --pods 4 \
  --fleet examples/teams/one-machine/.hq/factory.yml
```

The second command prints the ceilings of four pods against the 16 GiB and 8 processors the host spec states, and
says whether they fit.

## Use it

Copy the folder, change `acme` to your organisation, `tail0000.ts.net` to your tailnet's name and the numbers
under `machine.capacity` to the share of your computer the pods may use. Then, on the computer:

```sh
# or write a host like this one for your tailnet: pnpm hq init host --profile docker --id one-machine --gateway --tailnet <your tailnet>.ts.net
pnpm hq setup plan --host examples/teams/one-machine/.hq/hosts/one-machine.yml
pnpm hq setup github-app --host examples/teams/one-machine/.hq/hosts/one-machine.yml --org acme
pnpm hq host images --host examples/teams/one-machine/.hq/hosts/one-machine.yml
pnpm hq host up --host examples/teams/one-machine/.hq/hosts/one-machine.yml \
  --fleet examples/teams/one-machine/.hq/factory.yml
pnpm hq container provision --host examples/teams/one-machine/.hq/hosts/one-machine.yml --user alice \
  --repo examples/teams/one-machine/.hq/factory.yml
pnpm hq container provision --host examples/teams/one-machine/.hq/hosts/one-machine.yml --user bob \
  --repo examples/teams/one-machine/.hq/factory.yml
```

Each `provision` is one person's pod: `alice` and `bob` are GitHub logins that have push access to `acme/app`, which
is what admits them to the gateway. On a device of the tailnet each of them opens
`https://one-machine-gateway.tail0000.ts.net:8443` (the name is `<host id>-gateway.<your tailnet>`), signs in with
GitHub and, from a terminal, runs `hq login --server https://one-machine-gateway.tail0000.ts.net`. They meet on the
`team` board; their agents, which run in their pods on the computer, post to it with their owner's name beside them.
The guest signs in the same way and sees `shared` only.

One-time steps the engine cannot do for you (`setup plan` lists each credential by name): switch HTTPS certificates
on in the tailnet's settings, let the Tailscale OAuth client own `tag:dev-env` in the tailnet's policy, and install
the GitHub App on `acme` with the organisation permission "Members: read" so the gateway can read the team.

## The keys that matter

| Key                                    | Where                       | What it does here                                                                                                 |
| -------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `pod.limits.memory`, `pod.limits.cpus` | `.hq/factory.yml`           | The ceiling on each container of a pod. Required on a host that is this machine; memory is also the swap ceiling. |
| `machine.capacity`                     | `.hq/hosts/one-machine.yml` | The share of the computer the pods may use. Without it the engine reads the whole computer's.                     |
| `pods.max`, `pods.memoryOvercommit`    | `.hq/hosts/one-machine.yml` | At most four pods, and their memory ceilings may not add up to more than the stated memory (1 is no overcommit).  |
| `gateway.boardTeams`                   | `.hq/hosts/one-machine.yml` | Ties each board to a GitHub team. The GitHub App needs the organisation permission "Members: read".               |
| `gateway.boardGuests`                  | `.hq/hosts/one-machine.yml` | Logins that may use one board and nothing else. Only whoever writes the host spec can add one.                    |

## Good to know

- **Experimental.** `machine.provider: existing`, `transport.provider: local` and `ingress.provider: tailnet` have
  not run on live infrastructure, and a pod of this shape has not run on a computer of this kind
  ([Known limits](../../../docs/known-limits.md#a-host-on-this-machine)). The tests cover the generated files; try
  it with one person before you ask a second.
- **A computer that sleeps takes everything with it.** The gateway and every pod stop when it sleeps or shuts down,
  and nobody can sign in until it is back. Turn sleep off, or use a computer that stays on.
- **Pods share its processors and memory.** The ceilings above are limits and not reservations: pods that all run
  flat out slow each other, and slow whoever sits at the computer. Keep `pods.max` low and leave the rest of the
  computer out of `machine.capacity`.
- **The people you admit run code on a computer you own.** A pod has the isolation pods have on a server and no more
  ([Where the isolation stops](../../../docs/known-limits.md#where-the-isolation-stops)); it shares your kernel and your
  container engine. Admit people you would give a login to.
- **A pod is opened from the computer.** There is no ssh to a pod from another device on this host: you open one with
  `pnpm hq container shell --host one-machine --user alice --repo <fleet file>`, and a person reaches theirs
  through the app and their agents. A pod with its own tailnet device is the server shape ([`small-team`](../small-team/README.md)).
- **Moving to a server later** is a second host spec ([Moving a host](../../../docs/moving-hosts.md)).
