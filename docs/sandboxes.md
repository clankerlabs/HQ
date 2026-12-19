# Sandboxes without containers

Some places a developer environment has to be are not machines you can run a container engine on: an agent's cloud
sandbox, a locked-down CI runner, a plain VM someone lent you. There the sandbox itself is the environment, and
there is nothing for the engine to provision a pod into. `hq sandbox setup` renders the same description a pod is
built from (the fleet, each repository's dev-container file) into **one script**, which the platform runs as the
sandbox's setup script.

`hq where` says whether a place is one of these: it starts a container to learn whether containers run, and
recommends `hq sandbox setup` where none does and the system has apt ([`where`](cli.md#where)).

```sh
hq sandbox setup > .hq/sandbox-setup.sh        # the script on stdout, what it does not do on stderr
hq sandbox setup --out .hq/sandbox-setup.sh    # or the file written, and the notes beside it
```

The command reads the fleet file and each repository's checkout and nothing else: no host, no GitHub, no
credential. A repository that is not checked out next to the HQ is an error that names it (`hq fleet clone` fetches
it; the script clones it too, on a sandbox that has none).

## What the script does

It is one idempotent bash script, in this order:

1. Reads the secrets the fleet names (`env.secrets`) from the sandbox's own environment, by name, and stops naming
   any that is not set. A value is never printed and is held nowhere but the env file below.
2. Installs what it needs from the system's package archive (`git`, `curl`, `jq`, and `tmux`, the local database when asked for), and only
   what is missing, so a second run makes no package call.
3. Clones each repository of the fleet next to the HQ folder, at its ref. A checkout that is there is left as it is.
4. Runs each Feature's own `install.sh` (the same folders and the same runner `hq features build` and the base image
   use), with the options the repository gives. The Feature folders are embedded in the script, which needs nothing
   beside itself. The Features that install with pnpm need Node 18 or later; the pnpm they run with is the one the base image pins, which the script
   activates through corepack when the sandbox has another (or none).
5. Starts the local database from the system's package archive (whatever major it carries; the Feature's own script names Debian's 15 and is not run), makes the role and the databases
   `services.postgres` declares, and checks the major when a repository asks for one.
6. Writes each repository's env file (mode 0600): the plain entries, the secrets from step 1, the optional ones when
   the sandbox holds them, and the database exports. It is rewritten only when its content changed.
7. Runs each repository's `postClone` hooks once and its `provision` hooks on every run, in the repository, with the
   env file sourced. A fatal hook that fails stops the script; one declared `fatal: false` warns.

A step that is done leaves a marker file named for it (and, for a Feature, for the hash of its files and options)
under `/var/lib/hq-sandbox` (`HQ_SANDBOX_STATE` moves it), and a second run skips it: it changes nothing. The same fleet
renders to the same script, byte for byte.

Run it as root (a platform's setup script is), or with `sudo`; with `sudo` the clones, the env files and the hooks belong to
the user who ran it. The HQ folder is the script's first argument, or `HQ_ROOT`, or the working directory when it holds
`.hq/factory.yml`.

## Where the script goes

The command prints where it goes on each platform and never writes a platform's settings (`--platform claude-code`,
`codex` or `github-actions` prints one; the platforms keep their own settings and rename them, so check the wording
against the platform):

| Platform               | Where                                                                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code on the web | The environment's setup script: `bash <HQ folder>/.hq/sandbox-setup.sh <HQ folder>`. It runs as root before the session                                     |
| Codex cloud            | The environment's setup script: `bash ./.hq/sandbox-setup.sh "$PWD"`. The maintenance script re-runs on a cached container: the same command is right there |
| A GitHub workflow      | A step after the checkout: `sudo -E bash ./.hq/sandbox-setup.sh "$GITHUB_WORKSPACE"`, the secrets in the step's `env:`                                      |

## What it does not do

The limits are printed with every script, and sit in its header. These hold for every sandbox:

- **No isolation between the repositories.** They share one machine, one user, one network and one set of files. A pod
  gives each repository its own container; here nothing does.
- **No egress proxy of ours.** The platform's own network rules apply. A repository's `egress` block (the proxy and its
  allow list) is not enforced.
- **One person.** Everything runs as the user who runs the script, with that user's credentials and the sandbox's.
  There is no second developer, no gateway and no tailnet: those belong to a host.
- **Nothing keeps it current.** A service started here lives as long as the sandbox does, and no repository is synced
  after the script ends.

And, from what the fleet declares, each time it is rendered: the Features that need a container runtime, a published
port or a private network (`inner-docker`, `mosh`, `tailscale`, `preview-browser`) are skipped and named; `services.redis`
and `services.s3` are containers and are not started; `env.templated` and `env.computed` entries name a pod's hostname or
run on a pod's runner and are not written; `resources` are made by a host's stage and are not made here. A sandbox must
use apt (Debian or Ubuntu); the script says so and stops on one that does not.

## The model

In the host spec this is `runtime: in-place`. No profile has it and the schema refuses it: a host is a place the engine
provisions pods into, and a sandbox is not. The runtime is the script, and the platform, not the engine, applies it.
