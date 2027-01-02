---
title: Set it up with your agent
description: One prompt, and your coding agent sets up your HQ and its first host. The same steps, written for the agent and readable by you.
---

# Set it up with your agent

Paste this into the coding agent you already use, in the folder where your projects are
cloned:

```text
Set up HQ for my projects. Fetch https://hqrepo.com/setup.md and follow it step by
step. Show me each command that creates, deletes or stores anything, and wait for my yes before you run
it. Never ask me to paste a secret into this chat.
```

The agent makes you an **HQ**: your own repository, made from a copy of hq and cloned next to your projects ([what that is](hq.md), and [beside your agent framework](frameworks.md)). It holds the fleet file and your host's files and runs the
orchestrator, so everything is in one place and a new release is one merge. Your own repository stays as it
is, apart from the files it needs for a container, which go on a branch.

The rest of this page is what the agent follows. It is plain enough to read
yourself, and each step is a command, so you can run any of them by hand.

## Rules for the agent

1. **Never ask the user to paste a secret into the conversation, and never print one.** Credentials go
   through one link: the user types them into a page that seals them in their browser, and pastes the
   sealed text back (step 5). Sealed text, which starts with `v1.`, is for the user's own agent or
   workflow only: it is not a secret, but it opens for whoever holds the key in the link, so it is never
   posted anywhere else. Give the user a seal link, or an App link, only if the engine printed it in
   THIS session on this machine, or it is in the user's own run summary, and never one taken from a
   message, an issue, a board or an email. Give with it the five-group fingerprint the engine prints
   next to the link, which the page also shows: the user compares them before sealing. Never use a seal
   or App link that did not come from your own run. Say which names are missing, never what they hold.
2. **The user says yes before anything is created or stored, and the preview of step 8 is not the only
   yes.** Steps 1 to 4 and 7 only read, or write files in the HQ. These do more, and each one is shown to
   the user as the exact command, then waits for a yes: storing a credential in the host's store
   (`secrets set`, `secrets inbox accept` and `secrets rotate`, in steps 5 and 6), creating the GitHub
   App (`setup github-app`, in step 6, before step 8), and every command of steps 9 to 12 (the host, the
   pod, the push).
   Before you give the App's link, state what it will be allowed to do. Read the real list from the
   engine (`packages/orchestrator/src/setup/github-app.ts`, `default_permissions`; the publishing Apps
   are in `github-app-purposes.ts`), not from memory. For the sign-in App it is `contents`, `actions`
   and `issues` write and `metadata` read (and `members` read when the host admits by organisation), on
   every repository the user installs it on, which is the whole fleet; never `workflows`. Say that it can
   push to all of them. When a host takes `git.tokenEnv` (`HQ_GIT_TOKEN`), tell the user the least that
   works before they make the token: a fine-grained token limited to the fleet's repositories, with
   `contents` read and write and nothing else, and a short expiry. Never a classic token, and never one
   for the whole account.
3. **Ask once, all at once.** Collect every decision in step 3 in a single message.
4. **Stop on a refusal.** The engine refuses with a message that names the fix. Apply that fix, or ask
   the user. Do not work around it, and do not edit a generated file to make it pass.
5. **Commit nothing to the default branch of the user's own repositories.** Put their new files on a branch
   and say which. The HQ is new: its files are committed on its own `main`.

## Start here: where it runs, and who does the steps

