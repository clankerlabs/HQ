---
name: setup
description: Use when there is no .hq/factory.yml yet, or no host. Takes a team from nothing to a running host, a fleet file and a first pod, with every approval before anything is created.
---

# Set up a host and a fleet

The checklist. Each step is explained in [docs/agent-setup.md](../../../docs/agent-setup.md) and
[docs/quickstart.md](../../../docs/quickstart.md); the host file in [docs/hosts.md](../../../docs/hosts.md).

## Rules

1. Never ask the person to paste a secret into the conversation, and never print one. Credentials go
   through one link: the person types them into a page that seals them in their browser and pastes the
   sealed text back (it starts with `v1.` and is not a secret). Say which names are missing, never what they hold.
2. Nothing is created in a cloud until the person has approved the preview (step 8). Every
   approval comes before `host up`.
3. Ask once, all at once (step 1). Stop on a refusal and apply the fix it names; never edit a generated file.
4. Put the new files on a branch and say which. Commit nothing to a default branch.
5. Begin a message about a step with `step <n> of 11: <what it is>`; end it with the one thing you need from the person.
6. One repository, no server: `hq setup repo`, and stop there. Several: `pnpm hq setup fleet`. A server: below. A teammate: `pnpm hq team add <login>`. `pnpm hq status` says the step and the next one ([docs/growing.md](../../../docs/growing.md)).

## One resumable command

`pnpm hq setup host --profile <name> --host <host id>` does steps 2, 3, 7 and the preview of step 8 in order, and remembers
where (`.orchestrator/bootstrap/<host id>.json`). Give it the flags of `init host` and `init fleet` once; run it again after
each thing a person does. It stops at the credentials a person gives (names, never a value), then at the preview's digest:
the person's yes is `--approve <digest>` for exactly that preview. The host itself is made by the owner's own run (step 9).
When a board is set up (`docs/board.md`), post the missing names as ONE task for the owner and stop.

## With only a phone, or in a sandbox that is thrown away

