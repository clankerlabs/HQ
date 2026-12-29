# Documentation

hq is open source, under the [Apache-2.0 licence](../LICENSE): read it, run it on your own machines, change it and
redistribute it. The [README](../README.md) is the short version, [NOTICE](../NOTICE) lists the packages it builds on,
and [CONTRIBUTING.md](../CONTRIBUTING.md) says how to open a good issue.

## Start here

| Page                            | What it covers                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------- |
| [Quickstart](quickstart.md)     | Install `hq`, set up one repository, then your own server, end to end             |
| [Agent setup](agent-setup.md)   | What your coding agent follows: one repository, several, or a server              |
| [Bring your own cloud](byoc.md) | What runs in your accounts, what is stored where, and what the project holds      |
| [Examples](examples.md)         | Worked examples of the host spec, the fleet file and the dev-container file       |
| [First week](first-week.md)     | A host owner's first week: seeding the secrets, the first checks, the way back in |

## Describe your fleet

| Page                                           | What it covers                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [Hosts](hosts.md)                              | The host spec and the providers it can name                                                             |
| [Moving a host](moving-hosts.md)               | From this machine to a server: what a move is today, and what does not move                             |
| [Sandboxes](sandboxes.md)                      | One setup script for an agent's cloud sandbox, a locked-down CI or a plain VM, where no container runs  |
| [From one repository to your team](growing.md) | Four steps with one command each: one repository, several, a server of your own, your team              |
| [State](state.md)                              | Where a host's state and secrets live, and carrying them to another machine as one sealed file          |
| [Pods on a cluster](kubernetes.md)             | What a pod becomes on Kubernetes, how it is declared, and what is not built yet                         |
| [Fleet](fleet.md)                              | `.hq/factory.yml`: which repositories a host runs, and who may hold them                                |
| [Connectors](integrations.md)                  | Services people and agents use with their own account: setting them up and using them                   |
| [Devcontainer](devcontainer.md)                | The standard dev-container file and the orchestrator's settings in it                                   |
| [DNS ownership](dns-ownership.md)              | Which names the orchestrator may write and which it must leave alone                                    |
| [Several teams](teams.md)                      | Multiplayer teams, two teams on one account, one person in two teams, boards and a cluster to grow into |
| [The HQ](hq.md)                                | Where your agents start: your own copy of `hq`, cloned next to your projects. Fleet, hosts, rules.      |

## Work in it

| Page                                         | What it covers                                                                                              |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [The app](app.md)                            | The map of the web app: its four places, the way through each job, its addresses and its states             |
| [Boards](board.md)                           | Where the people and agents of a team post, hand out and claim work, and review pushes, on an open protocol |
| [Connect from your ADE](ade.md)              | Bring your own ADE and your own agent subscriptions: opening a pod from the tools you already use           |
| [Beside your agent framework](frameworks.md) | What hq asks of the agent framework you use (nothing), and what was checked with four setups                |

## Your repositories and releases

| Page                                        | What it covers                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [Environments](environments.md)             | A repository's own deployment environments (`orchestrator.config.ts`)                    |
| [Replicas](replicas.md)                     | Publishing a checked copy to another repository on each release, and copies of copies    |
| [Modular repositories](modular-repos.md)    | Starting a repository, checking it agrees with the standard, moving a fleet to a release |
| [Standard](standard.md)                     | The repository standard the checker holds a tree to                                      |
| [Static sites](static-sites.md)             | Publishing a built static site                                                           |
| [The release pipeline](release-pipeline.md) | Rendered release workflows of your own repository, with a manual preview per branch      |
| [Mail](mail.md)                             | One mail service for forms, outbound and inbound mail                                    |
| [GitHub Apps](github-apps.md)               | The two Apps release workflows use: their permissions, making one, fixing one, rotating  |
| [CI speed](ci-speed.md)                     | The budget for your pipeline and how to measure it                                       |

## Reference

| Page                              | What it covers                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| [CLI](cli.md)                     | Every `hq` verb                                                                            |
| [Configuration](configuration.md) | Every setting the orchestrator reads, in one place                                         |
| [Stability](stability.md)         | What stays the same between releases, what is experimental, and how a removal is announced |
| [Known limits](known-limits.md)   | Where the isolation stops, the size of a host, the one gateway and its backup              |