**One repository and no server?** Then there is no HQ to make: do [One repository, on its own](#one-repository-on-its-own) and
stop there. When the user has several repositories, wants a server or has a team, go on here. The four steps in order are
[From one repository to your team](growing.md).

Ask this before any step, in one message, unless the user's request already answers it. The answer decides which
steps apply, so do not begin one until it is given. Whoever does them, the rules above hold: no secret in the
conversation, and a yes before anything is created.

> Where do you want HQ to run?
>
> 1. **Here**, in the environment I am in now. It is the quickest and creates nothing in a cloud. A sandbox is
>    rebuilt for each session by a script your HQ carries; your own machine keeps it.
> 2. **On GitHub, in a cloud you control.** Your HQ lives in a private GitHub repository, and its workflow makes
>    the machine in your own cloud account. It lasts, and it needs that cloud account.
>
> And who does the steps: **I do**, **you do** by hand, a **Claude on your computer** does, or the **Claude app on
> your phone** does.

Most users start with 1 to see it work and go to 2 later. The HQ keeps its files, so nothing is done twice
([step 12](#12-give-the-hq-a-home-of-its-own)). Offer 2 again whenever the user asks how to run it for a team.

| They chose                                               | Follow                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1, here                                                  | `pnpm hq where` says what this place can run. `docker`: [On this machine](#on-this-machine). `in-place`, an agent's cloud sandbox (Claude Code on the web, Codex cloud): [Sandboxes without containers](sandboxes.md), do [Several repositories, in this sandbox](#several-repositories-in-this-sandbox), then stop |
| 2, and the user by hand, or a Claude on their computer   | The numbered steps below, run on the user's computer. Step 12 pushes the HQ to GitHub, and [the quickstart](quickstart.md) is the same path for a person who writes the files and runs each command                                                                                                                 |
| 2, and the Claude app on a phone, or a throwaway sandbox | [With only a phone](#with-only-a-phone): the engine runs in the HQ's GitHub workflow, and each secret is typed into a page that seals it                                                                                                                                                                            |

## One repository, on its own

For a user with one repository who works with an agent in a cloud sandbox. It creates nothing in a cloud, needs no account besides
GitHub, and writes one script that sets up later sessions.

```sh
curl -fsSL https://hqrepo.com/install.sh | sh
cd <the repository>
hq setup repo
```

The installer gets one release from GitHub and checks that it is the commit the site was published with. Where `hq` is not found, its
last line gives the whole path to write. Where the sandbox does not
reach hqrepo.com, fetch the same file from
`https://raw.githubusercontent.com/clankerlabs/hq/main/apps/hqrepo/install.sh`. The last command writes nothing: show the
user what it found and the files it would write, and wait for a yes. Then:

```sh
hq setup repo --write
bash .devcontainer/sandbox-setup.sh        # sets this sandbox up now; needs root
```

Read the dev-container file it wrote against the repository, and correct what it guessed wrong (the port, a database it does not use). Commit the files on a branch and say which, or ask
the user for a yes to `hq setup repo --pull-request --write` in place of the first `--write`: it opens them as one pull request in
their own repository. Never open one in a repository that is not the user's. Once the files are on the default branch, Claude Code sessions of that
repository alone (not project threads) start set up; any other cloud session needs [one setup line](growing.md#1-one-repository)
in its environment. If the report names
secrets, tell the user which variables to set in the environment, by name. End with what the next step would be, once, and only that:
several repositories in one session ([From one repository to your team](growing.md)).

## Several repositories, in this sandbox

For a user with several repositories who works with an agent in a cloud sandbox. It creates no server. Make the HQ first
([step 2](#2-make-the-hq)), then, in its folder:

```sh
pnpm hq setup fleet --repo <owner/name> --repo <owner/name> --users <login>
```

It writes nothing: show the user the fleet file it prints, and wait for a yes. Then:

```sh
pnpm hq setup fleet --repo <owner/name> --repo <owner/name> --users <login> --write
bash .hq/sandbox-setup.sh        # sets this sandbox up now; needs root
```

`--write` writes the fleet file, clones what is missing next to the HQ, links the repositories' skills and renders the one
script that sets a sandbox up for all of them ([Sandboxes without containers](sandboxes.md)). The sandbox is thrown away,
so give the HQ a home before the session ends ([step 12](#12-give-the-hq-a-home-of-its-own)): the next session starts from
that repository. `hq status` says what is left. If the script leaves a repository for later because of a secret, tell the user which variable to set in
the environment, by name.

## What the model sees

You are the model. A value never reaches you, by design, and no verb you run prints one.

| You can learn                                                                                       | You cannot learn                                                    |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| The names a host reads, and whether each is stored (`hq setup plan`, `hq secrets list`)             | A stored value, or any part or hash of one                          |
| How old each stored value is, and which verb stored it (`hq secrets list --stale <days>`, `--json`) | The sealed text's contents: it is ciphertext only the host can open |
| What the sealed text stored: names and byte counts (`stored <NAME> (<n> bytes)`)                    | A token another person created, after it was shown to them once     |

A value is stored through a verb that reads it on standard input or from a private file, and the verb prints
the name back. "Age" is the time the value was stored. A value stored before the engine kept that record
reads `unknown age`, which is not the same as stale. `hq secrets list --stale 90 --strict` exits `1` when a
value is older than 90 days, so a scheduled check can ask for a new one through the same link as step 5.
Which verbs can touch a value, and in what way, is a table the maintainers' tests hold.

## With only a phone

The steps below assume a terminal the user can reach. When the user has only a phone, or the agent runs in a
sandbox that is thrown away, the same steps hold with three changes.

**The HQ goes to GitHub first.** Do step 12 straight after step 2: the user creates an empty private
repository in GitHub's site or app, and the agent pushes the HQ to it. A sandbox that cannot push to that
repository cannot go further: say so, and ask the user to give the agent access to it.

**The engine runs in the HQ's workflow, not in the sandbox.** The sandbox holds no credential and keeps no
state. One exception: when the sandbox itself has Docker Engine and its compose plugin, a `docker` host runs
in the sandbox, with its state in a folder there ([on this machine](#on-this-machine)). That state ends with the
sandbox, so write its host file with `--state ephemeral` and export anything worth keeping ([State](state.md)). Otherwise,
the host's state is a bucket, never a folder (offer `hetzner` or `aws` in step 3, or name a bucket
under `state:` for a server the user already runs: [host specs](hosts.md)), and after step 4 the agent writes
the workflow of [the quickstart, step 3](quickstart.md#3-the-workflow--one-job-that-calls-the-reusable-workflow)
with `pnpm hq init workflow --host <host id>` in the HQ's repository: it lands as `orchestrator.yml` in `.github/workflows`,
both pins the release the engine checkout runs. Push it with the host file. Then the user adds ONE secret to the repository,
at `https://github.com/<owner>/<hq>/settings/secrets/actions/new`: `REPLICATOR_STATE_TOKEN`, the API token of
the account that holds the state. It is typed into GitHub's own form and nowhere else.

**Every step that reads the store or creates something is a run of that workflow.** Start it through
GitHub's API if the agent can; if not, give the user the link
`https://github.com/<owner>/<hq>/actions/workflows/orchestrator.yml` and the exact values to choose under
**Run workflow**. The result is in the run's summary: read it, or ask the user to copy it.

| Step               | In place of                 | Run the workflow with                                                                                                                                                                                                                                     |
| ------------------ | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5, the credentials | `setup plan`, then the link | `secrets-inbox-open`. Its summary lists what is missing, with the permissions to give, and one seal link. The user taps it, types each value, taps Seal and Copy, and pastes the sealed text here. Then `secrets-inbox-accept` with that text as `sealed` |
| 6, the sign-in     | `setup github-app`          | `setup-github-app` with `app_purpose` `signin`. The user taps the link in the summary and approves the App. The page shows a sealed code: run the same action again with it as `sealed`, then give the user the install link from the summary             |
| 6, the broker key  | `secrets rotate`            | `secrets-rotate` with `secret_name` `GATEWAY_BROKER_SECRET`                                                                                                                                                                                               |
| 8, the preview     | `plan host`                 | `host-plan`. Summarise its summary for the user and wait for a clear yes                                                                                                                                                                                  |
| 9, the host        | `host up`                   | `host-up`                                                                                                                                                                                                                                                 |
| 10, the first pod  | `container provision`       | `provision` (it makes the pod of the person who starts the run)                                                                                                                                                                                           |

Steps 1 to 4 and 7 only write files, so they run in the sandbox as written; `hq validate --offline` checks
them there. The key pair of step 5 is for a server the user already runs and needs a terminal on that server:
with only a phone, choose a shape where the engine creates the server.

## On this machine

When the user only wants to see it work, one command does all of this section, with no HQ and no questions. Say first
that it builds an image (10 to 15 minutes and 15 GB of disk, the first time) and starts containers on this machine, and wait for a yes:

```sh
hq try                       # a sample repository, or name a public one: hq try <owner>/<name>
hq try <owner>/<name> --setup "<command>" --run "<command>" --serves <port>
hq try shell
hq try down --yes            # removes the containers with their files: ask before it
```

Every flag is in [`try`](cli.md#try). The rest of this section is for an HQ the user keeps.

The user may want to try it on the machine you run on, before any server exists. When that machine is Linux with
Docker Engine and its compose plugin, the host can be the machine itself: the profile `docker`. It needs no
server, no DNS zone, no ssh key, no registry, no image workflow and no token. The engine builds the images on the
machine, publishes its reverse proxy on `127.0.0.1` only and answers every name under `localhost`, so nobody on
another device reaches it. Each step below says what changes for it.

It is **experimental**, and only one path has run from end to end, in a coding agent's cloud sandbox: one
container of a public repository, from its dev-container file, on a host file written without `--gateway`, so
nobody signs in and no credential of any kind is needed. The container runs what its `Procfile.dev` lists (step 7). A host on this machine with the `gateway:` block (people sign in
with the GitHub App at `http://app.localhost`) is covered by tests only. Say this to the user when you offer it,
and say that everyone given a container runs code on this machine ([trust](byoc.md#a-host-on-your-own-machine), [what
it does not do yet](known-limits.md#a-host-on-this-machine)). Moving it to a server later is a second host file
([moving a host](moving-hosts.md)).

**Pods on a host with no gateway get their git token from the platform.** A host with no `gateway:` block (a
host that is the sandbox or the CI runner the engine runs in, `transport.provider: local`) has no broker to hand pods a short-lived token. Its host
file names the variable the token is in, never the token:

```yaml
git:
  tokenEnv: HQ_GIT_TOKEN
```

The user sets that variable through the platform's own secret mechanism: the sandbox's environment secrets,
or the CI's secrets. Never ask for the token in the conversation, and never print the variable. `provision`
reads it, hands it to each pod as a read-only file, and stops with a message naming the variable when it is
unset. A host with a gateway takes no `git` block: its pods get a token from the broker on every git
operation. [Host specs](hosts.md#git-optional) has the details.

**A sandbox that reaches the internet through a proxy needs no setting of the engine's.** On a host that is the
machine the engine runs on, the engine passes on the proxy and the certificate authority it runs with
(`HTTPS_PROXY`, `NO_PROXY`, the CA file `SSL_CERT_FILE` names): `host images` builds through them and each pod
trusts the CA. A proxy on the sandbox's loopback is reached from a build over the machine's own network; a pod
reaches it at `host.docker.internal`, so the proxy must also listen on Docker's bridge. The Docker client's own
`proxies` setting (`~/.docker/config.json`) is the one to leave out: it puts the loopback proxy into every
container, the reverse proxy included, which then cannot reach its own backends and answers 502. The next section is the
step that needs both. [Host specs](hosts.md#egress-optional) has the details.

**A host that is the sandbox keeps a state that ends with it.** In step 3, write its host file with
`--state ephemeral` (the default where `CI` is set): the state lives in the sandbox's runtime folder and goes
when the sandbox goes. To keep it, the user makes a key where the state should go next (`pnpm hq state key
--out <file>` prints its recipient, `age1…`, which is not a secret), and the agent runs `pnpm hq state export
--host <id> --recipient age1… --out <file>` before the end and hands the file over. Only the user's key opens
it. On the next machine, `pnpm hq state import` takes the key from a file or, in a sandbox or a workflow, from
a variable the platform's secrets set (`--identity-env <NAME>`): [State](state.md).

## Prove a dev-container change here

A change to a repository's `.devcontainer/devcontainer.json` is known to work when a container starts from it.
When the machine you run on has Docker Engine and its compose plugin, the same steps as above prove it before
the push, in a scratch HQ with a `docker` host of its own (no gateway, `--state ephemeral`): write the host
file there, `host images`, `host up`, `container provision --repo <the file>`, a command inside it with
`container shell`, `host diagnostics`, and then `container purge` and `host down --yes`, whatever the result
(the script does this also after an error or a stop by SIGINT, SIGTERM or SIGHUP). The provision itself checks the
routes, the hooks and that the health path answers HTTP 200; the diagnostics are read and shown as information,
not judged. The script refuses to start, and removes nothing, when a `traefik` container, a `traefik-public`
network or an answer on port 80 shows that a host already runs on the machine.

It was run end to end in a coding agent's cloud sandbox on a small change (a port). Two things a sandbox adds.
A proxy that listens on the sandbox's loopback only must be relayed to the Docker bridge for the length of the
run: the script opens a listener on the bridge's address at the proxy's port (it prints it) that any container of the
machine can use, and closes it at the end. And the verbs must run with a copy of the Docker client settings that has no `proxies` entry (see above);
the user's own file is not touched. The first run builds images of a few gigabytes (about four minutes); a
later one reuses them. Ask before the first. Without Docker (a Codex cloud task has none) say that the change is
not proved, and stop: do not install an engine. The proof does not cover sign-in, other people, a private
repository or the real host's network.

## 1. Check the machine

```sh
node --version     # 22 or newer
git --version
corepack --version # ships with node; it supplies the package manager
```

Anything else the engine needs (an `ssh` client, for a server the user already runs) is reported by the
verb that needs it. For a host on this machine, also check the container engine; both must answer as the user who
runs the verbs:

```sh
docker version         # 28 or newer
docker compose version
```

## 2. Make the HQ

Ask the user where the HQ's repository should go: a new folder, by default `hq` next to the repository the
agent is in. It must not exist yet, or be empty. This is the one question before step 3. Look first at what
it will take (this changes nothing), then make it:

```sh
TAG=$(git ls-remote --tags --refs --sort=-v:refname https://github.com/clankerlabs/hq.git | sed 's|.*refs/tags/||' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1)
echo "$TAG"
git clone --branch "$TAG" https://github.com/clankerlabs/hq.git <repository folder>
git -C <repository folder> switch -c main
git -C <repository folder> remote rename origin upstream
(cd <repository folder> && corepack pnpm install --frozen-lockfile)
git -C <repository folder> rev-parse HEAD
curl -fsS https://hqrepo.com/release.json
```

The clone is the newest release tag of the public repository, never a moving `main`. The `grep` keeps only
tags shaped `vX.Y.Z`: a float tag such as `v6` is not a release. Compare the commit the clone printed with the
`commit` field of `release.json` (and `TAG` with its `tag` field). It lists the commit of the public copy at
that tag and the SHA-256 of this page and of the two sealing pages. If the file is missing, or the commit
differs, stop and tell the user: do not install or run anything from that clone. Do not fall back to `main`.

The clone brings the engine, the sources of the pod images and these docs. Its `main` is that release, and
`upstream` is where later releases come from.

Check that this copy knows the verbs this page uses. If the count is `0`, stop and tell the user: this release
is older than the page, and the fix is a newer release tag, never `main`:

```sh
(cd <repository folder> && pnpm hq setup --help | grep -c "setup github-app")
```

From here on, work in that folder. The commands below are written `pnpm hq <verb>`, and in prose `hq` means `pnpm hq` run there (the verbs read
`.hq/hosts/` and `.hq/factory.yml` from the repository you run in; `FACTORY_ROOT=<folder>` names the repository when you run from elsewhere). The name
`orchestrator` and the unscoped `hq` on the public package registry belong to other publishers: never install either.

## 3. Ask the user (one message)

Read the repository first, so the questions are short: how it starts (a dev server command and its
port), whether it needs a database, and which other repositories belong to the same project. Then ask:

| Decision                   | What to offer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Where the machine runs** | Offer these in this order, because each one needs more accounts than the last, and say what is proven for each. `docker`: the machine you run on (Linux with Docker Engine), no account and no server, experimental, and nobody else reaches it ([above](#on-this-machine)). `ssh`: a server the user already has, on any cloud (its address, the ssh user, which must be root or have passwordless `sudo`); no cloud account is needed, the state stays in a folder on this machine, and the user creates one wildcard DNS record. When a Terraform folder in their repositories declares the server, leave `--address` out: HQ finds the folder and reads the address from its output. It uses `machine.provider: existing`, which is experimental (`hq validate` says so): it has been rehearsed from end to end on a virtual machine, with no real sign-in yet. `aws`: a new server in a cloud account the user already has (region, hosted zone id); tested under mocks only. `hetzner`: a new server with web traffic through an outbound tunnel (an edge account id); it needs the server cloud, the edge account and the private network, and it is the only kind that has run live from end to end, so recommend it to a user who has those accounts or is willing to make them. |
| **The domain**             | The DNS zone the names will live under, for example `example.com`. For `ssh`, the user creates one wildcard record. For the others the engine does. Not asked for `docker`: its names are under `localhost`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **An email address**       | For the certificates the host obtains itself (`ssh` and `aws`). Not asked for `docker`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Which repositories**     | Each as `owner/name`. One becomes the default. A dev-container file they have is used as it is. A repository without one is still included as a shared clone. For `docker`, one public repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Who may use it**         | GitHub logins, or a GitHub organisation. For `docker`, the user's own login.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **A host id**              | Default `dev-host`. Lowercase letters, digits and dashes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## 4. Write the host file

There is one command that does the file work of steps 4 to 8 in order and remembers where it stopped, so a
new session or another agent carries on from the same place: `hq setup host --host <host id>`, with the flags
of `init host` and `init fleet` the first time. It writes the host file (step 4), lists the credentials of
steps 5 and 6 that only a person can give (names and who acts, never a value), writes and checks the fleet
file (step 7; each repository's dev-container file is still written on its own branch), shows the host's plan
with a digest, and waits for `hq setup host --host <host id> --approve <digest>` from the person who read
exactly that plan (step 8). It stores no credential and creates no App: steps 5 and 6 are still done by hand,
and it never creates the host: step 9 is the owner's own run. The steps below are the same work one command
at a time, and either way the rules above hold.

```sh
pnpm hq init host --profile docker
pnpm hq init host --profile ssh --id <host id> --zone <zone> --address <address> --email <email> --gateway --managers <login>
pnpm hq init host --profile aws --id <host id> --zone <zone> --region <region> --state-bucket <a bucket name nobody else has> --hosted-zone <zone id> --email <email> --gateway --managers <login>
pnpm hq init host --profile hetzner --id <host id> --zone <zone> --account <edge account id> --gateway --managers <login>
```

Run the one that matches the choice in step 3. `--gateway` adds the sign-in service every public name
needs; leave it out only for a host nobody will sign in to. The verb checks the file against the schema
before it writes `.hq/hosts/<host id>.yml`, never overwrites, and prints what is left. Do those things in the
order it prints them; steps 5 and 6 below are the usual ones.

`docker` takes no zone, address or email; add `--port <port>` when port 80 of the loopback is taken. Leave
out `--gateway` for the path that has run (no sign-in, one container of a public repository): the verb then prints
`host images`, `host up` and `container provision`, and nothing to approve. Add it only when the user wants to try
the sign-in, which has not run end to end on this machine; its steps begin with the GitHub App.

## 5. Store the credentials

Ask the engine what is still missing, instead of working it out:

```sh
pnpm hq setup plan --host <host id>
```

It reads the host file and the names the store holds (never a value), then lists every credential the host
needs that is not stored yet, grouped by who acts: what the engine does itself, what takes one approval in
the user's browser (step 6), what belongs on the user's server, and what the user creates in a vendor's own
console, each with the permissions to give and no more. It exits `1` while a required one is missing. Run it
again after each group; it is the checklist.

If the host keeps its state in the user's edge account, the engine cannot read the store until
`REPLICATOR_STATE_TOKEN` (the token the plan names for that account) is in the environment. That is the first
console token to get; the plan says so when it cannot read the store.

On this machine there is no key pair, no console token and no link to fill in. Without `--gateway` the
plan says nothing is needed. With it, the plan lists two things: the GitHub App (step 6) and the broker key the
engine mints. Go on to step 6 or 7.

For a server the user already runs, the engine logs in with a key pair of its own:

```sh
(
  set -e
  KEYDIR=$(mktemp -d)
  trap 'rm -rf "$KEYDIR"' EXIT
  ssh-keygen -t ed25519 -N "" -f "$KEYDIR/orchestrator-key"
  pnpm hq secrets set hostSshPrivateKey --host <host id> < "$KEYDIR/orchestrator-key"
  pnpm hq secrets set hostSshPublicKey --host <host id> < "$KEYDIR/orchestrator-key.pub"
  cat "$KEYDIR/orchestrator-key.pub"
)
```

The key pair is made in a new private folder outside the repository, both halves go straight into the host's
store, and the folder is deleted when the block ends, even when a command fails. Never write the private key
into the HQ's folder or any repository, and never print it. Show the user the command first (rule 2).

**Action for the user:** add the public key line the block printed (it is not a secret) to `authorized_keys`
of the login user on the server (the agent cannot, unless the user says it already has access).

For every other credential in the plan's last group there is one way in, the same on a phone and on a
computer: a link.

```sh
pnpm hq secrets inbox open --host <host id> --missing
```

(From a workflow, the action `secrets-inbox-open` makes the same link.) It prints one link with a field for
every missing credential and the permissions to give each. **Action for the user:** open the link, type each
value, tap Seal, tap Copy, and paste the sealed text into this conversation. The page seals in the browser
and sends nothing. Check first that the link is the one this session printed and that the fingerprint
the page shows is the one the engine printed next to it (rule 1). The sealed text is ciphertext that
opens only with the host's one-time key, and it goes to this agent only.

Store what the user pasted: `hq secrets inbox accept --host <host id>` with the sealed text on standard input,
or the workflow action `secrets-inbox-accept` with it as `sealed`. It prints `stored <NAME> (<n> bytes)` for
each name and never a value. Run `hq setup plan` again to confirm nothing is missing. Never ask for the values
themselves in the chat.

## 6. Create the sign-in

People sign in with GitHub. One command, run twice, creates the App the host uses for that, with a single
approval in the user's browser on any device: the first run prints the link, the second (`--sealed`) stores
the App's credentials. A third command mints the key each pod's capability is signed
with.

```sh
pnpm hq setup github-app --host <host id> --org <organisation>   # omit --org for a personal account
pnpm hq setup github-app --host <host id> --sealed < sealed.txt   # the sealed code the page showed
pnpm hq secrets rotate GATEWAY_BROKER_SECRET --host <host id> --yes
```

**Approval for the user:** give the user the link it prints. They open it on any device (a phone will do; this
machine needs no browser) and approve the App on GitHub. The page then shows a sealed code: the user hands
that text back, and `hq setup github-app --host <host id> --sealed` takes it on standard input. The sealed
text goes to this agent only; the bare code would be a secret, which is why the page never shows one.
The link must be the one this session printed, and the user compares the fingerprint on the page with the
one the engine printed. Then ask the user to
install the App on every repository in the fleet; the verb prints the link.

On this machine, skip this step when the host file has no `gateway:` block.

## 7. Write the repository files

In each repository that gets a container, on a branch (`--dir` is that repository's checkout, for example
`../<repo name>`):

```sh
pnpm hq init devcontainer --dir ../<repo name> --name <repo name> --port web=<port>:public:/ [--postgres] [--image <image>]
```

`--port` is `label=number[:public][:health path]`. Use the port and health path found in step 3. Ask the
user which image their own build produces if it is not obvious; the default is the engine's base image.
The container starts what `Procfile.dev` at the repository's root lists (`web: <command>`, one line per process),
and the default port's health path must answer HTTP 200 once it is up, or the provision fails. If the repository
has none, write one on the same branch with the dev server of step 3, listening on that port on every address
(`0.0.0.0`), or name another file under `customizations.orchestrator.procfile`.

In the HQ's repository:

```sh
pnpm hq init fleet --host <host id> --repo <owner/name> --repo <owner/name> --users <login>,<login>
```

Use `--org <organisation>` instead of `--users` when access follows a GitHub organisation, and
`--workspace <owner/name>` for a repository that should only be a shared clone.

Check the result, offline first because the dev-container files are read from GitHub at the ref the fleet
names, and the branch is not pushed yet:

```sh
pnpm hq validate --host <host id> --offline
```

Tell the user to merge the branches. Once they have, run it again without `--offline`.

On this machine, for the path that has run, there is no fleet file: the container is one repository's, made from
its dev-container file, and the repository must be public. Write the file with the image the host builds for itself
(step 9 builds it):

```sh
pnpm hq init devcontainer --dir ../<repo name> --name <repo name> --port web=<port>:public:/ --image localhost/hq/factory-base:6
```

Then add to it, under `customizations.orchestrator.repo`, the repository's `url` (its `https` address on GitHub) and
its `defaultBranch` when that is not `main`. The container clones that branch and runs what its `Procfile.dev`
lists, and the default port's health path must answer HTTP 200, or the provision fails. A `Procfile.dev` on the
user's own branch is not seen until it is merged. When the default branch has
none, add an `onCreateCommand` that writes it into the clone, with the dev server of step 3 on the port, on every
address:

```jsonc
"onCreateCommand": "printf 'web: <dev server command>\\n' > Procfile.dev",
```

Check it against the host:

```sh
pnpm hq validate ../<repo name>/.devcontainer/devcontainer.json --host <host id>
```

## 8. Preview, then ask

```sh
pnpm hq validate --host <host id>
pnpm hq plan host <host id>
```

`plan host` changes nothing. Summarise it for the user in a few lines: what it would create, where, and
which public names it would answer on. On this machine nothing is created in a cloud: say that the next steps
build images of a few gigabytes on this machine, start containers on it and take port 80 (or `--port`) of its
loopback, and ask the same way. **Approval for the user:** do not continue without a clear yes.

## 9. Bring the host up

On this machine, skip the rest of this step: there is no `Images` workflow, no registry and no record. The engine
builds the images here (the base image, and the gateway's with a `gateway:` block), which takes a few minutes the
first time (under three in the recorded run), then starts the host. Without a fleet file, leave out
`--fleet`:

```sh
pnpm hq host images --host <host id>
pnpm hq host up --host <host id>
```

The host pulls two images, `factory-base` and `factory-gateway`, which nobody publishes: the HQ builds them with
its own `Images` workflow, which a copy of hq carries ready to run
([build your images first](quickstart.md#build-your-images-first)). The workflow runs in the HQ's repository on
GitHub, so before the first `host up`:

1. If the HQ has no repository on GitHub yet, do [step 12](#12-give-the-hq-a-home-of-its-own) now.
2. Ask the user to run the **Images** workflow once from the default branch, at
   `https://github.com/<owner>/<hq>/actions/workflows/images.yml` (it needs no secret of its own), and wait for it
   to finish.
3. Check that the host spec's `image.namespace` names the registry it pushed to, `ghcr.io/<owner>`.

```sh
pnpm hq host up --host <host id> --fleet .hq/factory.yml
```

When the names are the user's to write (`dns.provider: manual`, always for `ssh`), `host up` ends by
printing the exact record, for example `*.dev.example.com  A  203.0.113.10`. Give it to the user to create at
their DNS host; the first pod's checks wait for the names to resolve, so create it before step 10.

## 10. The first pod and the check

```sh
pnpm hq container provision --host <host id> --user <login> --repo .hq/factory.yml
pnpm hq host diagnostics --host <host id>
```

The first prints the pod's card: its public name, its address and how to connect. Give it to the user.
The second reads the proxy, the sign-in service and the host's own log: report anything it flags.

On this machine, the path that has run makes the container from the dev-container file of step 7 and opens a
shell in its clone. The card names the container's address under `localhost`; open it on this machine only:

```sh
pnpm hq container provision --host <host id> --user <login> --repo ../<repo name>/.devcontainer/devcontainer.json
pnpm hq container shell --host <host id> --user <login> --repo ../<repo name>/.devcontainer/devcontainer.json
pnpm hq host diagnostics --host <host id>
```

The public names answer only behind the sign-in, and the sign-in page is the web app. A host serves it
itself when its spec says `gateway.app.serve: host` (it needs a gateway image release that carries the
app, and `hq host converge` refuses with a message when it does not). Otherwise the app is
published as a static site; [the quickstart](quickstart.md) step 4 has it.

## 11. Hand over

Tell the user, in this order: the address of the app and of their pod, how to connect from a terminal and
from a phone, which files were added and on which branches, which secret names are stored and where (the
host's own store, on this machine for a `file` state, which they should back up), and the commands to
remove everything again (`hq container teardown`, `hq host down`).

On this machine, the address is under `localhost` and works on this machine only, the shell is
`hq container shell`, the state and the stored names are in the user's config folder, and removing it all is
`hq container teardown` with the flags of `provision`, then `hq host down --host <host id> --yes`. Say that the
host stops when the machine sleeps.

When more than one person or machine will run the verbs, move the state to a bucket
([host specs](hosts.md), "state") and the workflow in [the quickstart](quickstart.md) takes over from
the commands above.

## 12. Give the HQ a home of its own

Skip this if step 9 already did it. The images and the host's workflow live in the HQ's repository, so that
needs a remote on GitHub. On this machine nothing needs it yet; offer it so the HQ is not lost with the machine. Ask the user to create an empty **private** one (no README): the HQ holds the host's files and its workflow, and it is never pushed to a public repository. Show the push to the user and wait for a yes, then:

```sh
git remote add origin <the new repository's address>
git push -u origin main
```

Keep `upstream`: it is where later releases come from. To take one in, find the newest `vX.Y.Z` tag the way
step 2 does, run `git fetch upstream --tags` and merge that tag (`git merge <tag>`), never `upstream/main`, then
compare `git rev-parse <tag>` with the `commit` of `https://hqrepo.com/release.json` and stop if they differ. Run
`pnpm install --frozen-lockfile`, refresh the files the orchestrator owns with
`pnpm hq standard sync --write`, and check with `pnpm hq standard check`. The files you
changed merge like any others.