The engine then runs in this HQ's workflow, never where the agent is, and the person types each value into a
page that seals it in their browser. (A sandbox with Docker Engine and compose runs a `docker` host itself, below,
with `--state ephemeral`.) The whole order is in [docs/agent-setup.md](../../../docs/agent-setup.md#with-only-a-phone); in short:

1. Push this HQ to GitHub with the host file and its workflow (`pnpm hq init workflow --host <id>`
   writes it, pinned), and have the person add the one Actions secret, `REPLICATOR_STATE_TOKEN`.
2. Run the workflow with `secrets-inbox-open`: its summary has one link with a field for each missing
   credential. The person fills them in, taps Seal and Copy and pastes the sealed text to you; run
   `secrets-inbox-accept` with it as `sealed`.
3. Run `setup-github-app` with `app_purpose` `signin`; the person approves the App from the link, and the
   sealed code the page shows goes into the same action as `sealed`.
4. `secrets-rotate` with `GATEWAY_BROKER_SECRET`, `host-plan` and the person's yes, then `host-up`.

A run that shows "Waiting for review" (`host-down`, `resources-destroy`, `tailnet-cleanup`,
`secrets-rotate`, with the `host-destructive` environment) waits for the person: tell them to
approve it in GitHub, and do not dispatch it again. Start a run through GitHub's API when you can;
else give the person the workflow's link and the values to choose under **Run workflow**.

## On this machine (`docker`, experimental)

When the machine you run on is Linux with Docker Engine and its compose plugin (`docker version`,
`docker compose version`), it can be the host: no server, no zone, no ssh key, no token, no `Images`
workflow, and names under `localhost` that only it reaches. One path has run end to end, in a coding
agent's cloud sandbox: one container of a public repository, on a host file written without
`--gateway`, so nobody signs in; with `--gateway` it is covered by tests only. Say both when you
offer it, and that everyone given a container runs code on this machine (docs/byoc.md, "A host on
your own machine"; docs/known-limits.md, "A host on this machine").

```sh
pnpm hq init host --profile docker
pnpm hq init devcontainer --dir ../<name> --name <name> --port web=<port>:public:/ --image localhost/hq/factory-base:6
pnpm hq validate ../<name>/.devcontainer/devcontainer.json --host local
pnpm hq plan host local
pnpm hq host images --host local
pnpm hq host up --host local
pnpm hq container provision --host local --user <login> --repo ../<name>/.devcontainer/devcontainer.json
pnpm hq container shell --host local --user <login> --repo ../<name>/.devcontainer/devcontainer.json
```

In the dev-container file, set `customizations.orchestrator.repo.url` (the public repository) and
`defaultBranch` when it is not `main`. The container clones that branch and runs what its
`Procfile.dev` lists; the default port's health path must answer HTTP 200, or the provision fails.
With no `Procfile.dev` there, add `"onCreateCommand": "printf 'web: <dev server command>\\n' > Procfile.dev"`,
the server on `0.0.0.0`. Ask before `host images` and `host up`: they build images of a few gigabytes
and take port 80 of the loopback (`--port` on `init host` when it is taken). Remove it with
`container teardown` (the same flags), then `host down --host local --yes`.

## Where, and who does the steps

Ask first, in one message, unless the request already says (wording:
[docs/agent-setup.md](../../../docs/agent-setup.md#start-here-where-it-runs-and-who-does-the-steps)): **where should it run**, here in
this environment or on GitHub in a cloud they control, and **who does the steps**: you, they by hand, a Claude on their computer, or the
Claude app on a phone. Then:

- **Here**: `pnpm --silent hq where --json` (changes nothing; [`where`](../../../docs/cli.md#where)), read `recommendation`: `docker` is the
  `docker` profile of step 2; `in-place` is `pnpm hq sandbox setup` and [docs/sandboxes.md](../../../docs/sandboxes.md), none of the
  steps below (`--platform <name>` lists the hosts and secrets to set on the environment first); `none` means a server, and step 1
  asks for it. Tell the person what `notes` says: the proxy and CA, hosts to allow (`pnpm hq egress hosts --host <host id>`), a lost home.
- **GitHub**: the Steps below, then the runbook's step 12; from a phone or a throwaway sandbox, "With only a phone", above.

## Steps

1. Ask, in one message: what they hand HQ (this machine, `docker`; a server they run, `ssh`; one AWS account,
   `aws`; or the reference host, `hetzner`), the DNS zone (not for `docker`), a contact address, the repositories that get a container, and who may hold a
   pod (logins, or one organisation). `pnpm hq profiles` says what each needs.
2. Write the host file (flags: `pnpm hq init host --help`); for `docker`, follow the section above.

   ```sh
   pnpm hq init host --profile ssh --id <host id> --zone <zone> --address <ip> --email <contact> --gateway --managers <login>
   pnpm hq init host --profile ssh --id <host id> --zone <zone> --terraform <folder> --email <contact> --gateway --managers <login>   # the server is in a Terraform folder of theirs
   pnpm hq init host --profile aws --id <host id> --zone <zone> --region <region> --state-bucket <a bucket name nobody else has> --hosted-zone <zone id> --email <contact> --gateway --managers <login>
   pnpm hq init host --profile hetzner --id <host id> --zone <zone> --account <account id> --gateway --managers <login>
   ```

   `--managers`: the login of whoever sets up the team's connectors; ask, never guess. Do what it prints (`pnpm --silent hq
profiles --json` lists every profile) and check this machine and the accounts: `pnpm hq doctor --host <host id>` (exit
   `1` while a required line fails). Say each `missing` or `failed` line with its fix; never guess a cause.

3. Ask the engine what is missing (exit `1` while a required credential is not stored; run it
   again after each group). It is the checklist for steps 4 and 5.

   ```sh
   pnpm hq setup plan --host <host id>
   ```

4. Store the credentials through the one link of `pnpm hq secrets inbox open --host <host id> --missing` (rule 1; `secrets
inbox accept` takes the sealed text). A person at a terminal of their own can fill in a private file instead: never read it back.

   ```sh
   umask 077 && : > ./<host id>.env
   pnpm hq secrets import --host <host id> --env-file ./<host id>.env --dry-run
   pnpm hq secrets import --host <host id> --env-file ./<host id>.env
   pnpm hq secrets set <NAME> --host <host id> < <file>
   pnpm hq secrets list --host <host id>   # `secrets remove <NAME>` deletes one that is no longer used
   ```

   `secrets set` stores one value from standard input (a key file); `secrets list` prints names
   only. `pnpm hq secrets schema --host <host id>` prints them as a varlock `.env.schema` (every
   one `@sensitive`): keep it beside the repository so `varlock scan` fails a change that carries a value.

5. Create the sign-in. The first command prints a link: the person opens it on any device (a phone
   will do) and approves the App. The page shows a sealed code; they hand it back and `--sealed`
   takes it on standard input.

   ```sh
   pnpm hq setup github-app --host <host id> --org <organisation>
   pnpm hq setup github-app --host <host id> --sealed < sealed.txt
   pnpm hq secrets rotate GATEWAY_BROKER_SECRET --host <host id> --yes
   ```

6. Give each repository that gets a container a dev-container file, on a branch of it
   ([docs/devcontainer.md](../../../docs/devcontainer.md)).

   ```sh
   pnpm hq init devcontainer --dir ../<name> --name <name> --port web=<port>:public:/
   ```

7. Write the fleet file here (it also lays down this HQ's rules file and skills). `--org
<organisation>` replaces `--users`; `--workspace <owner/name>` is a repository that is only a
   shared clone. Check it with `validate` (offline until the branches of step 6 are merged).

   ```sh
   pnpm hq init fleet --host <host id> --repo <owner/name> --repo <owner/name> --users <login>,<login>
   pnpm hq validate .hq/factory.yml --host <host id> --offline
   ```

8. Preview, then ask. Summarise what it would create, where, under which public names, and what
   its machine may cost in a month. Do not continue without a clear yes.

   ```sh
   pnpm hq plan host <host id>
   pnpm hq host cost --host <host id>
   ```

   `host cost` prints the worst case from the hourly rates under `budget` in the host file, times 730
   hours. The engine holds no price list: when the person wants a ceiling, ask them for the rates and
   the most they will pay in a month (`budget.monthlyUsd`); never guess a price. A host over its budget
   is refused before anything is created.

9. Bring the host up, then read its logs and report anything they flag. The images come first: the HQ's
   repository on GitHub and one run of its `Images` workflow ([docs/agent-setup.md](../../../docs/agent-setup.md#9-bring-the-host-up)).

   ```sh
   pnpm hq host up --host <host id> --fleet .hq/factory.yml
   pnpm hq host diagnostics --host <host id>
   pnpm hq host outputs --host <host id>   # the host's recorded outputs as JSON, never decrypted: its address
   ```

10. Give the first person their pod. The first command prints the pod's card: its public
    name, its address and how to connect.

    ```sh
    pnpm hq container provision --host <host id> --user <login> --repo .hq/factory.yml
    ```

11. Hand over: the address of the app and of the pod, how to connect, which files were added on which
    branches, which secret names are stored and where, and how to remove it all (`container teardown`,
    then the last command below). Offer `sync.sleep` ([pods that sleep](../../../docs/fleet.md#pods-that-sleep)), so that a pod nobody used for an hour stops until its owner is back, and `pnpm hq infra previews` for previews left behind.

## Later

```sh
pnpm hq host converge --host <host id> --fleet .hq/factory.yml   # applies a changed host file
pnpm hq host trust --host <host id>                              # records the host's new ssh key after a rebuild
pnpm hq host down --host <host id> --dry-run                     # removes it; needs --yes: read the dry run with the person first
```
