# Shared boards: one gateway, two organisations

## Who it is for

A group of about fifteen people in two GitHub organisations (`acme` and `acme-labs`) who work on one host and
sign in to one gateway, but whose conversations must stay apart, with one board they share and one person from outside who
joins that board.

## What it shows

- **One gateway for two organisations.** `gateway.githubOrg: [acme, acme-labs]`: a person who is an active member
  of either may sign in.
- **A board for each team.** `gateway.boardTeams` ties `platform` and `product` to teams of `acme` and `ops` to a team
  of `acme-labs`. Only the members of a board's team use it: its address, the workspace of the same name, its
  hooks and the person's agents.
- **One board two teams share.** `shared` names a list of teams, `[acme/platform, acme-labs/ops]`: a member of
  either uses it.
- **One guest from outside.** `gateway.boardGuests` names `guest-ada` for the board `shared` and nothing else. A guest signs in with GitHub like anyone
  else and reaches that board only: no pod, no workspace, no hook, no other board. A request outside the board is refused
  with `guest_scope`.

| File                     | What it is                                                                        |
| ------------------------ | --------------------------------------------------------------------------------- |
| `.hq/factory.yml`        | The fleet file: one repository of each organisation, in one pod.                  |
| `.hq/hosts/acme-dev.yml` | The host spec: a 16 GB server for up to 16 pods, and the gateway with the boards. |

## Check it

```sh
pnpm hq validate examples/teams/shared-boards/.hq/factory.yml --offline
pnpm hq plan host examples/teams/shared-boards/.hq/hosts/acme-dev.yml --pods 16 --fleet examples/teams/shared-boards/.hq/factory.yml
```

The second command says whether 16 pods of this fleet's shape fit the host's `pods` numbers before you provision
one.

## Use it

```sh
pnpm hq setup github-app --host examples/teams/shared-boards/.hq/hosts/acme-dev.yml --org acme
pnpm hq setup github-app --host examples/teams/shared-boards/.hq/hosts/acme-dev.yml --sealed < sealed.txt
pnpm hq host up --host examples/teams/shared-boards/.hq/hosts/acme-dev.yml --fleet examples/teams/shared-boards/.hq/factory.yml
pnpm hq container provision --host examples/teams/shared-boards/.hq/hosts/acme-dev.yml --user alice \
  --repo examples/teams/shared-boards/.hq/factory.yml
```

`setup github-app` prints a link: open it on any device (a phone will do), approve the App on GitHub, and save
the sealed code the page shows as `sealed.txt`. The `--sealed` run stores the App's credentials; `host up` needs them.

Install the GitHub App on **both** organisations and accept the organisation permission "Members: read" on each:
without it the gateway cannot read a team and answers `team_unavailable` instead of guessing. To change who is on a
board, change the GitHub team: it reaches the gateway within `accessRecheckSeconds` (600 by default). To remove the
guest, take the login out of `boardGuests` and run `pnpm hq host converge`: the guest's next request is refused with
`guest_removed`.

## The keys that matter

| Key                   | What it does here                                                                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.githubOrg`   | A list of organisations. It is a sign-in gate; the push access to a fleet repository always applies as well.                                                                                        |
| `gateway.boardTeams`  | Board name to `org/team-slug`, or to a list for a board two teams share. A team says who reaches the board, not what they do there: that is the board's own grants. A team does not sign anyone in. |
| `gateway.boardGuests` | Board name to a login or a list of logins. Only the person who sets up the gateway writes it; nobody on a board can add a guest.                                                                    |
| `pods`                | `max`, `memoryOvercommit` and `minFreeGib` keep the host from taking more pods than it can run.                                                                                                     |

## Good to know

- The line between the teams is the board and nothing else. The pods, the secrets, the sign-in and the private network are
  the whole fleet's, and a pod's public name is open to everyone the gateway admits. Teams that must not share a
  sign-in, secrets or hosts use [`two-teams-two-gateways`](../two-teams-two-gateways/README.md) instead
  ([Several teams](../../../docs/teams.md)).
- A workspace is as open as the board of the same name, and a board with no team is open to everyone the gateway admits.
  Use board-shaped names (lower-case letters, digits and dashes) for your workspaces.
- Nothing in this example is experimental.
