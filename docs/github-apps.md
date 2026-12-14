# GitHub Apps for release workflows

A release workflow sometimes has to write to a repository that the workflow's own token cannot reach: push a
published copy to another repository, or move a release tag in a way a branch rule allows only to one named
actor. It does this with a GitHub App. The App belongs to you, is installed on one repository, and the workflow
mints a short token from it for that one repository on each run.

There is one App per purpose, and each purpose holds the fewest permissions it needs. The `replicator` App is the
one that [Replicas](replicas.md) publishes with.

## The two Apps

| Purpose      | Installed on                                                 | Permission | Access | Why                                                                                                    |
| ------------ | ------------------------------------------------------------ | ---------- | ------ | ------------------------------------------------------------------------------------------------------ |
| `replicator` | The one repository a replica (a published copy) is pushed to | Contents   | write  | Pushes the copy and its release tag.                                                                   |
| `replicator` | the same repository                                          | Metadata   | read   | Reads the repository. GitHub grants it to every App, and it is listed so nothing is hidden.            |
| `replicator` | the same repository                                          | Workflows  | write  | The copy holds `.github/workflows` files. GitHub refuses a push that adds or changes one without this. |
| `replicator` | the same repository                                          | Actions    | write  | Dispatches and re-runs the replica's own workflows after the push.                                     |
| `release`    | The one repository whose release tags it moves               | Contents   | write  | Creates and moves the release tags.                                                                    |
| `release`    | the same repository                                          | Metadata   | read   | Reads the repository (always granted).                                                                 |

The `release` App has no Workflows and no Actions on purpose. It moves tags through GitHub's API and never
writes a file or starts a run, so it holds Contents and Metadata and nothing else.

Every permission is a repository permission. An App has no organisation permission, no account permission, no
event and no webhook, and it is not public. The setup page lists these before you approve, and refuses a
description that asks for an event, a webhook, a public App or more than a short list of read or write
permissions.

## Create an App from a phone

You need no pasted secret and no downloaded key. GitHub hands the key straight to the engine, sealed so that a
person never holds it.

1. Ask for the link, from a terminal (or run the host workflow with the action `setup-github-app`):

   ```sh
   hq setup app link --host <id> --purpose replicator --repository <owner/name>
   ```

   It prints `app setup link:` and the permissions the App will ask for. The link opens the project's setup page
   pre-filled. If the App is already stored and works, it prints `app verified:` instead.

2. Open the link on your phone. The page lists the App's name, the one repository and every permission with its
   access. Tap Continue, approve the App on GitHub, then install it on the one repository.
3. GitHub returns you to the page. It shows a sealed text (it starts with `v1.`). The one-time code behind it is
   single use, and only the host can open the sealed text.
4. Hand the sealed text back. On a terminal:

   ```sh
   hq setup app accept --host <id> --purpose replicator --repository <owner/name> < sealed.txt
   ```

   In the host workflow, run `setup-github-app` again with the same inputs and the text as `sealed`. The engine
   stores `replicatorAppId` and `replicatorAppPrivateKey`, then checks the App (see below).

