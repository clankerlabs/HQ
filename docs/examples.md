---
title: Examples
description: Complete, tested files you can start from, for a static site, a Worker, both together, and worked host and gateway setups for a team.
---

# Examples

This page has three sets of examples: the environment files below, [host specs](#host-specs), and [worked host and gateway setups for a team](#teams-and-gateways).

Each environment example is a whole repository root in miniature: the environments file, the list of secrets it
reads and the files its kind adds. The ones with a profile are exactly what `hq init --profile <name>` writes
(see [The command line](cli.md#init)), and a test keeps them that way: every example is read the
same offline way a new repository is, built with its secrets in a dry run, and checked by `orchestrator
doctor`, so none of them can go stale unnoticed.

The files are in the repository under `examples/infra/`.

| Example           | Profile           | What it shows                                                                                                                                                                                                                       |
| ----------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `static-site`     | `static-site`     | A static site on its own staging and production names: the site's project and domain in `orchestrator.config.ts`, how the built site is published in its `static` block, and an empty `secrets` block to fill in when it needs one. |
| `worker`          | `worker`          | An edge Worker with a text variable, a secret and a domain per stage. `worker/index.mjs` is uploaded as it is. `sessionKey` is generated on the runner; `zoneId` is a setting you give in a private values file.                    |
| `site-and-worker` | `site-and-worker` | Both in one file: the site on the apex, the Worker on its `api` name, one set of stages, one `secrets` block.                                                                                                                       |
| `terraform`       |                   | A Terraform folder of the app's own, with a workspace per stage and per pull request, keyless sign-in to the cloud, and a database address handed to the app.                                                                       |

Start from one:

```sh
hq init --profile worker --name shop --zone shop.example \
  --account <state account id> --ref <40-character release commit>
hq infra secrets ensure --config orchestrator.config.ts --stage staging \
  --values-file <file holding zoneId=…>
hq infra diff --config orchestrator.config.ts --stage staging
```

## What every example does the same way

- **Stages.** `staging` and `production`; `production` keeps its data when the program drops it.
- **Names.** `orchestrator.hostnames` gives the apex to production and a flat-dashed name
  (`api-staging.shop.example`) to the others.
- **Secrets are declared.** The `secrets` block lists each name the file reads with
  `ctx.secret`. `hq infra secrets check` says what a stage lacks, and `infra diff` and
  `infra deploy` stop with every missing name and the command that sets it before planning anything.
  A setting that is not a credential (a zone id) is listed under `plain` so an address built from it
  may be an output.
- **The account is named.** `state.accountId` is the account that holds the state; the examples
  carry a made-up one, which you replace.
- **The pipelines** are not kept in the examples: a repository's `ci.yml`, `deploy.yml` and the others are rendered from
  its standard, and the engine pin is yours. See [The standard](standard.md#the-pipeline).

The full list of options behind these files is in the [configuration reference](configuration.md).

## Host specs

Each file under `examples/.hq/hosts/` is a whole host spec you can copy to `.hq/hosts/<id>.yml`
([Host specs](hosts.md)). `docker.yml`, `ssh.yml` and `aws.yml` are exactly what `hq init host
--profile <name>` writes, and a test keeps them that way.

| Example            | What it shows                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `docker.yml`       | The machine you run `hq` on as the host (`--profile docker`, experimental): names under `localhost`, images built here, no account |
| `ssh.yml`          | A server you already run, on any cloud or none, reached over ssh (`--profile ssh`)                                                 |
| `aws.yml`          | One cloud account that holds the instance, its firewall, its address, one wildcard record and the state (`--profile aws`)          |
| `aws-oidc.yml`     | The same host with no key held anywhere: the runner proves who it is and gets short-lived credentials                              |
| `acme.yml`         | The generic starting point, with its `gateway:` block                                                                              |
| `vendor-free.yml`  | A host that names no vendor: your own VM, its own certificates, names you write by hand, the state in a folder                     |
| `caddy-direct.yml` | `vendor-free.yml` with certificates obtained the first time a name is visited                                                      |
| `terraform.yml`    | A server that a Terraform folder of yours declares (`machine.provider: terraform`)                                                 |
| `exec.yml`         | A machine a program of yours hands over, such as a server from a pool (`machine.provider: exec`)                                   |
| `custom.yml`       | A DNS host the engine does not ship (`dns.provider: custom`), written by a module of your own, on a server you already run         |

## Teams and gateways

The seven examples under `examples/teams/` are worked setups of a host and its gateway. Each is a folder that stands for
a repository, with its HQ in `.hq/`: a fleet file (`.hq/factory.yml`), one or more host specs (`.hq/hosts/<id>.yml`) and a
README that says who it is for, what it shows, the commands to check and use it, and which keys matter. In `hq-in-repo` the
folder also holds the rules file and the skill of the repository it stands for. They use the placeholders `acme`, `beta` and `acme-labs` for
organisations and `example.dev` for the domain: copy one, then change those to yours. A test reads every one the way
`hq validate` does (offline, and against a stand-in for GitHub), compares the two teams of
`two-teams-two-gateways` with `hq validate --against`, copies `hq-in-repo` into a repository of its own and runs the
verbs there from its root and from a folder under it, and fails when a new example has no README or a file the
schemas refuse, so none of them can go stale unnoticed.

| Example                  | Who it is for                                                            | Boards                                                                                | Gateways                               | Team size                                 |
| ------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------- |
| `small-team`             | One team that wants one host and nothing more to think about             | The fleet board, and one board tied to a GitHub team                                  | 1, on 1 host                           | About 5                                   |
| `hq-in-repo`             | A test fixture: the engine reading an `.hq/` inside a repository         | The fleet board                                                                       | 1, on 1 host                           | About 5                                   |
| `shared-boards`          | One group in two GitHub organisations, with one gateway                  | A board for each team, one board two teams share, and one guest on that board         | 1, on 1 host                           | About 15                                  |
| `two-teams-two-gateways` | Two teams on one account that must not share a sign-in or secrets        | Each team's own, and a board between them that the other team's people join as guests | 2, one for each team, on one host each | About 8 for each team, one person in both |
| `one-machine`            | A few people on their own devices, and one computer (no server, no zone) | A board for a GitHub team, and one board it shares with a guest from outside          | 1, on this machine                     | Up to 4                                   |
| `cluster`                | A team that cannot have the gateway down while a host is updated         | As the team wants them                                                                | 1, as a cluster on 2 hosts             | About 20                                  |
| `large-org-hosts`        | An organisation of about ten teams, too many for one server              | A board for each team, and one board two teams share                                  | 1, as a cluster on 2 of the 4 hosts    | About 80                                  |

Which one to start from:

- **One team, one server:** `small-team`.
- **No server to rent, a few people, one computer:** `one-machine`. The host is the computer, people reach its gateway over
  your tailnet, and the fleet file sets what a pod may take of it ([Several people on one machine](teams.md#several-people-on-one-machine)).
- **One gateway, but the teams must not read each other's boards:** `shared-boards`. A board is the line between the
  teams, and the pods, secrets and sign-in stay the whole group's.
- **Teams that must not share a sign-in, secrets or hosts:** `two-teams-two-gateways`, with one `.hq/factory.yml` for each team
  ([Several teams](teams.md)).
- **A gateway that keeps answering when a host is down:** `cluster` ([A cluster](teams.md#a-cluster)).
- **More people than one server holds:** `large-org-hosts`. It uses several hosts in one fleet, which is experimental, and
  its README says which keys ([What is experimental](known-limits.md#what-is-experimental)).

Check one before you change it, from the root of the repository:

```sh
hq validate examples/teams/small-team/.hq/factory.yml --offline
```

The READMEs give the commands to bring each one up, and [Known limits](known-limits.md#the-size-of-a-host) gives the
sizes they keep to.
