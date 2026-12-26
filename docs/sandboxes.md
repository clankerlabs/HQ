# Sandboxes without containers

Some places a developer environment has to be are not machines you can run a container engine on: an agent's cloud
sandbox, a locked-down CI runner, a plain VM someone lent you. There the sandbox itself is the environment, and
there is nothing for the engine to provision a pod into. `hq sandbox setup` renders the same description a pod is
built from (the fleet, each repository's dev-container file) into **one script**, which the platform runs as the
sandbox's setup script.

Choosing between this and a cloud you control: [where it runs, and who does the steps](agent-setup.md#start-here-where-it-runs-and-who-does-the-steps).
Starting with one repository, and going to a server later: [From one repository to your team](growing.md).

`hq where` says whether a place is one of these. In an agent's cloud sandbox it recommends the script even when a
container runs there, since the machine ends with the session; anywhere else it recommends the script where no container
runs and the system has apt ([`where`](cli.md#where)).

```sh
hq sandbox setup > .hq/sandbox-setup.sh        # the script on stdout, what it does not do on stderr
hq sandbox setup --out .hq/sandbox-setup.sh    # or the file written, and the notes beside it
```

The command reads the fleet file and each repository's checkout and nothing else: no host, no GitHub, no
credential. A repository that is not checked out next to the HQ is an error that names it (`hq fleet clone` fetches
it; the script clones it too, on a sandbox that has none).

## What an agent runs first

`hq ready`, on every platform (`node packages/hq/bin/hq.mjs ready` before the HQ's packages are installed; `AGENTS.md` says
so to every tool). It runs the script where it has to run, and says which repositories are ready and what the others
need ([Ready](cli.md#ready)). Nothing depends on a hook, because a platform may not run one:

| Where the session is                                              | The HQ's hooks | What gets it ready                                       |
| ----------------------------------------------------------------- | -------------- | -------------------------------------------------------- |
| Claude Code on the web, the HQ alone                              | Run            | The hook as the session starts; `hq ready` finds it done |
| Claude Code on the web, several repositories, or a project thread | Do not run     | The environment's setup script, then `hq ready`          |
| Codex cloud, Antigravity                                          | None           | The platform's install step, then `hq ready`             |

The rules those hooks hold are also in `AGENTS.md`, and the HQ's git hooks and CI refuse what they can see: a commit of a
file that holds secrets, of a legal page, or of a credential's value, and a push that does not verify.

## What the script does

It is one idempotent bash script, in this order:

1. Installs what it needs from the system's package archive (`git`, `curl`, `jq`, and `tmux`, the local database when asked for), and only
   what is missing, so a second run makes no package call.
2. Clones each repository of the fleet next to the HQ folder, at its ref. A checkout that is there is left as it is;
   a clone that is refused (the sandbox has no access to that repository) is said, and the script goes on.
3. Installs the HQ's own command (`pnpm install` in the HQ, with the pnpm its `package.json` names), links the
   siblings' skills (`hq skills sync`) and writes the pointer files of the folder above (`hq sandbox pointers`).
4. Runs each Feature's own `install.sh` (the same folders and the same runner `hq features build` and the base image
   use), with the options the repository gives. The Feature folders are embedded in the script, which needs nothing
   beside itself. The Features that install with pnpm need Node 18 or later; the pnpm they run with is the one the base image pins, which the script
   activates through corepack when the sandbox has another (or none).
5. Where `services.redis` or `services.s3` is declared, starts them: the pod's own images at the pod's ports where a
   container engine is installed (the script starts its daemon when it does not answer), else natively (Redis from the
   package archive, a small REST server in front of it on Node, and the versitygw release binary, whose checksum is pinned),
   and makes the buckets. The env file holds the same names a pod's does.
6. Starts the local database from the system's package archive (whatever major it carries; the Feature's own script names Debian's 15 and is not run), makes the role and the databases
   `services.postgres` declares, and checks the major when a repository asks for one.
7. Sets up each repository on its own, when it is ready: cloned, and every secret its env file names that the
   sandbox itself has to hold (`env.secrets` that no proxy swaps) set in the sandbox's own environment. One that is not ready is **left for later**, with the reason (the names of
   the secrets not set; a value is never printed), and the next repository is taken. For one that is ready it writes
   the env file (mode 0600: the plain entries, the secrets, the optional ones the sandbox holds, a made value for
   each `env.minted` name, a token for each credential of another host, the database exports; rewritten only when
   its content changed; see "Secrets in a sandbox"), installs its dependencies from its lockfile (pnpm, npm, yarn or uv; again only when the lockfile changes), runs its `postClone`
   hooks once and its `provision` hooks on every run, in the repository, with the env file sourced. A `postClone` hook
   that leaves a link leading nowhere (to a folder only the pod image has) fails. A fatal hook that fails ends that repository's setup; one declared
   `fatal: false` warns.
8. Says what was left for later. The script exits 0 then, since leaving a repository for later is the environment's
   state and not an error; it exits 1 only when a repository's setup failed, naming it.

No step decides for the next, and nothing is read from a log of an earlier run: each repository is judged from what
is there when its turn comes, and `hq status --brief` judges the same again in the session (the secrets against the
environment, the env file on the disk; and, in a sandbox where the script has not run at all, that), so the agent that
starts there knows what is left and what makes it. A step
that is done leaves a marker file named for it (and, for a Feature, for the hash of its files and options) under
`/var/lib/hq-sandbox` (`HQ_SANDBOX_STATE` moves it), and a second run skips it: it changes nothing. The same fleet
renders to the same script, byte for byte.

Every full run keeps a record under that folder, written again after each step: `last.json` (the outcome, the digest of
the script that ran, each repository's state, the warnings and the seconds each step took) and a log of its output in
`runs/`. `hq status --brief` and `hq doctor` read the record: a run still going says which steps are behind it, one that
stopped before its end or whose script has changed since says so, a run that failed is the next thing to fix and makes
the doctor exit 1, and a run slower than the five minutes Claude Code on the web caches a setup script within is a
warning there.

Run it as root (a platform's setup script is), or with `sudo`; with `sudo` the clones, the env files and the hooks belong to
the user who ran it. The HQ folder is the folder the script is in (`.hq/sandbox-setup.sh` of the HQ), unless the
script's first argument or `HQ_ROOT` names another.

## One repository on its own

A person with one repository needs no HQ for this. `hq setup repo --write`, run in the repository, writes
`.devcontainer/sandbox-setup.sh`: a short script that gets one release of HQ by its commit and runs the same script as above,
made from that repository's dev-container file (`hq setup repo --print` shows it, and `--script whole` writes it instead). It
adds the hook that runs it and the check that proves it. The differences:

- The folder it sets up is the one it is in. It clones nothing and installs no `hq`.
- An env file a person wrote is used as it is and never written over.
- A Feature the engine does not ship is left out, and the head of the whole script names it.
- The short script needs Node.js 22.18 or newer, and reaches github.com and registry.npmjs.org the first time it runs.

`--start`, `--in`, `--up` and `--down` are the same. When a second repository joins, `hq setup fleet` makes the HQ and its script
([From one repository to your team](growing.md)).

## Running things in the sandbox

The script also runs what it set up, so nobody has to read or copy an env file:

```sh
bash .hq/sandbox-setup.sh --start                            # the database and the services again, and nothing else
bash .hq/sandbox-setup.sh --in <repository> <command>        # a command there, with its env file
bash .hq/sandbox-setup.sh --up <repository> [process ...]    # its Procfile's processes (all, or the named)
bash .hq/sandbox-setup.sh --up <repository> --but <process>  # all of them but one, which a terminal of its own runs
bash .hq/sandbox-setup.sh --down <repository> [process ...]  # stop them (all, or the named)
```

`--up` run twice starts nothing twice, and `--down` stops only what `--up` started. A test lane that starts its own
server needs the port `--up` holds: `--in` warns when the command it runs is one (`test`, `e2e`, `verify`) and the
repository's processes are up, with the `--down` line to run first.

A sandbox restored from a snapshot holds the files and none of the processes. `hq ready` runs `--start` for you
(`--in` and `--up` start the services themselves).

The snapshot can also be older than the script: Claude Code on the web makes it again only when the environment's setup
line changes, and that line never does. So `hq ready`, and the HQ's SessionStart hook where it runs, runs the whole script when it has not run here, when its last run
stopped before its end, or when its text has changed since. The hook holds the session's start for at most 45 seconds
(`HQ_SANDBOX_WAIT`, in the environment, says another number) and then lets the run go on beside the session. A run of the
same text that failed is not repeated: the brief says what failed.

## Where the script goes

The command prints where it goes on each platform and never writes a platform's settings (`--platform claude-code`,
`codex`, `antigravity` or `github-actions` prints one; the platforms keep their own settings and rename them, so check
the wording against the platform). Beside it are the hosts the environment's network access has to allow and, for
Claude Code, the network secrets to save: compare them with the environment's settings once, rather than find them one
refused request at a time.

| Platform               | Where                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code on the web | The environment's setup script: `bash */.hq/sandbox-setup.sh \|\| true`. It runs as root, in the folder the selected repositories are cloned into, before the session; a setup script that fails stops the session, hence `\|\| true` |
| Codex cloud            | The environment's Install script `bash ./.hq/sandbox-setup.sh` and Start skill `bash ./.hq/sandbox-setup.sh --start` (on the legacy flow, the setup and maintenance scripts are the install line)                                     |
| Antigravity            | A committed environment file (`hq sandbox setup --platform antigravity --out .agents/environment.json`): the script as `install`, a terminal per repository for its server, the rest with `--up`                                      |
| A GitHub workflow      | A step after the checkout: `sudo -E bash ./.hq/sandbox-setup.sh "$GITHUB_WORKSPACE"`, the secrets in the step's `env:`                                                                                                                |

What differs between the cloud sandboxes:

|                         | Claude Code on the web                             | Codex cloud                              | Antigravity remote agents                       |
| ----------------------- | -------------------------------------------------- | ---------------------------------------- | ----------------------------------------------- |
| Several repositories    | Selected for the session, or added by the agent    | `hq ready` clones what your access opens | Added to the project; `hq ready` clones others  |
| What runs the setup     | The setup script, cached when it ends within 5 min | The Install script, then the Start skill | `install`, then `terminals`, in a fresh machine |
| A credential for a host | A network secret; the platform's proxy adds it     | Not held: the token stays a token        | Not held: the token stays a token               |
| Containers              | An engine is installed; the script starts it       | No daemon: the services run natively     | As the machine has it: the script detects it    |
| What holds the rules    | `AGENTS.md`, git hooks; the HQ's hooks if alone    | `AGENTS.md`; `hq doctor` after the fact  | `AGENTS.md`; `hq doctor` after the fact         |

## One HQ for every tool

Claude Code, Codex and Antigravity read the same files of the HQ: the rules in `AGENTS.md` (Claude through
`CLAUDE.md`, which imports it; Antigravity through `.gemini/settings.json`), the skills in `.agents/skills` (Claude
through the link `.claude/skills`), and in that folder the siblings' skills as `<repo>--<skill>` links
(`hq skills sync`). So a session has to start in the HQ, with the other repositories of the fleet as folders next to
it (`../<name>`), the layout of a pod; where it cannot, the folder it starts in is given pointer files to the HQ.

1. **Select the HQ for the session.** Two ways, and the agent reaches [every repository of the fleet](#every-repository-of-the-fleet) in both:
   - **The HQ alone.** The session starts in the HQ, and every tool reads its rules, skills and hooks from the folder
     it is in. The setup script cannot clone the siblings (their clone is refused: `could not read Username`), so the
     agent's first turn adds each sibling to the session (in Claude Code on the web and in a Claude project thread, the
     `add_repo` tool), then runs `pnpm hq ready`, which clones what git can reach by then and sets it up. It names what
     is still not checked out. In a Claude project the person can add the siblings to the project's repositories
     instead, and then every new thread starts with them.
   - **The HQ and every sibling.** The platform clones them all into one folder and starts the session there, above
     the HQ. The setup script finds the HQ (the folder with `.hq/factory.yml`) and writes the pointer files of that
     folder (`hq sandbox pointers --dir`: `AGENTS.md`, `CLAUDE.md`, the Claude `settings.json` with the HQ's hooks,
     `.claude/skills`, `.gemini/settings.json`), so the tools find the HQ from where they start. Claude Code does not promise to run
     hooks in such a session, so nothing counts on them. Nothing of a person's own is written over.

   In Codex cloud, make the HQ the environment's repository; its setup script runs in the HQ's checkout.

2. **Commit the script** the HQ's fleet renders to: `hq sandbox setup --out .hq/sandbox-setup.sh`, run again when the
   fleet or a repository's dev-container file changes (`hq doctor` says when it is stale). A committed change reaches a
   sandbox that has already been set up at its next session, through `hq ready`.
3. **Give the environment this one line** as its setup script (in Claude Code on the web the agent proposes the change
   with the environment tool its session has, and the owner approves it; in Codex cloud the person pastes it into the
   environment's settings, as no API reaches it). The platform runs it in the folder it clones the
   selected repositories into; the script finds its HQ from its own path, and everything else (the clones, the HQ's
   command, the skills, the pointer files, each repository's setup) is the script's own work, so the environment
   holds no logic of its own:

   ```sh
   # Claude Code on the web: a setup script that fails stops the session from starting, hence `|| true`.
   bash */.hq/sandbox-setup.sh || true
   ```

   Codex cloud runs its Install script in the HQ's checkout: `bash ./.hq/sandbox-setup.sh`.

   What a sandbox holds, by kind, is under "Secrets in a sandbox" below. A repository whose own secrets are not set
   is left for later, not an error: the session starts, and `pnpm hq status --brief` names the repository and the
   variables; the agent tells the person, who sets them (or does without that repository) and runs
   `bash .hq/sandbox-setup.sh` again, which then sets up what it left.

4. **Check it** in the first turn: `pnpm hq ready` says every repository is ready, `pnpm hq status --brief` shows every checkout at its trunk and what is left for
   later, `pnpm hq fleet list` shows every repository checked out, and `pnpm hq doctor` reports no skew and every
   agent check `ok`.

In a Claude project thread that held the HQ alone, no hook had run; `hq ready` set up the HQ in
48 seconds and named the two siblings; once both were added to the session they were cloned and ready in about a minute;
a sibling's type check and tests ran there with `--in`, and `hq change` followed one change over two of them.

What a first session on such a container found (2026-12-20, the HQ alone selected): the hooks were live, the three
`hq` commands answered, the siblings could not be cloned until the agent added them to the session, and the sandbox
script of that day stopped at its first step because the fleet's secrets were not set as the environment's variables.
The first limit is the platform's (select every repository, or add them); the second is why the script now leaves such
a repository for later and goes on.

A sandbox and a pod on your own host are made from the same files: the dev-container files, their pinned service
images, their exports and their hooks. Run a pod where you have a host; run the script where the platform gives you a
sandbox instead.

## Every repository of the fleet

The fleet file lists your repositories once, and an agent works in all of them with the GitHub access its platform already has.
There is no token to make and nothing to set up in the HQ. `hq ready` clones every repository git can reach and names the rest.

- **Claude Code**: the agent adds the missing repositories to its session, all at once and without asking, then runs `hq ready` again.
- **Codex cloud**: git has your GitHub permissions, so `hq ready` clones the rest of the fleet. An environment that limits git to its
  selected repositories (a setting of its network access) reaches only those.
- **Antigravity**: the project's repositories are cloned with your GitHub sign-in, and `hq ready` clones any other that git reaches.

An agent works with your permissions and can push what you can. If a push to a branch deploys, protect that branch with GitHub's rules.

## Secrets in a sandbox

A repository's dev-container file sorts its secrets by who holds the value, and the sandbox follows the same sort a
pod does, so a repository behaves the same in both:

| What the file says                                            | In a pod                                                                               | In a sandbox                                                                                                            |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `egress.proxy.secrets` (a credential for another host)        | The env file holds a token, the pod's proxy holds the value and swaps it in            | The env file holds the same kind of token; the platform's proxy holds the value (see below); nothing is read or written |
| `env.minted` (a secret between the repository's own services) | Made once per member, kept from the last provision, in the env file; no store holds it | Made once by the script, kept under the state folder (0600, in a 0700 folder), in the env file; nobody sets it          |
| `env.secrets`, `env.optionalSecrets` (anything else)          | Fetched by name from the host's store                                                  | Read by name from the sandbox's own environment, never printed; a name not set leaves the repository for later          |

Nothing falls back to anything else: a credential for another host is never read from the environment, and a name the
sandbox does not hold is never made up.

**The value behind a token** is the platform's to hold. In Claude Code on the web it is the environment's network
secret for the host: saved once, with the header the file names, through the credential form the agent opens
(`request_credential`), and added to the request by the platform's proxy whatever the program sent in the header.
`hq status --brief` names what is the platform's to hold in one line and `hq doctor` lists each host with its header,
because no file or variable of the sandbox can say whether the platform has them. Codex cloud and a GitHub runner have no such proxy: the token stays a token, and a
request that needs the value is refused by the host.

**The team's board** needs a sign-in, which a sandbox does not have. When the HQ's host has a gateway, the brief offers
it: `hq login --server <gateway>` prints a link and a code the person approves on any device. The token it leaves is the
person's, so what the agent then does on the board is done in their name, and it ends with the sandbox. An agent
that should have a name of its own gets a token of its own (`hq token create --name <name>`, run by the person).

## What it does not do

The limits are printed with every script, and sit in its header. These hold for every sandbox:

- **No isolation between the repositories.** They share one machine, one user, one network and one set of files. A pod
  gives each repository its own container; here nothing does.
- **No egress proxy of ours.** The platform's own network rules apply. The allow list of a repository's `egress` block
  is not enforced, and the values of its `egress.proxy.secrets` are the platform's proxy's, not the sandbox's.
- **One person.** Everything runs as the user who runs the script, with that user's credentials and the sandbox's.
  There is no second developer, no gateway and no tailnet: those belong to a host.
- **Nothing keeps it current.** A service started here lives as long as the sandbox does, and no repository is synced
  after the script ends.

And, from what the fleet declares, each time it is rendered: the Features that need a container runtime, a published
port or a private network (`inner-docker`, `mosh`, `tailscale`, `preview-browser`) are skipped and named; an
`env.computed` script runs only where the fleet grants it (`allow: { computed: true }`), with the variables that grant
names; an `env.templated` URL with a hostname becomes a `localhost` one, and one naming `{user}` or `{zone}` is not
written and is listed; `resources` are made by a host's stage and are not made here. A sandbox must use apt (Debian or
Ubuntu); the script says so and stops on one that does not.

## The model

In the host spec this is `runtime: in-place`. No profile has it and the schema refuses it: a host is a place the engine
provisions pods into, and a sandbox is not. The runtime is the script, and the platform, not the engine, applies it.
