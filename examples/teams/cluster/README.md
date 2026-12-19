# A cluster: one gateway on two hosts

## Who it is for

A team of about twenty people for whom the gateway cannot be down for the length of a host's update or failure. The
gateway is the sign-in, the boards and the pod broker: while it is down nobody signs in and no pod gets a git
credential. A cluster keeps it answering while one of its hosts is down.

## What it shows

- **One gateway on two hosts.** `.hq/hosts/acme-hel1.yml` and `.hq/hosts/acme-nbg1.yml` carry the same `gateway` block: the same
  `gateway.host`, `imageTag`, bucket and key, and each its own `id`, `namePrefix` and machine.
- **The cluster block.** `gateway.cluster` names the bucket and its address. The nodes keep what they share in it and
  talk to each other over your tailnet, on port 7000, published on the tailnet address only.
- **One public name that reaches whichever host is up.** `gateway.cluster.tunnelOwner: acme-hel1` is the same on
  both hosts: that host creates the tunnel the gateway's name points at, and every host of the gateway runs a client of it.
- **Pods on both hosts.** `hosts` and `place` in `.hq/factory.yml` put each person's pod on one of the two.

| File                      | What it is                                                                  |
| ------------------------- | --------------------------------------------------------------------------- |
| `.hq/factory.yml`         | The fleet file: the two hosts, who is placed where, the repository.         |
| `.hq/hosts/acme-hel1.yml` | The first host. It owns the tunnel: bring it up first.                      |
| `.hq/hosts/acme-nbg1.yml` | The second host: the same gateway, its own `id`, `namePrefix` and location. |

## Check it

```sh
pnpm hq validate examples/teams/cluster/.hq/factory.yml --offline
pnpm hq plan host examples/teams/cluster/.hq/hosts/acme-hel1.yml --pods 10 --fleet examples/teams/cluster/.hq/factory.yml
```

With several hosts `validate` checks every host and says which host each line is about. It also refuses hosts of one
gateway that name different buckets, prefixes or keys, two different gateways on one bucket and prefix, hosts that name
different tunnel owners, and an owner that is not a host of the gateway.

## Use it: what a second host adds

A cluster of one host is the single-host setup plus `gateway.cluster`. The second host adds this checklist:

1. A second host spec with its own `id`, `namePrefix` and machine, and the **same** `gateway.host`, `gateway.imageTag`,
   `gateway.cluster.bucket` (so the same prefix) and key.
2. The same `gateway.cluster.tunnelOwner` on both hosts, naming the host that creates the tunnel. Needs
   `ingress.provider: cloudflare-tunnel` on the same account on every host.
3. `access.provider: tailscale` on both: the nodes find each other by their names on the tailnet. Both hosts carry the
   same tag, which the tailnet policy lets reach each other's cluster port (`pnpm hq setup tailnet-policy --host <spec>`).
4. **The same key on every host.** Make it once and store the same value in each host's store (32 bytes or more), then
   store the bucket's two credentials on each host:

   ```sh
   openssl rand -hex 32 > key.txt
   pnpm hq secrets set gatewayClusterKey --host examples/teams/cluster/.hq/hosts/acme-hel1.yml < key.txt
   pnpm hq secrets set gatewayClusterKey --host examples/teams/cluster/.hq/hosts/acme-nbg1.yml < key.txt
   rm key.txt
   ```

   `gatewayClusterAccessKeyId` and `gatewayClusterSecretAccessKey` are stored the same way, on each host.

5. A `place` rule that names the new host (every host of a fleet needs one).
6. Bring up the host that `tunnelOwner` names first, then the other:

   ```sh
   pnpm hq host up --host examples/teams/cluster/.hq/hosts/acme-hel1.yml --fleet examples/teams/cluster/.hq/factory.yml
   pnpm hq host up --host examples/teams/cluster/.hq/hosts/acme-nbg1.yml --fleet examples/teams/cluster/.hq/factory.yml
   ```

A node starts from an empty data directory. A converge that would turn a gateway that already holds data into a
cluster node stops before anything is changed: create the clustered gateway on a new host or volume and move your
people to it, after copying the old data with `hq gateway backup`, run while the spec has no `gateway.cluster` ([Backing up and restoring the gateway](../../../docs/known-limits.md#backing-up-and-restoring-the-gateway)).

## The keys that matter

| Key                                                    | What it does here                                                                                                                       |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `hosts`, `place` (`.hq/factory.yml`)                   | Two hosts in one fleet, and which person's pod lives on which. First matching rule wins; the last one, with no `users`, is the default. |
| `gateway.cluster.bucket`, `endpoint`                   | Where the nodes keep what they share. With no prefix in `bucket`, the gateway's name is the prefix.                                     |
| `gateway.cluster.tunnelOwner`                          | The same on every host of the gateway: the one that creates the tunnel.                                                                 |
| `gateway.cluster.keyFrom` and the two credential names | Left at their defaults (`gatewayClusterKey` and the two above), read from each host's own store.                                        |
| `pods`                                                 | At most 10 pods a host, with the memory ceilings and free disk a new pod needs. A pod never moves to the other host by itself.          |

## Good to know

- **A cluster is for staying up, not for serving more people.** On the same four cores a second node did not add
  capacity and costs a little ([How many people one gateway serves](../../../docs/known-limits.md#how-many-people-one-gateway-serves)).
- **A node that loses power pauses the gateway for about 20 seconds.** The hold on its objects is 20 seconds; a node that is stopped on
  purpose (a converge, a restart) hands over in about a second. While only a node's gateway container is stopped its tunnel client stays
  connected and some requests answer 502: take the host down, not just the container.
- **Hosts and place are experimental** (built and tested under mocks only, not yet run on a second real host). `gateway.cluster`
  is not on that list, but it has been measured on two small hosts only
  ([What is experimental](../../../docs/known-limits.md#what-is-experimental)). Try the second host on a throwaway first.
- A pod does not move on its own. If a host is down its people's pods are down with it; the gateway is what stays up.