[Setting up a GitHub App from a phone](hosts.md#set-up-a-github-app-from-a-phone) has the same walk-through and
says why the code is taken sealed. If you need to store some other value, for a key you rotate, the
[seal page](hosts.md#store-a-secret-from-a-phone) does it in your browser.

## What the check proves

`link` and `accept` finish by checking the App the way a release workflow uses it. The engine signs as the App,
finds its installation on the repository, and mints a token for that one repository with exactly the purpose's
permissions. The token must carry exactly those permissions, with no other and no higher access, and it must be
able to read the repository. The token is masked, revoked straight away and never printed.

Every run prints the permissions it expects, so you can compare them with the table above:

```text
app permissions: contents: write, metadata: read, workflows: write, actions: write (on <owner/name> only; docs/github-apps.md)
```

A check that fails prints `app not verified:` or `app install needed:` with one reason:

| Reason                  | What it means                                                                                    | What to do                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `key_rejected`          | GitHub does not know the stored id and key as a pair                                             | Run `link` again: it makes a new App and its key replaces it                    |
| `not_installed`         | The App is not installed on the repository                                                       | Open the install link it prints and install it on that one repository           |
| `permission_missing`    | The installation lacks a permission, or holds it at a lower access                               | Accept the App's updated permissions (next section)                             |
| `scope_wider`           | The token covers another repository, or carries a permission or access the purpose does not hold | Reduce the App's permissions to the table, or install it on one repository only |
| `repository_unreadable` | The token could not read the repository                                                          | Check the installation covers that repository                                   |
| `github_error`          | GitHub answered with an error                                                                    | Run it again; read the status it names                                          |

## Read what an installation grants

On GitHub, open the account that owns the installation: Settings, then Applications (for a person), or the
organisation's Settings, then GitHub Apps, then Installed GitHub Apps. Choose Configure on the App. The page
lists the permissions this installation holds and the repositories it covers. When the App asks for more than the
installation holds, a banner says the App is requesting updated permissions.

From the command line, `hq setup app link` does the same check without opening a browser, and says which
permission is short.

## Fix `permission_missing`

This happens when an App's permissions grew after it was installed. For example, an App made before the
`replicator` purpose held Workflows and Actions holds Contents alone. GitHub keeps an installation at the
permissions it was approved with until an owner of the account accepts the new ones.

1. Make sure the App itself asks for the whole set. On GitHub, open the App's settings, then Permissions and
   events, then Repository permissions, and set Contents, Workflows and Actions to read and write, and Metadata to
   read only. Save the changes. (An App made with `hq setup app link` already asks for them.)
2. An owner of the account that installed the App opens the installation page (the check prints the address as
   `app install link:`), chooses Review request, and accepts the new permissions.
3. Run `hq setup app link --host <id> --purpose <purpose> --repository <owner/name>` again. It prints
   `app verified:` once the installation holds every permission.

The message names the permission and the access that is short, for example `workflows: write`.

## Stored names

| Purpose      | App id value      | Private key value         |
| ------------ | ----------------- | ------------------------- |
| `replicator` | `replicatorAppId` | `replicatorAppPrivateKey` |
| `release`    | `releaseAppId`    | `releaseAppPrivateKey`    |

The workflow that uses the App reads these two values with the state token and has no repository secret of
its own. `hq setup app` stores them in the host's store. A workflow in a repository with its own stage reads them
from that stage's store, so store the two values there too when the workflow runs from that repository
(`orchestrator infra secrets set <name> --config orchestrator.config.ts --stage <stage>`, the value on stdin).

Beside the two values, `hq setup app` keeps one record per App, `<purpose>AppIntent` (`replicatorAppIntent`,
`releaseAppIntent`; `signinAppIntent` for the host's own sign-in App). It holds no secret: the App's id, slug and
page, and a fingerprint of its key's public half. It is written before the code is exchanged and before the key is
stored, so a run that stops partway is finished by the next `link` or `accept` when the key is stored, and named
once (with the App's page, for you to delete it) when the key was lost, instead of a second App being made.

## Rotate a key

An App can hold more than one key, so you can rotate with no gap.

1. On GitHub, open the App's settings, then Private keys, and choose Generate a private key. The new `.pem` is
   downloaded. Delete the file once the next step is done.
2. Store it under the same name. Open the inbox for it
   (`hq secrets inbox open --host <id> --name <purpose>AppPrivateKey`), open the link, paste the key into the
   field, tap Seal and Copy, and give the sealed text to `hq secrets inbox accept --host <id>` on standard input. Do the same in a stage's store if a
   workflow reads it there.
3. Run `hq setup app link --host <id> --purpose <purpose> --repository <owner/name>`. It signs with the new key and
   prints `app verified:`.
4. Delete the old key on the App's settings page.

If the old key leaked, delete it first and accept a short gap: a workflow cannot mint a token until the new key
is stored.

## What is stored, and what never is

- The App's id and private key are stored, by name, in the stores above. They are never printed, logged, passed as
  a workflow input or kept in the repository.
- A token is minted on each run, for one repository, with only the permissions that step needs, and it expires
  within the hour. It is never stored. A dry run asks for read access to Contents and nothing more.
- The App is installed on one repository. A token for another repository cannot be minted from it.
