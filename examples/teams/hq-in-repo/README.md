# A fixture: a repository with its own rules and an `.hq/` inside it

## Who it is for

This is a fixture the engine's tests read, to prove that the verbs find `.hq/factory.yml` from a folder under a
repository that has files of its own. It is not the way to set up an HQ: your HQ is your own copy of the `hq`
repository, cloned next to your projects ([the HQ](../../../docs/hq.md)).

## What it shows

The folder stands for a team's repository, `acme/team-home`, with an `.hq/` folder in it:

```text
team-home/                             the repository the team already has
  AGENTS.md                            the team's own rules; one line names .hq/AGENTS.md
  .claude/skills/release-notes/        a skill the team wrote; the engine never touches it
  .gitignore                           lists repos/ and .hq/hq.local.yml
  .hq/factory.yml                           the fleet file: the HQ is this folder
  .hq/hosts/acme-dev.yml               the host spec
  repos/                               the checkouts of the fleet, made by `fleet clone`, ignored by git
```

- **The HQ is `.hq/`.** Every verb finds `.hq/factory.yml` from the root of the repository and from any folder under it.
- **The checkouts are inside the repository.** `workspace: { root: ../repos }` puts them in `repos/`. The path is
  relative to `.hq/`, so `..` is the root of the repository. `repos/` is in `.gitignore`, and `fleet clone` refuses
  to clone into a folder git does not ignore.
- **The team's files stay the team's.** `agentFiles: pointer` is the default. The engine writes
  `.hq/AGENTS.md`, its two skills under `.hq/.agents/skills` and `.hq/.agents/worker.md`. It does not write a
  rules file, a settings file or a skills link at the root, and it never edits the ones that are there.
- **One line joins the two.** The repository's own rules file names `.hq/AGENTS.md`, so an agent started anywhere
  in the repository is led to the rules for the fleet. `standard check` fails while that line is missing.

| File                            | What it is                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| `.hq/factory.yml`               | The fleet file: the host, the two repositories, where the checkouts go.            |
| `.hq/hosts/acme-dev.yml`        | The host spec: the server, the tunnel, the zone, the private network, the gateway. |
| `AGENTS.md`                     | The team's own rules file, with the line that names `.hq/AGENTS.md`.               |
| `.claude/skills/release-notes/` | A placeholder for a skill the team already has.                                    |
| `.gitignore`                    | Keeps the checkouts and one person's own layout file out of the repository.        |

## Check it

In these commands `hq` is the engine run from a checkout of it: `node <checkout>/packages/hq/bin/hq.mjs`. The
example sits inside such a checkout, so from the example's folder that is `node ../../../packages/hq/bin/hq.mjs`.

Nothing is fetched and nothing is changed:

```sh
cd examples/teams/hq-in-repo
hq validate --offline
hq fleet list
```

`validate` names `.hq/factory.yml` as the file it read. `fleet list` shows `api` at `../repos/api` and `web` at
`../repos/web`, both relative to `.hq/`. The same two commands give the same answer from a folder under the root:

```sh
cd .claude/skills
hq fleet list
```

## Use it

Copy `.hq/` into the repository you already have and change `acme`, the zone and the account ids to yours. Then,
from the root of that repository:

```sh
hq standard sync --write
hq standard check
hq fleet clone
```

`standard sync` writes the engine's files into `.hq/` and prints the line to add to your own rules file. Add it
to `CLAUDE.md` when the repository has one, else to `AGENTS.md`: `standard check` names the file. Add `repos/` to
your `.gitignore` before `fleet clone`.

The host and the pods come up the way they do for any fleet. A host is named by its path here, because the host
specs are in `.hq/hosts/`:

```sh
hq setup plan --host .hq/hosts/acme-dev.yml
hq setup github-app --host .hq/hosts/acme-dev.yml --org acme
hq setup github-app --host .hq/hosts/acme-dev.yml --sealed < sealed.txt
hq host up --host .hq/hosts/acme-dev.yml --fleet .hq/factory.yml
hq container provision --host .hq/hosts/acme-dev.yml --user alice --repo .hq/factory.yml
```

`setup github-app` prints a link: open it on any device (a phone will do), approve the App on GitHub, and save
the sealed code the page shows as `sealed.txt`. The `--sealed` run stores the App's credentials; `host up` needs them.

`setup plan` lists each credential the host still needs by name. Every credential in the host spec is a
`secret:NAME` in the host's own store; no value is ever in a file. [The quickstart](../../../docs/quickstart.md)
is the same path in full, and [The HQ](../../../docs/hq.md) says what is in `.hq/`.

## The keys that matter

| Key              | Where             | What it does here                                                                                                                                                  |
| ---------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workspace.root` | `.hq/factory.yml` | Where the checkouts go on a laptop, relative to `.hq/`; the default is `../..`, next to the repository. A pod ignores it: every repository is `/workspace/<name>`. |
| `agentFiles`     | `.hq/factory.yml` | `pointer`: the engine writes inside `.hq/` only. It is the default, written here to be seen.                                                                       |
| `host`           | `.hq/factory.yml` | The host spec, relative to the fleet file: `.hq/hosts/acme-dev.yml`.                                                                                               |

## Good to know

- One person can keep the checkouts somewhere else without a commit: `.hq/hq.local.yml`, `HQ_WORKSPACE_ROOT` or
  `--workspace-root`.
- The fleet lists `api` and `web`. This repository is not one of them, so `fleet list` says the HQ is not one
  of the fleet's entries, and a session in a pod starts at the shared root `/workspace`.
- Nothing in this example is experimental.
