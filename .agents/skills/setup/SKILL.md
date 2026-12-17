---
name: setup
description: Use when there is no .hq/factory.yml yet, or no host. Takes a team from nothing to a running host, a fleet file and a first pod, with every approval before anything is created.
---

# Set up a host and a fleet

The checklist. What each step means is in [docs/agent-setup.md](../../../docs/agent-setup.md)
(the same steps, explained) and [docs/quickstart.md](../../../docs/quickstart.md); the host
file is [docs/hosts.md](../../../docs/hosts.md).

## Rules

1. Never ask the person to paste a secret into the conversation, and never print one.
   Credentials go through one link: the person types them into a page that seals them in their
   browser, and pastes the sealed text back. Sealed text (it starts with `v1.`) is not a secret and
   may be pasted. Say which names are missing, never what they hold.
2. Nothing is created in a cloud until the person has approved the preview (step 8). Every
   approval comes before `host up`.
3. Ask once, all at once (step 1).
4. Stop on a refusal. It names its fix: apply that fix, or ask. Do not work around it and do
   not edit a generated file to make it pass.
5. Put the new files on a branch and say which. Commit nothing to a default branch.

## One resumable command

`pnpm hq bootstrap --host <host id>` does steps 2, 3, 7 and the preview of step 8 in order and
remembers where it stopped (`.orchestrator/bootstrap/<host id>.json`). Give it the flags of `init host` and
`init fleet` once and it writes the files; run it again after each thing a person does. It stops at
the credentials only a person can give (it lists names and who acts, never a value), then at the preview's
digest: the person's yes is `--approve <digest>` for exactly that preview. The host itself is made by the
owner's own run (step 9), never from here. When a board is set up (`docs/board.md`), post the missing names
as ONE task for the owner and stop; the next run starts where this one ended.

## With only a phone, or in a sandbox that is thrown away

The engine then runs in this HQ's workflow, never where the agent is, and the person types
each value into a page that seals it in their browser. The whole order is in
[docs/agent-setup.md](../../../docs/agent-setup.md#with-only-a-phone); in short:

1. Push this HQ to GitHub with the host file and its workflow (`pnpm hq init workflow --host <id>`
   writes it, pinned), and have the person add the one Actions secret, `REPLICATOR_STATE_TOKEN`.
2. Run the workflow with `secrets-inbox-open`. Its summary has one link with a field for each
   missing credential. The person fills them in, taps Seal and Copy, and pastes the sealed text
   to you; run `secrets-inbox-accept` with it as `sealed`.
3. Run `setup-github-app` with `app_purpose` `signin`; the person approves the App from the
   link, and the sealed code the page shows goes into the same action as `sealed`.
4. `secrets-rotate` with `GATEWAY_BROKER_SECRET`, `host-plan` for the preview and the
   person's yes, then `host-up`.

A run that shows "Waiting for review" (`host-down`, `resources-destroy`, `tailnet-cleanup`,
`secrets-rotate`, when the repository has the `host-destructive` environment) is waiting for the
person: tell them to approve it in GitHub, and do not dispatch it again.

Start a run through GitHub's API when you can. When you cannot, give the person the link to
the workflow's page and the values to choose under **Run workflow**.

## Steps

1. Ask, in one message: the kind of host (a server they already run, one AWS account, or the
   reference host), the DNS zone, a contact address, the repositories that get a container,
   and who may hold a pod (logins, or one organisation).
2. Write the host file. The flags each profile takes are in `pnpm hq init host --help`.

   ```sh
   pnpm hq init host --profile own-server --id <host id> --zone <zone> --address <ip> --email <contact> --gateway
   pnpm hq init host --profile aws --id <host id> --zone <zone> --region <region> --hosted-zone <zone id> --email <contact> --gateway
   pnpm hq init host --profile hetzner --id <host id> --zone <zone> --account <account id> --gateway
   ```

   Then do what the command prints.

3. Ask the engine what is missing. It exits `1` while a required credential is not stored;
   run it again after each group. It is the checklist for steps 4 and 5.

   ```sh
   pnpm hq setup plan --host <host id>
   ```

4. Store the credentials from a private file. The person fills it in with their editor; do
   not read it back. Ask them to delete it when the import exits `0`.

   ```sh
   umask 077 && : > ./<host id>.env
   pnpm hq secrets import --host <host id> --env-file ./<host id>.env --dry-run
   pnpm hq secrets import --host <host id> --env-file ./<host id>.env
   pnpm hq secrets set <NAME> --host <host id> < <file>
   pnpm hq secrets list --host <host id>
   ```

   `secrets set` stores one value from standard input (a key file). `secrets list` prints
   names only. `pnpm hq secrets schema --host <host id>` prints the same names as a
   varlock `.env.schema`, every one `@sensitive`: keep it beside the repository so
   `varlock scan` can fail a change that carries a credential's value. Never put a value in it.

5. Create the sign-in. The first command needs one approval in the person's browser.

   ```sh
   pnpm hq setup github-app --host <host id> --org <organisation>
   pnpm hq secrets rotate GATEWAY_BROKER_SECRET --host <host id> --yes
   ```

6. Give each repository that gets a container a dev-container file, on a branch of that
   repository ([docs/devcontainer.md](../../../docs/devcontainer.md)).

   ```sh
   pnpm hq init devcontainer --dir ../<name> --name <name> --port web=<port>:public:/
   ```

7. Write the fleet file here. It also lays down this HQ's rules file and skills. Use
   `--org <organisation>` in place of `--users`, and `--workspace <owner/name>` for a
   repository that is only a shared clone. Then check it with `validate` (offline until the
   branches of step 6 are merged).

   ```sh
   pnpm hq init fleet --host <host id> --repo <owner/name> --repo <owner/name> --users <login>,<login>
   pnpm hq validate .hq/factory.yml --host <host id> --offline
   ```

8. Preview, then ask. Summarise what it would create, where, and under which public names.
   Do not continue without a clear yes.

   ```sh
   pnpm hq plan host <host id>
   ```

9. Bring the host up, then read its logs and report anything they flag. The images come first: the HQ
   needs its repository on GitHub (step 12 of [docs/agent-setup.md](../../../docs/agent-setup.md#9-bring-the-host-up))
   and one run of its `Images` workflow.

   ```sh
   pnpm hq host up --host <host id> --fleet .hq/factory.yml
   pnpm hq host diagnostics --host <host id>
   pnpm hq host outputs --host <host id>
   ```

   `host outputs` prints the host's recorded outputs as JSON (never decrypted), which is what to read
   when a later step needs the host's address.

10. Give the first person their pod. The first command prints the pod's card: its public
    name, its address and how to connect.

    ```sh
    pnpm hq container provision --host <host id> --user <login> --repo .hq/factory.yml
    ```

11. Hand over, in this order: the address of the app and of the pod, how to connect, which
    files were added on which branches, which secret names are stored and where, and how to
    remove everything again (`container teardown`, then the last command below).

## Later

```sh
pnpm hq host converge --host <host id> --fleet .hq/factory.yml
pnpm hq host trust --host <host id>
pnpm hq host down --host <host id> --dry-run
```

`host converge` applies a changed host file. `host trust` records the host's new ssh key
after a rebuild. `host down` removes the host and refuses to run without `--yes`; read the dry run with the person first, and add `--yes` only when they agree.
