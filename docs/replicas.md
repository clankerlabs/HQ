---
title: Replicas
description: Publish a checked copy of your repository to another repository on every release, and let that copy publish copies of its own.
---

# Replicas

A **replica** is a repository that receives a copy of yours each time you cut a release. The copy is built
from the release tag, checked so that it carries nothing of yours that it should not, and pushed as one commit
with the same tag. hq does this from your own repository, in your own accounts, with a token that can write to
that one target and nothing else.

Use it to give a partner a trimmed repository, to keep a public mirror of what you are willing to share, or to
hand a team a starter of your setup. The part of hq that does the work is the **replicator** feature: the
`hq replicator` verbs and the workflow they run in.

```mermaid
flowchart LR
  S["your repository<br/>release tag v1.2.3"] --> J["replicas.yml<br/>one job per replica"]
  J --> E["export the tag<br/>for the target's owner"]
  E --> G["leak gate and<br/>the copy's own checks"]
  G --> N["release notes"]
  N --> P["publish: one commit<br/>and the same tag"]
  P --> R["replica repository"]
  R -. "its own release" .-> J2["its replicas.yml<br/>(if it declares replicas)"]
```

## Declare a replica

A replica is one entry in the `replicas` block of `orchestrator.config.ts`, beside `standard` and `static`:

```ts
replicas: [
  {
    name: "partner", // the job name, lowercase letters, digits and dashes
    repository: "acme/partner-starter", // owner/name of the target
    manifest: "replicas/partner.json", // which files go into the copy
    mode: "push", // push: main and the tag; branch: upgrade/<tag> only
    ownerName: "Acme Labs", // optional: the display name in the copy's README title
    values: { siteDomain: "docs.example.dev", pagesProject: "acme-docs" }, // optional
  },
],
```

Then render the workflow:

```sh
hq standard sync --write
```

