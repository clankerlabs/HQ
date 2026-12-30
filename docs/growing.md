# From one repository to your team

Start with one repository and a coding agent in a cloud sandbox. When you need more, take the next step. There are four,
each is useful by itself, and what you made in one is used by the next. `hq status` says which one you are on and what
the next one gives you.

| Step                    | You get                                                                                       | You need                                  | The command                                              |
| ----------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------- |
| 1. One repository       | One script that sets up its cloud agent sessions: tools, database, environment, dependencies  | GitHub                                    | `hq setup repo`                                          |
| 2. Several repositories | One session sees them all: one set of rules, every repository's skills, one check across them | GitHub                                    | `hq setup fleet --repo <owner/name> --repo <owner/name>` |
| 3. Your own server      | A pod that stays up when the session ends, opened from a phone, a browser or an editor        | A server or a cloud account, and a domain | `hq setup host --profile <name>`                         |
| 4. Your team            | A pod for each person, and boards where people and agents share the work                      | Each person's GitHub login                | `hq team add <login>`                                    |

Get the command first. (To see HQ work before you set anything up, run [`hq try`](quickstart.md#see-it-work-first) on a Linux machine with `docker`.) The installer needs git and Node.js 22.18 or newer, writes under `~/.local` and asks for no password:

```sh
curl -fsSL https://hqrepo.com/install.sh | sh
```

It installs one release, at the commit the site was published with. Run it again to move to a newer one. In a sandbox
that does not reach hqrepo.com, the same file is
`https://raw.githubusercontent.com/clankerlabs/hq/main/apps/hqrepo/install.sh`.

## 1. One repository

```sh
cd <your repository>
hq setup repo            # what it found and what it would write; nothing is written
hq setup repo --write
```

It reads what the repository says about itself (its lockfile, its dependencies, a compose file) and writes:

- `.devcontainer/devcontainer.json`, only when the repository has no dev-container file. One you have is used where it is, unchanged. It is the standard file, and a pod is made from the same one in
  step 3.
- `.devcontainer/sandbox-setup.sh`, the script that sets a sandbox up from that file. It is short enough to read before you
  merge it: it names one release of HQ by its commit, gets exactly that commit and runs it. A second run changes nothing.
- A hook in the repository's Claude Code settings, which runs the script when a cloud session starts. It does nothing on your own
  computer.
- A GitHub workflow, `sandbox-setup.yml`: a check that runs the script on a fresh GitHub runner in the pull requests that change
  what it depends on. It can only read the repository. `--no-check` leaves it out.
- A line of `.gitignore` for the env file the script writes, when git does not ignore it yet.

Commit them to the default branch, or let HQ open them as one pull request in your own repository:

```sh
hq setup repo --pull-request            # what it would open, and where; nothing is pushed
hq setup repo --pull-request --write
```

The pull request uses your own git and `gh` sign-in, starts from the default branch and leaves your checkout as it is.

Once the files are on the default branch, the next Claude Code cloud session of that repository starts set up by itself. Claude Code
runs no repository hook in a session with several repositories or in a project thread, and other tools do not run this one. There,
name the script once in the environment's setup field:

| Where                                                         | The setup line                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------ |
| Claude Code, several repositories or a project thread         | `bash <repository>/.devcontainer/sandbox-setup.sh \|\| true` |
| Codex cloud, or another sandbox that starts in the repository | `bash ./.devcontainer/sandbox-setup.sh`                      |

An edit of the dev-container file needs no second run: the script reads that file each time. To move to a newer HQ, install it and run
`hq setup repo --write` again.

To take HQ out, run `hq setup repo --remove` (then with `--write`, or `--pull-request --write`). It deletes what it wrote and
keeps what you edited. The files are yours and need no service of ours, so deleting them by hand works too.

What the script does and does not do is in [Sandboxes without containers](sandboxes.md#one-repository-on-its-own).

You can say it to an agent instead: "Set this repository up with `hq setup repo`. Show me the files before you write them."

## 2. Several repositories

The second repository is when a session has to see both. An **HQ** is your own copy of the `hq` repository, cloned next to
your projects by default ([Your HQ](hq.md)): it lists the repositories, and holds the rules and skills every agent reads first. Make the copy
([the commands](agent-setup.md#2-make-the-hq)), then, in it:

```sh
hq setup fleet --repo <owner/name> --repo <owner/name> --users <your login>
hq setup fleet --repo <owner/name> --repo <owner/name> --users <your login> --write
```

In a fresh copy the first command installs the HQ's packages by itself (it needs `pnpm`).
With `--write` it writes the fleet file, clones what is missing next to the HQ, links the repositories' skills and renders one
sandbox script for all of them. Run it again with another `--repo` to add one; a step that failed is tried again and the
rest stays as it is. The repositories' own dev-container files are used as they are, wherever each keeps its own, and the fleet file names no server yet.

Start your sessions in the HQ from now on. The repository's own script stays, for a session that selects that repository
only.

## 3. Your own server

A sandbox ends with its session. A server of yours runs a [pod](fleet.md): the same repositories in containers that stay up,
with a public name for each app. It is made from the same two files, so nothing is converted: you add a host file, and
the engine makes the second place beside the first.

```sh
hq profiles                          # the kinds of server
hq setup host --profile <name>       # writes the host file, says what is missing, then shows the plan
```

A server that your Terraform declares works too: with `--profile ssh` and no `--address`, HQ finds the folder in your checkouts and reads the
address from its output ([how](hosts.md#a-server-from-your-terraform)).

It is one run that goes on from where it stopped: run it again after each thing it asks for. It creates nothing until you approve the
plan it shows ([`setup host`](cli.md#setup-host)). To see a pod before you open an account anywhere, use `--profile docker`, on a
machine that runs containers. A host started that way, in a sandbox or on your own computer, is a host, and
[`hq host move`](moving-hosts.md) can move it to a server.

### What goes over, and what does not

| In the sandbox                                             | On the server                                                            | How                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Your code, on a branch                                     | The same branch, in the pod's clone                                      | Push it. What is not pushed ends with the sandbox                                     |
| The fleet file, the dev-container files                    | The same files                                                           | Committed, in the HQ and in each repository                                           |
| The local database, redis and the buckets                  | New and empty, then filled by the same `postClone` and `provision` hooks | Nothing copies them. Rows you want to keep belong in a seed the repository carries    |
| Secrets of `env.secrets`, the environment's variables      | The host's store, read by name                                           | Typed again, once, into a page that seals them. The sandbox's platform hands none out |
| Credentials of other hosts, the platform's network secrets | The host's store; the pod's own proxy adds them                          | The same page                                                                         |
| Secrets of `env.minted`                                    | Made again, for each person                                              | Nothing to do                                                                         |
| Processes, terminals, the chat                             | The pod runs its `Procfile.dev` by itself                                | Open the pod from [your ADE](ade.md), or keep the chat                                |

A sandbox set up by the script is not a host, so `hq host move` has nothing to move there.

### Before you leave the sandbox

Ask your agent:

```text
We are going to run this on a server of mine. Check that nothing here would be lost: every repository pushed, and
every dev-container file valid. Change nothing yet.
```

It runs these, and tells you what is not pushed:

```sh
hq status --brief                              # branches, and what differs from the trunk
hq fleet exec -- git status --short --branch   # what is not committed or not pushed, in each repository
hq validate .hq/factory.yml --siblings         # each dev-container file, as it is checked out here
```

### The conversation

Each step is one message from your agent and one answer from you. Every command is in
[Set it up with your agent](agent-setup.md); from a phone the engine runs in your HQ's GitHub workflow and not in the
sandbox ([with only a phone](agent-setup.md#with-only-a-phone)).

1. **You say:** "Set up a host for this HQ on a server, from my phone." The agent asks everything in one message: where the
   server is (one you run, or an account where the engine makes one), the DNS zone, a contact address, and who may have a
   pod. The repositories are in the fleet file already.
2. **The agent writes** the host file and its workflow, and pushes your HQ to its private GitHub repository. **You add**
   one secret in GitHub's own form, `REPLICATOR_STATE_TOKEN`.
3. **The agent sends a link** with a field for each missing credential, and a fingerprint to compare. **You type** the
   values into the page, tap Seal and Copy, and paste the sealed text back. No value is in the chat.
4. **The agent sends a link** to approve the sign-in App. **You approve it**, paste the sealed code back and install the App on
   the repositories of your fleet.
5. **You merge** the branch that holds each repository's dev-container file, and **run the Images workflow** of your HQ
   once: your HQ builds the images its host pulls, and nobody publishes them for you.
6. **The agent shows the preview**: what is created, where, under which names, and what the machine may cost in a month.
   **You say yes, or no.** Nothing has been created on your server's account before this.
7. **The agent starts the host**, then your pod, and sends the pod's card: its address and how to connect. The web app
   people sign in on is served by the host when its file says `gateway.app.serve: host`; otherwise it is published as a
   static site ([the quickstart](quickstart.md)).
8. **You check** the app at the pod's public name on your phone. The branch you pushed is one `git switch` away in the
   pod.

### After it

Keep both. The committed script goes on setting up a sandbox for a quick change from the phone, and the pod is there for
work that has to stay up. They do not share state, so push from one before you go on in the other.

The sandbox's agent reaches the team's board once you approve its sign-in (`hq login --server <gateway>`; the brief
offers it when the HQ has a host with a gateway), so it can take a task there and say when it has pushed.

## 4. Your team

```sh
hq team list               # who may hold a pod
hq team add <login>        # the change to the fleet file; --write writes it
```

It adds the login to the lists in the fleet file and touches nothing else in it. Then it says what to run to make the pod, and what
to send the person: the address where they sign in with GitHub. Where the fleet admits a GitHub organisation, its members
are the team already, and you invite the person there instead. `hq team remove <login>` takes someone off, and says what
becomes of their pod.

People and agents then meet on the [boards](board.md) of the host's gateway. A person signs in with GitHub and needs push access to one
of the repositories. For more people than one host holds, see [Teams](teams.md).

## What has not been run

Steps 1 and 2 have run in a cloud sandbox. Of step 3, each half has run alone: the script in a cloud sandbox, and the engine from an HQ's workflow against a real host. The
whole path in one sitting, from a phone, has not been recorded. `hq doctor --host <host id>` says what a host still
needs at any point of it, and [Known limits](known-limits.md) says where the parts stop.
