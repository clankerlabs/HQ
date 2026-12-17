---
title: Set it up with your agent
description: One prompt, and your coding agent sets up your HQ and its first host. The same steps, written for the agent and readable by you.
---

# Set it up with your agent

Paste this into the coding agent you already use, in the folder where your projects are
cloned:

```text
Set up HQ for my projects. Fetch https://hqrepo.com/setup.md and follow it step by
step. Ask me only for the decisions and approvals it marks. Never ask me to paste a secret into
this chat.
```

The agent makes you an **HQ**: your own repository, made from a copy of hq and cloned next to your projects ([what that is](hq.md), and [beside your agent framework](frameworks.md)). It holds the fleet file and your host's files and runs the
orchestrator, so everything is in one place and a new release is one merge. Your own repository stays as it
is, apart from the files it needs for a container, which go on a branch.

The rest of this page is what the agent follows. It is plain enough to read
yourself, and each step is a command, so you can run any of them by hand.

## Rules for the agent

1. **Never ask the user to paste a secret into the conversation, and never print one.** Credentials go
   through one link: the user types them into a page that seals them in their browser, and pastes the
   sealed text back (step 5). Sealed text, which starts with `v1.`, is not a secret and may be pasted. Say
   which names are missing, never what they hold.
2. **Nothing is created in a cloud until the user has approved the preview** (step 8). Everything before
   it only writes files or reads.
3. **Ask once, all at once.** Collect every decision in step 3 in a single message.
4. **Stop on a refusal.** The engine refuses with a message that names the fix. Apply that fix, or ask
   the user. Do not work around it, and do not edit a generated file to make it pass.
5. **Commit nothing to the default branch of the user's own repositories.** Put their new files on a branch
   and say which. The HQ is new: its files are committed on its own `main`.

## What the model sees

You are the model. A value never reaches you, by design, and no verb you run prints one.

| You can learn                                                                                       | You cannot learn                                                    |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| The names a host reads, and whether each is stored (`hq setup plan`, `hq secrets list`)             | A stored value, or any part, hash or length of one                  |
| How old each stored value is, and which verb stored it (`hq secrets list --stale <days>`, `--json`) | The sealed text's contents: it is ciphertext only the host can open |
| What the sealed text stored: names and byte counts (`stored <NAME> (<n> bytes)`)                    | A token another person created, after it was shown to them once     |

A value is stored through a verb that reads it on standard input or from a private file, and the verb prints
the name back. "Age" is the time the value was stored. A value stored before the engine kept that record
reads `unknown age`, which is not the same as stale. `hq secrets list --stale 90 --strict` exits `1` when a
value is older than 90 days, so a scheduled check can ask for a new one through the same link as step 5.
Which verbs can touch a value, and in what way, is a table the maintainers' tests hold.

## With only a phone

The steps below assume a terminal the user can reach. When the user has only a phone, or the agent runs in a
sandbox that is thrown away, the same steps hold with three changes. Ask which case this is before step 2 if
it is not obvious.

**The HQ goes to GitHub first.** Do step 12 straight after step 2: the user creates an empty private
repository in GitHub's site or app, and the agent pushes the HQ to it. A sandbox that cannot push to that
repository cannot go further: say so, and ask the user to give the agent access to it.

**The engine runs in the HQ's workflow, not in the sandbox.** The sandbox holds no credential and keeps no
state. So the host's state is a bucket, never a folder (offer `hetzner` or `aws` in step 3, or name a bucket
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

## 1. Check the machine

```sh
node --version     # 22 or newer
git --version
corepack --version # ships with node; it supplies the package manager
```

Anything else the engine needs (an `ssh` client, for a server the user already runs) is reported by the
verb that needs it.

## 2. Make the HQ

Ask the user where the HQ's repository should go: a new folder, by default `hq` next to the repository the
agent is in. It must not exist yet, or be empty. This is the one question before step 3. Look first at what
it will take (this changes nothing), then make it:

```sh
git ls-remote https://github.com/clankerlabs/hq.git HEAD
git clone https://github.com/clankerlabs/hq.git <repository folder>
git -C <repository folder> remote rename origin upstream
(cd <repository folder> && corepack pnpm install --frozen-lockfile)
```

The clone brings the engine, the sources of the pod images and these docs. Its `main` is the latest
release, and `upstream` is where later releases come from.

Check that this copy knows the verbs this page uses; if the count is `0`, bring it up to date with
`git -C <repository folder> pull --ff-only upstream main`:

```sh
(cd <repository folder> && pnpm hq setup --help | grep -c "setup github-app")
```