That writes the workflow `replicas.yml` into your workflows folder, one job per replica, named after it. A repository that declares no
replica has no such file. The entry is checked when the config loads: a name that is not lowercase letters,
digits and dashes, a repository that is not `owner/name`, a mode other than `push` or `branch`, a manifest path
that leaves the repository, and two entries with the same name or repository are all refused. `hq doctor --dir .`
adds the checks that need the checkout, and reports for each replica the target, the mode and the last release
tag the target holds. [Environments](environments.md#declaring-replicas) has the full list.

The `mode` takes two values, and they differ in where the commit lands. `push` puts the commit on the target's `main` and creates the tag,
which is what a mirror wants. `branch` puts it on a branch named `upgrade/<tag>` and leaves `main` alone, which is
what a team that reviews each release before taking it wants.

## Say which files go: the manifest

The manifest is a JSON file inside your repository. It answers one question for every tracked file: does it go
into the copy, stay out, or get replaced by a file of the copy's own? A file that no entry answers stops the
export, and so does an entry that matches no file, so the list cannot go stale without you hearing about it.

Every copy of hq carries a starter, `replicas/example.json`, written for a copy that is exported whole.
Copy it to a new file beside it, such as `partner.json` in the same folder, and edit it:

- `export` lists what goes (the starter exports everything).
- `exclude` carves out what is yours alone. Add your own files as you create them: `.hq/`,
  `.devcontainer/`, and anything that names your accounts. Give each a reason in `excludeReasons`.
- `optional` names entries that a tree may have no file for, such as `deploy.yml` in a repository that does not
  deploy.
- `replace` and `add` name files that exist only in the copy, with the file in your repository that holds
  their content.
- `gate.allow` and `gate.binaries` hold the findings of the leak gate that you reviewed and kept, one file and
  one rule each, and the images the copy needs together with the hash each was reviewed with.
- `gate.allow` also lists the public-looking literals you reviewed (an email address, a public IP address, a
  hex id, a long random value, a tailnet or database host name): the gate refuses any it has not been told about,
  by `value` for an address or host and by `sha256` for a value that may be a secret. `gate.rewritten` lists the
  reviewed host names that hold a name of yours, and `acknowledged` the files that are new since the last release
  (a path or a narrow glob, each with a reason); both are optional and a manifest that holds them is held to
  them. Each finding names its rule and the fix..

Nothing generates the file. It is data you own, and a change to it is a change to what leaves your repository,
so review it like one.

## Values of the target

Some facts belong to the target's owner and not to you: the domain its landing page is served at, the name of its
Pages project, the account that holds its state. You give them as `values` of the entry. hq writes them into the
copy's own files when it exports, and the leak gate lifts exactly those literals for that target and for no other.

| Key               | Meaning                                                 |
| ----------------- | ------------------------------------------------------- |
| `siteDomain`      | the host name the landing page is served at             |
| `pagesProject`    | the name of the Pages project that serves it            |
| `appDomain`       | the host name the web app is served at                  |
| `appPagesProject` | the name of the Pages project that serves the web app   |
| `stateAccountId`  | the 32-character account id that holds the copy's state |

The rules are small. A pair is whole or absent: `siteDomain` with `pagesProject`, and `appDomain` with
`appPagesProject`. `stateAccountId` goes with at least one pair and is refused alone. The two domains differ and so
do the two projects. A domain is at most 52 characters and a project at most 56.

With nothing declared, the copy is the code and deploys nothing. With a pair declared, the copy also carries the
release and infrastructure workflows that publish that site, and its own `orchestrator.config.ts` names the project,
the domain and the state account. The copy then needs one secret of its own, `REPLICATOR_STATE_TOKEN`, the
API token of the account named by `stateAccountId`.

## The release flow

A release of your repository is a tag that starts with `v`. By default, pushing the tag starts `replicas.yml`, and
each job in it does the same five steps for its replica:

1. Check out the tag with its history and tags.
2. Export the tag for the target's owner. The export reads the committed tree, never your working folder, so the
   same tag and owner give the same bytes.
3. Hold the copy to the leak gate and run the checks the copy carries (lint, types, tests).
4. Write the release notes from the commit subjects since the previous tag.
5. Publish: one commit, whose subject is `release <tag>` and whose last line names the tag, and the tag itself.

A job that finds the tag already in the target does nothing, so a re-run, a retry and a double trigger are safe.

If your own release workflow checks a release before anything is published, or creates its tags with the
workflow's own token (a tag made that way starts no workflow), set `standard.values.replicasOnTag` to `false`.
The file then has no tag trigger, and your release workflow starts it once the release is verified.

### A dry run first

Dispatch `replicas.yml` by hand with the tag and `dry_run` set to `true`:

```sh
gh workflow run replicas.yml -f tag=v1.2.3 -f dry_run=true
```

It exports, runs the gate and the checks, writes the notes and prints the commit it would make. It pushes
nothing, and the token it uses can only read. Do this before the first real release of a new replica, and again
after any change to the manifest.

## The GitHub App

A push made with a workflow's own token does not start workflows in the target. A chain needs the push to start
the replica's own pipeline, so the push is made with the token of a GitHub App that you own. The App is installed
on the one target repository. On each run the job mints a token for that repository alone, which expires within
the hour, and hands it to the publish step through the environment, never as an argument.

The App holds four permissions on that repository: Contents (read and write), Metadata (read), Workflows (read and
write) and Actions (read and write). [GitHub Apps](github-apps.md) says why each one is needed, how to read what an
installation grants, how to fix a missing permission and how to rotate the key.

You can set it up from a phone, with no pasted secret and no downloaded key:

```sh
hq setup app link --host <id> --purpose replicator --repository acme/partner-starter
```

The command prints a link. Open it on your phone, approve the App on GitHub and install it on the one
repository. GitHub returns you to a page that shows a sealed text, which only your host can open. Hand that text
back:

```sh
hq setup app accept --host <id> --purpose replicator --repository acme/partner-starter < sealed.txt
```

The engine stores `replicatorAppId` and `replicatorAppPrivateKey`, then checks the App by minting a token the way
the workflow will. [Setting up a GitHub App from a phone](hosts.md#set-up-a-github-app-from-a-phone) walks
through it, and the [seal link](hosts.md#store-a-secret-from-a-phone) stores any other value you need to.

The workflow reads the App from your repository's own stage, opened with `REPLICATOR_STATE_TOKEN`, so store the two
values there as well, each on standard input:

```sh
hq infra secrets set replicatorAppId --config orchestrator.config.ts --stage production
hq infra secrets set replicatorAppPrivateKey --config orchestrator.config.ts --stage production
```

Until both are stored, the publish is skipped with a notice and your release is unaffected. `hq doctor --dir . --stage
production` says whether they are there; it reads names, never values.

## The gate

Before anything is pushed, `hq replicator check` reads the finished copy and refuses it if it carries something
that should not leave. A finding names the rule, the file and the line, never the text it matched, so a failing log
does not print a credential or a name.

In plain words, the gate refuses:

- **Your names.** Every organisation, repository, domain, host, account and login that your own files hold. They
  are read from your repository each time, so a new host or a new repository is covered with nothing to edit. A
  name is found whatever its case, and with its dots written as dashes, underscores, spaces or nothing.
- **Credentials.** The shape of a token or a private key from the common providers, a password written into a
  URL, and a long random value given to a name that holds a key, a token or a secret. A plain sample, such as a
  mask of `x`, is let through so a doc can show what a token looks like.
- **Files that are not text.** A file with a binary body is refused unless the manifest lists it with the hash it
  was reviewed with. The gate reads what a binary file holds all the same, and the members of an archive.
- **Pointers to nothing.** A page that links to a file, or names a path in backticks, must point at something the
  copy carries.
- **Stories.** A ticket or review id, a decision dated and credited to a person, and an account of how something
  once broke. A public page says what is true.

The gate does not find a name split over two lines, reversed or enciphered. A person reading the release
candidate is the last check, which is why the dry run exists.

`--target-owner` lifts the rules that match the target owner's own name, for a copy published under the same
organisation. `values` of the entry reach the gate as `--allow-value`, one literal each, for that target only.
[The command line](cli.md#replicator) lists every flag.

## A copy that has copies

A copy of hq carries the same mechanism, so a copy can publish copies of its own. Its owner writes one block in
its `orchestrator.config.ts`, with the starter manifest `replicas/example.json` that came with it:

```ts
replicas: [
  {
    name: "example",
    repository: "owner/name",
    manifest: "replicas/example.json",
    mode: "push",
  },
],
```

and runs `hq standard sync --write`. The chain is then a link per repository:

```text
your repository ──release tag──▶ replica A ──its own release──▶ replica B ──▶ ...
```

Each link exports from its own committed tree, with its own names, and holds its own gate. A copy of a copy names
neither you nor the repository your copy came from, in a file, a commit or the release notes, and the notes keep
the public scopes only. The first copy's identity in the files that are carried is rewritten to the next owner's.

## The loop guard

A replica is never published to the repository it came from, or the chain would run in a circle.

- The job refuses a target that is the repository it runs in.
- Each copy carries `.replica/source.json`, which holds the release tag, the date and the hash of the manifest, and
  no repository name. A job refuses a target that this file shows to be its own source.
- A target that already holds the tag as anything but a release this repository published is refused. The source
  holds every tag it gave its copies, so a copy cannot publish them back.
- A target that holds the tag as a release this repository published is left alone.

`hq doctor --dir .` also reports an entry that names the repository itself.

## Limits

- **Replicas are experimental.** The mechanism is covered by tests, including a test that runs a source, a copy that
  declares a replica and a copy of that on invented repositories. It has not yet run on real accounts as a chain
  of three, so the `replicas` block and the `hq replicator` verbs may change in a minor release
  ([Stability](stability.md)).
- **One replica, one target.** Each entry publishes to one repository, and each App is installed on one. A second
  target is a second entry, a second App and a second job.
- **The gate checks for what it can recognise.** It is strict about names and shapes it derives from your files,
  and it cannot know a secret that is in no file and has no recognisable shape. Keep the manifest's `exclude` list
  current, and read the dry run.
- **A copy is one commit per release.** The history of your repository does not travel, and nor do commit
  messages beyond the subjects that make the notes.
- **A release replaces the target's files.** Each release makes the target's tree equal to the copy, on top of the
  history the target already has. A file added to the target by hand is removed by the next release, except the
  changelog, which keeps its earlier sections. Keep your own work in another repository, or use `branch` mode and
  merge each `upgrade/<tag>` yourself.
- **The App is yours to keep.** Its key rotates when you rotate it, and a workflow cannot publish while the key is
  missing. [GitHub Apps](github-apps.md#rotate-a-key) has the steps.

[Known limits](known-limits.md) lists the limits of the rest of the project.
