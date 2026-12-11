# Two teams, two gateways, one account

## Who it is for

Two teams, `acme` and `beta`, that share one cloud account, one private network (a tailnet), one bucket and one
DNS provider but must not share a sign-in, secrets or hosts. Each team has its own repository, its own host and its
own gateway. One person (here, Alice) is in both teams, and the two teams share one board.

## What it shows

- **Two small directories.** `acme/` and `beta/` are what the two teams' repositories hold: an `.hq/factory.yml` and a host
  spec each. They are the same files with `beta` where the other says `acme`. Every line that has to differ is
  marked `own` in the host specs and carries the team's name in the fleet files.
- **Names that never meet.** The pod's name and device (`dev-{user}-acme`, `dev-{user}-beta`), the gateway's name
  and the app's zone, the host's `id`, `namePrefix` and state stack, the tailnet's tags and group, and the gateway's
  place in the bucket are each the team's own.
- **A person in both teams** holds one pod in each: `dev-alice-acme` and `dev-alice-beta`. One inbox shows both.
- **A guest board between the teams.** The board `shared` lives on the `acme` gateway. `gateway.boardGuests` on
  `acme/.hq/hosts/acme-hel1.yml` names two people of `beta` as guests of that board and of nothing else.

| File                           | What it is                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `acme/.hq/factory.yml`              | The first team's fleet file.                                                       |
| `acme/.hq/hosts/acme-hel1.yml` | The first team's host spec, with the gateway and the guests of the board `shared`. |
| `beta/.hq/factory.yml`              | The second team's fleet file.                                                      |
| `beta/.hq/hosts/beta-hel1.yml` | The second team's host spec and gateway.                                           |

## Check it

`hq validate` reads one fleet, so it cannot see the other team. `--against` reads both, with the host specs they
name, and compares every name each one writes:

```sh
pnpm hq validate examples/teams/two-teams-two-gateways/acme/.hq/factory.yml --offline
pnpm hq validate examples/teams/two-teams-two-gateways/beta/.hq/factory.yml --offline
pnpm hq validate examples/teams/two-teams-two-gateways/acme/.hq/factory.yml \
  --against examples/teams/two-teams-two-gateways/beta/.hq/factory.yml
```

The last one prints `no collisions between 2 fleet files` and exits `0`. Run it before either team converges and
again whenever a team changes a name. Then print the one tailnet policy fragment for both teams:

```sh
pnpm hq setup tailnet-policy examples/teams/two-teams-two-gateways/acme/.hq/factory.yml \
  --against examples/teams/two-teams-two-gateways/beta/.hq/factory.yml
```

Each team gets a rule that lets its own group reach its own pods and no rule names the other team's pod tag. Merge
the fragment into your tailnet's policy yourself (the engine never writes it); who is in `group:acme-devs` and
`group:beta-devs` is your identity provider's mapping. Add `--check` to compare the live policy with it.

## Use it

Each team runs the same steps from its own repository, with its own stored secrets:

```sh
openssl rand -hex 32 > key.txt
pnpm hq secrets set acmeClusterKey --host examples/teams/two-teams-two-gateways/acme/.hq/hosts/acme-hel1.yml < key.txt
rm key.txt
pnpm hq host up --host examples/teams/two-teams-two-gateways/acme/.hq/hosts/acme-hel1.yml \
  --fleet examples/teams/two-teams-two-gateways/acme/.hq/factory.yml
```

The second team does the same with `betaClusterKey` and its own files. Store each team's bucket credentials
(`gatewayClusterAccessKeyId`, `gatewayClusterSecretAccessKey`) in its own host's store as well.

### One inbox for Alice

Alice signs in to each gateway once; every sign-in is kept for its own server and is sent to that gateway only.

**In the app.** Whoever runs the app lists the other gateway in its `GATEWAYS` variable:

```json
[
  {
    "id": "beta",
    "label": "Beta team",
    "origin": "https://api.beta.example.dev"
  }
]
```

Under **You**, once Alice is signed in to the app's own gateway, the list shows the other one with **Sign in**,
**Open** and **Sign out**. With both signed in, the board menu lists every gateway's boards and the Inbox lists what
waits on her in both. A gateway can be added to an app only when that gateway's web app address is the app's address.

**On the command line.**

```sh
pnpm hq login
pnpm hq login --server https://api.beta.example.dev
pnpm hq whoami --all
pnpm hq board list --all
```

A board is named by where it is: `ops` is the default server's, `ops@https://api.beta.example.dev` is the other
gateway's. A token set with `GATEWAY_TOKEN` or `--token` belongs to the default server and is never sent to another one.

### The guests

Ada and Grace (`ada-from-beta`, `grace-from-beta`) sign in to the `acme` gateway with GitHub and see the board `shared`
and nothing else. To remove one, take the login out of the list and run `pnpm hq host converge`; the person's next request is refused with
`guest_removed`. Only whoever sets up the gateway writes the list.

## The keys that matter

| Key                                                                     | What it does here                                                                                                     |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pod.hostnames.default`, `pod.hostnames.port`, `pod.tailscale.hostname` | Carry the team's name, so Alice's two pods never collide.                                                             |
| `id`, `namePrefix`, `state.orchestrator.app`                            | One host belongs to one fleet; the server, key and firewall names and the state stack are the team's own.             |
| `gateway.host`, the first of `dns.zones`                                | The gateway's name and the app's origin (`https://app.<first zone>`): one sign-in each.                               |
| `access.tailscale.tag`, `podTag`, `group`                               | The tailnet's own tags and group for each team, so the policy can say who reaches which pods.                         |
| `gateway.cluster.bucket`, `keyFrom`                                     | One bucket for both; each gateway has its own place in it (the gateway's name is the prefix) and its own 32-byte key. |
| `gateway.boardGuests`                                                   | The only way the other team uses a board of this gateway.                                                             |

## Good to know

- One cloud account means whoever administers it can reach both teams' resources, and one bucket means the access
  key you store is the bucket's. A team that must be apart at that level uses its own account or bucket
  ([Keeping teams apart](../../../docs/teams.md#keeping-teams-apart)).
- Boards are not copied between gateways: a copy would put one team's messages on a gateway whose operators did not
  admit those readers. The merged inbox and the guest board give the same result.
- Nothing in this example is experimental.
