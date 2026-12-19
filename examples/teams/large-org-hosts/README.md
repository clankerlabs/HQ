# A large organisation: many hosts, one gateway

## Who it is for

An organisation of about ten teams and eighty people, one pod each, who are too many for one server. You split them
over several modest hosts by GitHub team, keep one sign-in and one set of boards for everyone, and give each team a board of its own.

## What it shows

- **Four hosts in one fleet** (`hosts` in `.hq/factory.yml`): `acme-eu-1`, `acme-eu-2`, `acme-us-1` and `acme-us-2`, each a server of 8 vCPU
  and 16 GB, about twenty pods to a host.
- **People placed by GitHub team** (`place`). Ten rules, one per team, say which host holds each team's pods. The first rule that names a
  person wins. There is no default rule, so a person in none of the teams is refused a pod, and the message says which rule is missing.
- **One gateway, as a cluster of the hosts that run it.** `acme-eu-1` and `acme-eu-2` carry the same `gateway` block with
  `gateway.cluster`; the two `us` hosts say `gateway.remote: true` and ask that gateway over its public name. People sign in once.
- **A board for each team** (`gateway.boardTeams`): ten boards, each tied to a team, and one more, `incidents`, that two teams share.

| File                      | What it is                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `.hq/factory.yml`         | The fleet file: the four hosts, the ten placement rules, the repositories, the sync. |
| `.hq/hosts/acme-eu-1.yml` | A gateway host, and the owner of the gateway's tunnel.                               |
| `.hq/hosts/acme-eu-2.yml` | The second gateway host: the same gateway block.                                     |
| `.hq/hosts/acme-us-1.yml` | A host with `gateway.remote: true`: pods only.                                       |
| `.hq/hosts/acme-us-2.yml` | The same.                                                                            |

## Check it

```sh
pnpm hq validate examples/teams/large-org-hosts/.hq/factory.yml --offline
for h in eu-1 eu-2 us-1 us-2; do
  pnpm hq plan host examples/teams/large-org-hosts/.hq/hosts/acme-$h.yml --pods 20 --fleet examples/teams/large-org-hosts/.hq/factory.yml
done
```

`validate` checks every host and says which host each line is about; it ends with one note for each experimental key
the files use. `plan host` says whether 20 pods of this fleet's shape are admitted by the host's `pods` numbers.

## Use it

Bring up a host that owns the gateway's tunnel first, then the other gateway host, then the `us` hosts:

```sh
pnpm hq setup github-app --host examples/teams/large-org-hosts/.hq/hosts/acme-eu-1.yml --org acme
pnpm hq setup github-app --host examples/teams/large-org-hosts/.hq/hosts/acme-eu-1.yml --sealed < sealed.txt
for h in eu-1 eu-2 us-1 us-2; do
  pnpm hq host up --host examples/teams/large-org-hosts/.hq/hosts/acme-$h.yml --fleet examples/teams/large-org-hosts/.hq/factory.yml
done
pnpm hq container provision --host examples/teams/large-org-hosts/.hq/hosts/acme-eu-1.yml --user alice \
  --repo examples/teams/large-org-hosts/.hq/factory.yml
```

`setup github-app` prints a link: open it on any device (a phone will do), approve the App on GitHub, and save
the sealed code the page shows as `sealed.txt`. The `--sealed` run stores the App's credentials; `host up` needs them.

A `provision` that names a host other than the one `place` gives is refused, and says so. Store these values in **each**
host's own store: the three cluster values on the two gateway hosts (`gatewayClusterKey`, the same 32-byte value on both,
`gatewayClusterAccessKeyId`, `gatewayClusterSecretAccessKey`), and the GitHub App's id and key and the broker secret
(the same values) on all four. The App needs the organisation permission "Members: read", installed on `acme`: the
placement rules and the board teams both read teams with it. The placement rules read the App's id and key from the first host in `hosts`.

## What it respects

The sizes come from [Known limits](../../../docs/known-limits.md#the-size-of-a-host):

| Number                 | In this example                                                                                                                                                                                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pods on a host         | 20 each, 80 in all. `pods.max: 24`, so a team can grow. 5 to 30 pods is the tier of one larger server (8 vCPU, 16 GB here), with `pods.max`, `pods.memoryOvercommit` and `pods.minFreeGib` set. 30 and more is the tier that uses several hosts: 80 people do. |
| Memory ceilings        | One container member at 2g plus 512 MiB for the pod's own containers is 2.5 GiB a pod: 60 GiB for 24 pods, under the 64 GiB that `memoryOvercommit: 4` allows on 16 GiB.                                                                                       |
| Pods converged at once | `sync.concurrency: 8` (the default is 4).                                                                                                                                                                                                                      |
| People per gateway     | 80. One node answered 1,000 people acting at the same moment with no failed request, so a gateway is not the limit here. A cluster keeps it up; it does not make it faster.                                                                                    |

The gateway shares its two hosts with pods, because every host of a fleet needs a `place` rule. Known limits says to put the
gateway alone on the smallest host if you can: its compromise is everyone's sign-in. To do that, give a host of its own that rule with one admin login and a
small `pods.max`.

## Experimental keys

These keys have never run on real infrastructure: they are built and tested under mocks only
([What is experimental](../../../docs/known-limits.md#what-is-experimental)), and `hq validate` prints a note for each one:

- `hosts` and `place` (several hosts in one fleet), in `.hq/factory.yml`.
- `gateway.remote`, on the two `us` hosts.

`gateway.cluster` is not on that list, and has been measured on two small hosts only. Several hosts and a gateway that
two of them run have not run together on real servers. Bring it up on throwaway hosts before you rely on it.

## Good to know

- A pod does not move on its own. To move a person: `teardown` on the old host, change the `place` rule, `provision` on the new one.
  The volumes stay on the old host unless you copy them. A person who leaves a team is placed by the next matching rule from the next
  run, and their pod stays where it is, reported as `misplaced`, until you move it.
- The gateway name is the same on the four hosts. The `us` hosts ask it over its public name, so keep the GitHub App and broker
  secret the same on all four.
- `boardTeams` and `boardGuests` go on the hosts that run the gateway, never on a `remote` host (the spec refuses it).