From here on, work in that folder, and `hq` means `pnpm hq` run there (the verbs read
`.hq/hosts/` and `.hq/factory.yml` from the repository you run in; `FACTORY_ROOT=<folder>` names the repository when you run from elsewhere). The name
`orchestrator` on the public package registry is a different program: never install it.

## 3. Ask the user (one message)

Read the repository first, so the questions are short: how it starts (a dev server command and its
port), whether it needs a database, and which other repositories belong to the same project. Then ask:

| Decision                   | What to offer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Where the machine runs** | Offer these in this order, because each one needs more accounts than the last, and say what is proven for each. `own-server`: a server the user already has, on any cloud (its address, the ssh user, which must be root or have passwordless `sudo`); no cloud account is needed, the state stays in a folder on this machine, and the user creates one wildcard DNS record. It uses `compute.provider: existing-host`, which is experimental and tested under mocks only (`hq validate` says so). `aws`: a new server in a cloud account the user already has (region, hosted zone id); tested under mocks only. `hetzner`: a new server with web traffic through an outbound tunnel (an edge account id); it needs the server cloud, the edge account and the private network, and it is the only kind that has run live from end to end, so recommend it to a user who has those accounts or is willing to make them. |
| **The domain**             | The DNS zone the names will live under, for example `example.com`. For `own-server`, the user creates one wildcard record. For the others the engine does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **An email address**       | For the certificates the host obtains itself (`own-server` and `aws`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Which repositories**     | Each as `owner/name`. One becomes the default. A repository without a dev-container file is still included as a shared clone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Who may use it**         | GitHub logins, or a GitHub organisation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **A host id**              | Default `dev-host`. Lowercase letters, digits and dashes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## 4. Write the host file

There is one command that does the file work of steps 4 to 8 in order and remembers where it stopped, so a
new session or another agent carries on from the same place: `hq bootstrap --host <host id>`, with the flags
of `init host` and `init fleet` the first time. It writes the host file (step 4), lists the credentials of
steps 5 and 6 that only a person can give (names and who acts, never a value), writes and checks the fleet
file (step 7; each repository's dev-container file is still written on its own branch), shows the host's plan
with a digest, and waits for `hq bootstrap --host <host id> --approve <digest>` from the person who read
exactly that plan (step 8). It stores no credential and creates no App: steps 5 and 6 are still done by hand,
and it never creates the host: step 9 is the owner's own run. The steps below are the same work one command
at a time, and either way the rules above hold.

```sh
hq init host --profile own-server --id <host id> --zone <zone> --address <address> --email <email> --gateway
hq init host --profile aws --id <host id> --zone <zone> --region <region> --hosted-zone <zone id> --email <email> --gateway
hq init host --profile hetzner --id <host id> --zone <zone> --account <edge account id> --gateway
```

Run the one that matches the choice in step 3. `--gateway` adds the sign-in service every public name
needs; leave it out only for a host nobody will sign in to. The verb checks the file against the schema
before it writes `.hq/hosts/<host id>.yml`, never overwrites, and prints what is left. Do those things in the
order it prints them; steps 5 and 6 below are the usual ones.

## 5. Store the credentials

Ask the engine what is still missing, instead of working it out:

```sh
hq setup plan --host <host id>
```

It reads the host file and the names the store holds (never a value), then lists every credential the host
needs that is not stored yet, grouped by who acts: what the engine does itself, what takes one approval in
the user's browser (step 6), what belongs on the user's server, and what the user creates in a vendor's own
console, each with the permissions to give and no more. It exits `1` while a required one is missing. Run it
again after each group; it is the checklist.

If the host keeps its state in the user's edge account, the engine cannot read the store until
`REPLICATOR_STATE_TOKEN` (the token the plan names for that account) is in the environment. That is the first
console token to get; the plan says so when it cannot read the store.

For a server the user already runs, the engine logs in with a key pair of its own:

```sh
ssh-keygen -t ed25519 -N "" -f orchestrator-key
hq secrets set hostSshPrivateKey --host <host id> < orchestrator-key
hq secrets set hostSshPublicKey --host <host id> < orchestrator-key.pub
```

**Action for the user:** add `orchestrator-key.pub` to `authorized_keys` of the login user on the server (the
agent cannot, unless the user says it already has access). Then delete both key files from the working
folder.

For every other credential in the plan's last group there is one way in, the same on a phone and on a
computer: a link.

```sh
hq secrets inbox open --host <host id> --missing
```

(From a workflow, the action `secrets-inbox-open` makes the same link.) It prints one link with a field for
every missing credential and the permissions to give each. **Action for the user:** open the link, type each
value, tap Seal, tap Copy, and paste the sealed text into this conversation. The page seals in the browser
and sends nothing. The sealed text is ciphertext that opens only with the host's one-time key, so it is safe
to paste.

Store what the user pasted: `hq secrets inbox accept --host <host id>` with the sealed text on standard input,
or the workflow action `secrets-inbox-accept` with it as `sealed`. It prints `stored <NAME> (<n> bytes)` for
each name and never a value. Run `hq setup plan` again to confirm nothing is missing. Never ask for the values
themselves in the chat.

## 6. Create the sign-in

People sign in with GitHub. One command creates the App the host uses for that, with a single approval in
the user's browser, and stores its credentials. A second mints the key each pod's capability is signed
with.

```sh
hq setup github-app --host <host id> --org <organisation>   # omit --org for a personal account
hq secrets rotate GATEWAY_BROKER_SECRET --host <host id> --yes
```

**Approval for the user:** open the link it prints in a browser on this machine and confirm. With no browser
on this machine, `hq setup github-app --host <host id> --link` prints a link the user opens anywhere, a phone
included; the page it leads to shows a sealed code, and `--sealed` takes that text on standard input.
Then ask the user to install the App on every repository in the fleet; the verb prints the link.

## 7. Write the repository files

In each repository that gets a container, on a branch (`--dir` is that repository's checkout, for example
`../<repo name>`):

```sh
hq init devcontainer --dir ../<repo name> --name <repo name> --port web=<port>:public:/ [--postgres] [--image <image>]
```

`--port` is `label=number[:public][:health path]`. Use the port and health path found in step 3. Ask the
user which image their own build produces if it is not obvious; the default is the engine's base image.

In the HQ's repository:

```sh
hq init fleet --host <host id> --repo <owner/name> --repo <owner/name> --users <login>,<login>
```

Use `--org <organisation>` instead of `--users` when access follows a GitHub organisation, and
`--workspace <owner/name>` for a repository that should only be a shared clone.

Check the result, offline first because the dev-container files are read from GitHub at the ref the fleet
names, and the branch is not pushed yet:

```sh
hq validate --host <host id> --offline
```

Tell the user to merge the branches. Once they have, run it again without `--offline`.

## 8. Preview, then ask

```sh
hq validate --host <host id>
hq plan host <host id>
```

`plan host` changes nothing. Summarise it for the user in a few lines: what it would create, where, and
which public names it would answer on. **Approval for the user:** do not continue without a clear yes.

## 9. Bring the host up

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
hq host up --host <host id> --fleet .hq/factory.yml
```

When the names are the user's to write (`dns.provider: manual`, always for `own-server`), `host up` ends by
printing the exact record, for example `*.dev.example.com  A  203.0.113.10`. Give it to the user to create at
their DNS host; the first pod's checks wait for the names to resolve, so create it before step 10.

## 10. The first pod and the check

```sh
hq container provision --host <host id> --user <login> --repo .hq/factory.yml
hq host diagnostics --host <host id>
```

The first prints the pod's card: its public name, its address and how to connect. Give it to the user.
The second reads the proxy, the sign-in service and the host's own log: report anything it flags.

The public names answer only behind the sign-in, and the sign-in page is the web app. A host serves it
itself when its spec says `gateway.app.serve: host` (it needs a gateway image release that carries the
app, and `hq host converge` refuses with a message when it does not). Otherwise the app is
published as a static site; [the quickstart](quickstart.md) step 4 has it.

## 11. Hand over

Tell the user, in this order: the address of the app and of their pod, how to connect from a terminal and
from a phone, which files were added and on which branches, which secret names are stored and where (the
host's own store, on this machine for a `local` state, which they should back up), and the commands to
remove everything again (`hq container teardown`, `hq host down`).

When more than one person or machine will run the verbs, move the state to a bucket
([host specs](hosts.md), "state") and the workflow in [the quickstart](quickstart.md) takes over from
the commands above.

## 12. Give the HQ a home of its own

Skip this if step 9 already did it. The images and the host's workflow live in the HQ's repository, so that
needs a remote on GitHub. Ask the user to create an empty one (no README), then:

```sh
git remote add origin <the new repository's address>
git push -u origin main
```

Keep `upstream`: it is where later releases come from. To take one in, fetch `upstream` and merge it, run
`pnpm install --frozen-lockfile`, refresh the files the orchestrator owns with
`pnpm hq standard sync --write`, and check with `pnpm hq standard check`. The files you
changed merge like any others.
