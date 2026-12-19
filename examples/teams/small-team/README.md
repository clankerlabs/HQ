# A small team: one host, one gateway

## Who it is for

One team of about five people. You want every person to have a pod, one place to sign in and one set of
boards, and you do not want to think about more than one server.

## What it shows

- **One host** (`.hq/hosts/acme-dev.yml`): a server of 4 vCPU and 8 GB, the size for one to five pods with nothing
  to set (every protection is on and fails closed).
- **One gateway** on that host. It is the sign-in, the boards and the broker the pods get git credentials from.
- **Boards that stay inside the team.** The fleet's own board belongs to everyone the gateway admits. One more
  board, `backend`, is tied to the GitHub team `acme/backend` with `gateway.boardTeams`: nobody outside that team
  sees it or opens it. Nothing is shared with another team: there are no guests and no second gateway.

| File                     | What it is                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------- |
| `.hq/factory.yml`        | The fleet file: the host, the repositories, who may hold a pod, the daily sync.    |
| `.hq/hosts/acme-dev.yml` | The host spec: the server, the tunnel, the zone, the private network, the gateway. |

## Check it

Nothing is fetched and nothing is changed:

```sh
pnpm hq validate examples/teams/small-team/.hq/factory.yml --offline
pnpm hq plan host examples/teams/small-team/.hq/hosts/acme-dev.yml
```

Once your own repositories exist, leave `--offline` out and the command reads each one at its ref.

## Use it

Copy the folder, change `acme` to your organisation and the zone and the account ids to yours, then:

```sh
pnpm hq setup plan --host examples/teams/small-team/.hq/hosts/acme-dev.yml
pnpm hq setup github-app --host examples/teams/small-team/.hq/hosts/acme-dev.yml --org acme
pnpm hq setup github-app --host examples/teams/small-team/.hq/hosts/acme-dev.yml --sealed < sealed.txt
pnpm hq host up --host examples/teams/small-team/.hq/hosts/acme-dev.yml --fleet examples/teams/small-team/.hq/factory.yml
pnpm hq container provision --host examples/teams/small-team/.hq/hosts/acme-dev.yml --user alice \
  --repo examples/teams/small-team/.hq/factory.yml
```

`setup github-app` prints a link: open it on any device (a phone will do), approve the App on GitHub, and save
the sealed code the page shows as `sealed.txt`. The `--sealed` run stores the App's credentials; `host up` needs them.

`setup plan` lists each credential the host still needs by name. Every credential in the host spec is a
`secret:NAME` in the host's own store (`pnpm hq secrets set NAME --host <host spec>`); no value is ever in a file.
[The quickstart](../../../docs/quickstart.md) is the same path in full.

## The keys that matter

| Key                         | Where                    | What it does here                                                                                                      |
| --------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `pod.default`, `pod.limits` | `.hq/factory.yml`        | The member a fresh pod shows, and the ceiling on each member so one build cannot starve the others.                    |
| `repos[].access`            | `.hq/factory.yml`        | Who may hold a pod with that repository. Push access to a fleet repository also admits a person to the gateway.        |
| `gateway.githubOrg`         | `.hq/hosts/acme-dev.yml` | An extra gate: only active members of `acme` sign in.                                                                  |
| `gateway.boardTeams`        | `.hq/hosts/acme-dev.yml` | Ties the board `backend` to the team `acme/backend`. The GitHub App needs the organisation permission "Members: read". |
| `gateway.imageTag`          | `.hq/hosts/acme-dev.yml` | The exact release of the gateway image. Rolling back is converging with the previous tag.                              |

## Good to know

- The gateway is one instance with no copy of its own. While its host is down nobody signs in and no pod gets a git
  credential. If that matters to you, see [`cluster`](../cluster/README.md).
- A person who leaves the GitHub team keeps the board until the next access recheck (600 seconds by default), then it
  closes to them.
- Nothing in this example is experimental.
