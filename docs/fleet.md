# The fleet file — `.hq/factory.yml`

The **host-level file**: one per host, owned by the **host owner**. It names
the host and the repositories every engineer's **pod** on that host holds,
each at a pinned ref, and who may hold them. A repository's own container
settings are not here — each repository carries its standard
[dev-container file](devcontainer.md). Where it all runs is the
[host spec](hosts.md) the fleet points at. From nothing to a first pod:
[Quickstart](quickstart.md).

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/clankerlabs/HQ/main/schemas/factory-fleet.v1.json
version: 1
host: ./hosts/dev-host.yml # a file relative to this one, or a repo: reference, or the host spec inline
pod: # present → one POD per engineer; absent → one container per repo
  default: acme/api # what a fresh pod shows first
repos:
  - url: https://github.com/acme/shop
    ref: release # a branch (resolved at every read) or a 40-character sha
    devcontainer: .devcontainer/devcontainer.json # the default
    access: { github: { org: acme } } # REQUIRED — who may hold a pod with it
  - url: acme/api # the bare slug is the same repository
    ref: main
    access: { github: { org: acme } }
  - url: acme/handbook
    ref: main
    devcontainer: false # no container: a clone every member of the pod can see
    access: { github: { org: acme } }
sync:
  schedule: "0 6 * * *" # when the daily fleet-sync runs, optional
```

- **Schema**: `https://raw.githubusercontent.com/clankerlabs/HQ/main/schemas/factory-fleet.v1.json`.
- **Validate**: `hq validate`, which finds `.hq/factory.yml` from where you are (or `hq validate <file>`). The report names the host,
  every enabled repository with the sha its ref resolved to, the file that
  was read and its ssh port, and every `enabled: false` entry as skipped.
  `--offline` makes no network call (entries are listed unresolved with a
  warning); `--json` gives the same as data. `--siblings` reads each
  repository's file from its checkout next to the fleet file instead of from
  its ref: [the check for a change that spans repositories](#the-hq-working-across-the-repositories).

The fleet file lists the repositories a host runs. It does not describe a
repository's own staging, production or sites: that is the repository's
[environments file](environments.md), run by the same engine and unrelated to
which hosts list the repository.

## What a pod is

With `pod:` present, every engineer who provisions on this host holds ONE
pod named after them: a **member** for each repository that has a
dev-container file, a **workspace** clone for each one that does not — all
behind ONE public name and ONE address on your private network.

```mermaid
flowchart TB
  subgraph pod["Pod dev-alice — one address on your private network"]
    direction TB
    door["Port 22 → the <b>selected</b> member"]
    m1["Member <b>shop</b><br/>its database, its ssh port 2201<br/>runs /workspace/shop"]
    m2["Member <b>api</b><br/>its ssh port 2202<br/>runs /workspace/api"]
    ws["<b>/workspace</b> — the shared root, seen by every member<br/>shop · api · handbook (a workspace clone)<br/>CLAUDE.md · AGENTS.md · the <code>clanker</code> agent"]
    door -. currently .-> m2
    m1 --- ws
    m2 --- ws
  end
  public["<b>dev-alice.your.zone</b><br/>and app-dev-alice.your.zone …"] -- "the selected member" --> door
```

Members share one network: they reach each other on `localhost`, and every
port a member declares is a port of the whole pod (which is why two members
cannot declare the same number). Each member keeps its own storage — its
clone, its database, its keys — and **every checkout is a sibling in every
member**: a member's clone is also mounted, read-write, at
`/workspace/<name>` in every other member, beside the workspace clones. So
from any member `ls /workspace` lists every repository of the fleet; the
files are the ones each member runs. What stays a member's own is its
runtime — its processes, ports, hooks and tmux session. (`pod.siblings:
false` keeps each clone inside its own member; `repos[].pod.sibling: false`
keeps one clone out.) Nothing is lost on a `teardown`; only `purge` removes
storage.

The shared root is also a project for the coding agents: it carries a
`CLAUDE.md` you may edit, an `AGENTS.md` generated at every boot (every
repository, its path, its ssh port, which one the public name shows), a
`clanker` agent that works inside one repository, and the coordination
server. A session started at `/workspace` fans out one `clanker` per
repository and closes with the checks each repository names; a session
inside one repository follows that repository's own instructions. The
members' secrets are denied to that root session on purpose.

Without `pod:`, the fleet keeps the single-container shape: one container per
engineer per repository, each with its own name and address.

## Fields

Strict throughout: an unknown key is an error, not a silent no-op.

### `version` (required)

`2`.

### `host` (one of `host` and `hosts`)

An HQ with no server yet has neither: its sandboxes, clones and skills work, and a verb that needs a server says
`hq setup host` makes one and adds the line.

Where the fleet runs — a **host reference** as a path, a repository reference, or the
[host spec](hosts.md) inline:

| Form                                   | Resolved from                                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `./hosts/<name>.yml`                   | a file relative to the fleet file                                                                  |
| `repo:<owner>/<repo>@<ref>:<path>.yml` | that repository at that ref (a private one needs the workflow's `github_app_from` or a read token) |
| an object                              | the host spec itself, in place                                                                     |

`--host` on the command line overrides it: a host id, a path, or a reference.

### `hosts` and `place`: several hosts

One host is one failure and one blast radius. A fleet that outgrows it names several hosts and says, for each
person, which one holds their pod. **Experimental:** `hosts`, `place` and `gateway.remote` are built and tested
under mocks, and have not run on a second real host ([Known limits](known-limits.md#what-is-experimental)).

```yaml
version: 1
hosts:
  eu: ./hosts/eu-1.yml
  us: ./hosts/us-1.yml
place:
  - host: eu
    users: [alice, bob]
  - host: us # the last rule, with no `users`, is the default
pod:
  default: acme/web
repos: [...]
```

- `hosts` is a map from a name to a host reference (the same forms as `host`). A fleet has `host` or `hosts`
  (or neither, before it has a server), never both, and `hosts` needs `pod:`.
- Hosts whose servers one Terraform folder declares name that folder, each with a spec of its own
  ([several servers from one folder](hosts.md#several-servers-from-one-folder)).
- `place` is read from the top and the first rule that names a login wins. A rule with `users` holds those
  GitHub logins; a rule with `team: org/slug` holds the members of that GitHub team ([Placing people by GitHub
  team](#placing-people-by-github-team)); a rule with neither is the default, for everyone not named above, and
  it is last. Without a default rule, a login no rule names is refused before anything is opened, and the message
  says which rule is missing. Every host must be named by a rule.
- Placement is stated and never chosen by load. A person's pod does not move on its own. To move one:
  `teardown` on the old host, change `place`, `provision` on the new one. The volumes stay on the old host. A
  `provision` that names a different host from the one `place` gives is refused, and says so.
- The repositories, their access and the `pod:` shape are shared by every host. What differs is each host
  spec: its size, its `pods` limits, its tunnel, its state and its store.
- Hosts that keep one wildcard name record for their zone each need a zone of their own; `validate` refuses two
  that share one ([host spec](hosts.md#dns)).
- One gateway serves the whole fleet. It runs on one host; every other host's spec says `gateway.remote: true`
  ([host spec](hosts.md#a-gateway-on-another-host)), so its pods are gated by that gateway over its public name.
  The gateway is best kept on a small host of its own with no pods.
- `validate` checks every host and says which host each line is about. `fleet sync` runs one host at a time and
  never stops at a host it cannot open: that host's pods get a failed row and the others are converged. A pod
  found on a host the fleet does not place its owner on is reported as `misplaced` and left as it is. `--host`
  names the one host to sync, or the host a verb must run on.

### `repos[]` (required, unless `discover` lists them)

| Key            | Type                                          | Default                                                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------- | --------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`          | repository URL or `owner/name`                | —                                                        | The repository; the URL and the bare slug are one identity, and a repository listed twice is refused                                                                                                                                                                                                                                                                                                                                              |
| `ref`          | branch/tag or 40-hex sha                      | —                                                        | Where the dev-container file is read. A branch means "whatever it is at read time" — the run summary records the sha it resolved to; pin a sha for reproducibility                                                                                                                                                                                                                                                                                |
| `devcontainer` | repo-relative path, or `false`                | `.devcontainer/devcontainer.json`                        | The file to read at `ref`. **`false`** makes the entry a **workspace**: no container runs — the repository is cloned at `/workspace/<name>`, where every member sees it (needs `pod:`). A branch `ref` is fast-forwarded on every start and `sync`; a sha holds it at one commit                                                                                                                                                                  |
| `access`       | object                                        | — (**required**)                                         | Who may hold a pod with this repository on this host, and how they reach it. Below                                                                                                                                                                                                                                                                                                                                                                |
| `allow`        | object                                        | none                                                     | What the repository's dev-container file may ask for beyond a plain container: computed scripts, stored secrets, a pull token, egress secrets, shared resources, cache volumes. See [`allow`](#allow--what-the-repositorys-file-may-ask-for)                                                                                                                                                                                                      |
| `enabled`      | boolean                                       | `true`                                                   | `false` keeps the entry in the file but out of every read: not fetched, not converged. In a pod fleet its member leaves every pod like a removed one (storage kept), and it still **counts** for the ssh port table, so its port waits for it                                                                                                                                                                                                     |
| `owner`        | team name (lowercase letters, digits, dashes) | —                                                        | The team that owns the repository. `hq plan` shows it next to the entry, and a host's `gateway.admit.owners` ([hosts](hosts.md)) admits by it. It grants nothing on its own                                                                                                                                                                                                                                                                       |
| `agent`        | worker name                                   | `agents.default`                                         | The worker `fleet run` starts in this repository: a key of `agents.workers` (needs a top-level [`agents`](#agents-which-command-a-worker-is)). It changes nothing about the pod                                                                                                                                                                                                                                                                   |
| `skills`       | `only: [<name>]` or `except: [<name>]`        | every skill                                              | Which of the repository's skills `hq skills sync` links into the HQ ([`skills`](#which-of-a-repositorys-skills-the-hq-links-skills)). It changes nothing about the pod                                                                                                                                                                                                                                                                            |
| `pod.sshPort`  | 1–65535, not `22`                             | the port the pod already gave it, else the next free one | The member's ssh port on the pod's address (needs `pod:`). A port is given to a repository the first time the pod sees it and **kept**: inserting or reordering repos moves nobody, and a port a repository gave up is never handed to another. Pin it to choose the port yourself; two entries on one port are refused. A pod with no history starts from `2200` + the entry's place among container entries, and keeps those ports from then on |
| `pod.start`    | `auto` \| `on-demand` \| `clone`              | `auto`                                                   | How the repository joins a pod (needs `pod:`). `auto`: its container is always part of the pod. `on-demand`: a clone at `/workspace/<name>` until someone selects it, which starts that one container and touches no other. `clone`: only a clone — its dev-container file is never read. Below, "Many repositories"                                                                                                                              |
| `pod.sibling`  | boolean                                       | `true`                                                   | With `pod.siblings` on, this clone is mounted in every member at `/workspace/<name>`. `false` keeps this one clone inside its own member (which still sees the others)                                                                                                                                                                                                                                                                            |
| `pod.isolated` | boolean                                       | `false`                                                  | The member runs in its **own network namespace** instead of the pod's shared one (needs `pod:`; a container entry that starts with the pod, never `pod.default`). Below, "An isolated member"                                                                                                                                                                                                                                                     |

No entry is flagged as the coordination repository. Every enabled entry is
tracked by the host's coordination server, and push access to any of them is
what lets a person sign in. In a pod fleet the pod coordinates in one
workspace, named for the `pod.default` entry (else the first enabled one):
every member works in it, whichever member boots. A host spec with a
`gateway:` block needs at least one enabled entry (`host up` and
`host converge` refuse otherwise); a host without that block needs none.

The file is read **at the sha the ref resolved to**, so a push between two
reads cannot straddle a run. A repository with no dev-container file at its
ref fails naming the path, the ref and the sha:

```
fleet repo `acme/shop`: no `.devcontainer/devcontainer.json` at ref `release` (b2c…) — every fleet repo carries its dev-container file at the pinned ref
```

### `access`

Who may hold a container of this repository on this host, and how they
reach it:

| Key                       | Type                               | Default                             | Meaning                                                                                                                                                                                              |
| ------------------------- | ---------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github.org`              | login                              | —                                   | Only members of this organisation may provision. Needs an org-read token by name in the host's secrets store                                                                                         |
| `github.users`            | login[]                            | —                                   | An explicit allow-list; needs no token                                                                                                                                                               |
| `ssh.keySource`           | `github-keys` \| `sshid` \| `list` | `github-keys`                       | Where authorised keys come from. `github-keys` = the login's published keys                                                                                                                          |
| `ssh.users.<login>.sshid` | string                             | the login                           | sshid.io username override                                                                                                                                                                           |
| `ssh.users.<login>.keys`  | string[]                           | —                                   | Static keys, for `list`                                                                                                                                                                              |
| `tailscale.hostname`      | template (single label)            | first label of the default hostname | The container's name on your private network — **single-container fleets only**. In a pod fleet the pod has ONE address (`pod.tailscale.hostname`) and this key is a warning asking you to remove it |

**Required**, with `github.org` or `github.users` inside it. "Who may hold a
pod on this host" is a grant of the host owner's compute, so the host owner
states it, in the host owner's file — a repository cannot grant itself a
host, which is why `access` is refused inside a dev-container file and why
an entry without it is an error rather than an open door.

### `allow` — what the repository's file may ask for

A repository's dev-container file is written by whoever can push to the
branch the entry tracks, and the host it runs on is yours. Most of the file is
harmless: it describes a container. A few things in it reach **past** the
container, and those are requests, which only you can grant. `allow` is the
grant; the default is nothing.

| Key             | Type                                         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computed`      | boolean                                      | May the file's `env.computed` scripts run? They are the repository's own code, run on the machine that holds your host's credentials. Grant it only for a repository whose every committer you would hand that machine.                                                                                                                                                                                                            |
| `computedEnv`   | variable names                               | Variables of that machine the scripts may read, beyond `PATH` and the locale. Never a credential: names such as `*TOKEN*`, `*SECRET*`, `*KEY*`, `GITHUB_*` and `ORCHESTRATOR_*` are refused.                                                                                                                                                                                                                                       |
| `secrets`       | secret names                                 | The stored secrets its `env.secrets` and `env.optionalSecrets` may name.                                                                                                                                                                                                                                                                                                                                                           |
| `pullToken`     | `{ tokenFrom: secret:NAME, registry: host }` | The one stored secret its image pull logs in with, and the registry that login goes to. The image must live on that registry.                                                                                                                                                                                                                                                                                                      |
| `egressSecrets` | `{ NAME: [host, …] }`                        | The secrets the pod's outbound proxy may attach for it, each with the hosts it may be attached to (`*.example.com` covers every subdomain, not the bare domain).                                                                                                                                                                                                                                                                   |
| `resources`     | resource names                               | The host's shared buckets and databases (`resources.r2`, `resources.upstash`) it may be handed.                                                                                                                                                                                                                                                                                                                                    |
| `cache`         | boolean                                      | May the file's package-manager caches (`cache`) live on volumes of the host? Every pod that holds the repository at the same lockfile shares one, writable, and installs from it unchecked: whoever holds a pod of the repository can put code there that runs in another person's pod, with that person's credentials. Grant it only when every holder is trusted with that. An isolated member (`pod.isolated`) never keeps one. |

```yaml
repos:
  - url: acme/api
    ref: main
    access: { github: { org: acme } }
    allow:
      secrets: [STRIPE_KEY]
      egressSecrets:
        STRIPE_KEY: [api.stripe.com]
```

A request outside the grant is a refusal, and it names the line to add. It
is made when the entry is read (so `hq validate` shows it) and again
by every verb that acts on the entry (`provision`, `sync`, `select`, the
scheduled `fleet-sync`); taking a pod **down** never waits on it:

```
acme/api: `env.secrets` / `env.optionalSecrets` name `STRIPE_KEY`, which the fleet entry does not grant — add to the entry for acme/api in the fleet file (factory.yml): `allow: { secrets: [STRIPE_KEY] }`
```

Three more rules come with it:

- **A pull token is named here, never in the repository's file.** A file that
  names its own `image.pull` is refused. Without `pullToken`, the host spec's
  own `image.pull` token is used only for images on the registry that serves
  the orchestrator's own images; an image on any other registry is pulled with no
  login. With `pullToken`, the token is sent to the registry you name and to no
  other: change the image to another registry and the entry is refused.
- **Computed scripts run with a minimal environment**, not the machine's: a
  `PATH`, the locale, a scratch `HOME` and the variables `computedEnv` lists.
  That is a fence against leaking by accident, not a sandbox: a script you
  allow still runs as the same user on the same machine, so `computed: true`
  is a statement that you trust the repository's committers with it. Prefer a
  literal in `containerEnv`, or a stored secret, to a computed value.
- **A discover rule's `allow`** is given to every repository the rule expands
  to. Write one only when you would give every repository the rule matches
  those grants.

`allow` applies to the entries of a fleet. A single container run from one
manifest with no fleet is its operator's own and is not judged.

### `sync`

| Key                 | Type                            | Default | Meaning                                                                                                                                                                                                                                                                            |
| ------------------- | ------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schedule`          | five-field cron expression      | —       | When the daily `fleet-sync` re-reads every repository at its ref and converges every pod on the host                                                                                                                                                                               |
| `offboard`          | `report`, `close` or `teardown` | `close` | What `fleet-sync` does about a pod whose owner no entry allows any more. `close` stops its containers and removes nothing; `report` leaves it running and says how long the owner has been unauthorised; `teardown` closes it and removes it after `offboardAfterDays` (see below) |
| `offboardAfterDays` | whole number of days            | `14`    | With `offboard: teardown`: how many days the owner must have been unauthorised, as `fleet-sync` runs have seen it, before the pod is removed. Volumes are kept unless a member opted out. Being allowed again clears it                                                            |
| `idleReportDays`    | whole number of days, 1 to 3650 | —       | `fleet-sync` names in its summary each running pod with no file written in its workspace for this many days (`.git` and `node_modules` do not count). Report only: nothing is stopped or removed. Absent: nothing is checked                                                       |
| `sleep`             | object                          | —       | Pods nobody uses go to sleep and wake when somebody comes back ([Pods that sleep](#pods-that-sleep)). Absent: no pod ever sleeps                                                                                                                                                   |
| `concurrency`       | whole number, 1 to 16           | `4`     | How many pods `fleet-sync` converges at the same time. Every pod is already under its own lock, so this only bounds the load on the host and on the services each pod asks. The summary shows how long each pod took                                                               |

### `policy` — the organisation's rules for environments

Optional. Rules the host owner sets once for every repository's environments
(`hq infra diff|deploy --policy .hq/factory.yml`, see
[Environments](environments.md)). They sit beside the built-in checks that never
delete a data resource, a DNS record or anything on a protected stage.

| Key              | Type                  | Meaning                                                                                                                                                               | A refusal names  |
| ---------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `allowedRegions` | list of locations     | The only locations a server, database or bucket may be created in, as the component spells them (`hel1`, `WEUR`, `aws-eu-central-1`); compared without regard to case | `region`         |
| `requiredLabels` | map of label to value | Labels every labelled resource (servers) must carry. A value of `""` only requires the label                                                                          | `label`          |
| `protectedKinds` | list of kinds         | Kinds of resource never deleted or replaced on any stage, whatever the caller allows: `bucket`, `database`, `dns`, `site`, `secrets`, `server`                        | `protected-kind` |
| `maxStages`      | integer, 1 to 50      | The most stages one repository's environments file may declare                                                                                                        | `stage-count`    |

### `pod` — one pod per engineer

| Key                   | Type                                    | Default                    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | --------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hostnames.default`   | template ending in `.{zone}`            | `dev-{user}.{zone}`        | The pod's one public name, answered by the selected member. Must contain `{user}`; `{repo}` is refused (one name for the whole pod). Its first label names the pod                                                                                                                                                                                                                                         |
| `hostnames.port`      | template ending in `.{zone}`            | `{port}-dev-{user}.{zone}` | Every other public port of the selected member, by the port's name. Must contain `{user}` and `{port}`; may contain `{repo}` (the member's name) only with `hostnames.portScope: member`                                                                                                                                                                                                                   |
| `hostnames.portScope` | `shared` \| `member`                    | `shared`                   | Who owns a public port name. `shared`: one member per name, and the same name in two members is refused. `member`: names are per member — put `{repo}` in `hostnames.port` and two repositories can both publish `app`                                                                                                                                                                                     |
| `maxMembers`          | integer ≥ 1                             | —                          | The most containers one engineer's pod may run at once (`auto` entries plus the on-demand ones they started). Over it, `validate` and `provision` refuse and list the entries                                                                                                                                                                                                                              |
| `enforceBudget`       | boolean                                 | `false`                    | `true` turns the check of the members' summed `hostRequirements` against the host from a warning into a refusal                                                                                                                                                                                                                                                                                            |
| `tailscale.hostname`  | template (single label)                 | `dev-{user}`               | The pod's ONE name on your private network. Must contain `{user}`. Every member's ssh is a port on it                                                                                                                                                                                                                                                                                                      |
| `default`             | `owner/name`                            | the first container entry  | What a fresh pod shows before anyone selects. Must be a **container** entry (a workspace has nothing to show)                                                                                                                                                                                                                                                                                              |
| `siblings`            | boolean                                 | `true`                     | Every member's clone mounted read-write in every member at `/workspace/<name>` — one engineer, one user, one trust domain (every member must declare the same `remoteUser`). `false` keeps each clone inside its own member                                                                                                                                                                                |
| `sudo`                | `setup` \| `none` \| `narrow` \| `full` | `setup`                    | What may run as root in a member's container. `setup`: the [setup commands of the dev-container file](devcontainer.md#sudo-and-root), as in an editor; terminals and agents have no `sudo`, no `docker` group, and no program can raise its rights (`no-new-privileges`). `none`: not even those commands. `narrow`: only the few commands the pod itself offers. `full`: passwordless sudo for everything |
| `tailnet`             | `deny` \| `allow`                       | `deny`                     | `deny`: no process of a member can open a **new** connection to your private network (your machines, the host, other pods). What reaches the pod (ssh, mosh, a dev server) is still answered. `allow` restores it                                                                                                                                                                                          |
| `limits.pids`         | integer ≥ 64                            | `4096`                     | The most processes one member may run. Sidecars and the pod's network container are always capped at 512 processes                                                                                                                                                                                                                                                                                         |
| `limits.memory`       | size, `4g` or `2048m`                   | —                          | The most memory one member may use. It is also the swap ceiling, so a member never borrows beyond it. A pod fleet that names none is warned. The pod's network container, the proxy, the cache and the object store carry small fixed ceilings of their own (128 to 512 MB)                                                                                                                                |
| `limits.cpus`         | number > 0                              | —                          | The most CPUs one member may use (`1.5` is a core and a half). A host that is this machine (`transport.provider: local`) requires both `limits.memory` and `limits.cpus` and refuses the fleet without them                                                                                                                                                                                                |

All keys are optional — `pod: {}` takes every default. The pod's templates
name every member; a member's own file may repeat them or leave them out,
but a file declaring **different** templates is refused, because it would be
routed under names it never gets.

### `integrations[]`: outside systems people use in the app

Optional. Each entry is an outside system people connect in the web app with their own account there: its apps, their
accounts and its workflows are then used from the app. `name`, `label` and `api` are required, `scopes` is not.
Names are unique. No pod receives its credential.

```yaml
integrations:
  - name: tools
    label: Our tools
    api: https://tools.example.com/api
```

The keys, the API such a system answers and what people can do with it: [Connectors](integrations.md).

### `agents`: which command a worker is

Optional. It says which command [`fleet run`](#the-hq-working-across-the-repositories)
starts in each repository. Nothing else reads it: a fleet without the block
validates, plans and runs exactly as before, and `fleet run` says what to add.

```yaml
agents:
  default: claude # the worker of every repository that names none
  workers: # a worker is a command, written as a list
    claude: ["claude", "-p", "{prompt}"]
    codex: ["codex", "exec", "{prompt}"]
    antigravity: ["agy", "-p", "{prompt}"]
  rules: .agents/worker.md # the default
repos:
  - url: acme/api
    ref: main
    agent: codex # this repository's worker; otherwise the default
    access: { github: { org: acme } }
```

| Key       | Type                         | Default             | Meaning                                                                                                                                                                                                                                                                              |
| --------- | ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `default` | worker name                  | (**required**)      | The worker a repository gets unless its entry names another. Must be a key of `workers`                                                                                                                                                                                              |
| `workers` | map of name to argument list | (at least one)      | The workers. A name is lowercase letters, digits, `-` and `_`. The engine knows no worker by name: whatever the list says is what runs                                                                                                                                               |
| `rules`   | file path in this repository | `.agents/worker.md` | The file whose text opens every worker's prompt: the rules a worker follows. Read from the HQ folder, else from the root of the repository that holds it (a copy of `hq` keeps it there); never outside the repository. `fleet run` fails naming the path when the file is not there |

A worker is an **argument list, never a command line**: the first item is the
program (a name found on the `PATH`, or a path), every other item is one
argument exactly as written. Nothing is joined into a string and no shell
reads it, so an argument may hold blanks and quotes and they stay text.

- The program is letters, digits and `. _ + @ / -` only, and does not start
  with `-`. A blank, a quote, `$`, a backtick, `;`, `|` or `&` is refused:
  arguments are the list's other items.
- Two slots, and only two. `{prompt}` is replaced by the prompt's text;
  `{promptFile}` by the absolute path of the file that holds it. Any other
  `{name}` is refused, and at least one argument must name a slot (a worker
  that is never given its prompt has nothing to do).
- No item holds a line break or another control character.

This block is **code execution by configuration**: `fleet run` starts these
commands with the rights of whoever runs it. Review a change to it the way
you review a change to a workflow.

## Adding a repository

A repository joins the fleet by describing itself; nothing about it is written
into HQ. Three steps:

1. **List it here.** Add an entry to `repos:` with its URL, the ref to track and
   who may open it:

   ```yaml
   repos:
     - url: https://github.com/acme/billing
       ref: main
       access:
         github: { org: acme }
   ```

2. **Describe it in the repository.** A standard
   [dev-container file](devcontainer.md) at `.devcontainer/devcontainer.json`
   (its settings under `customizations.orchestrator`), and, for anything it
   deploys, `orchestrator.config.ts` for its own
   [environments](environments.md). A repository with no dev-container file is a
   workspace clone, not a container.
3. **Give it its pipelines.** A repository that follows the [standard](standard.md#the-pipeline) renders
   its own workflows from `standard.values` in `orchestrator.config.ts`; `hq init --profile repo` writes
   them with the rest, and an existing repository sets `deploy: true` and runs `hq standard sync --write`.
   The workflows check out the engine at one pinned commit and run its actions, so nothing is called across
   repositories and the one secret is `REPLICATOR_STATE_TOKEN`:

   ```ts
   standard: {
     profile: "repo",
     values: { engineRef: "<40-character commit>", deploy: true, stateAccount: "<account id>" },
   },
   ```

The next `fleet-sync` adds it to every pod. The `entry` field of the pod
workflow takes any enabled container entry in this file as `owner/name`, and
names the valid ones when it is given another.

## Reaching your repos

A pod has ONE address on your private network and ONE public name. The
onboarding card (the job summary of your `provision`) prints all of this
for your own pod; the shape, for an engineer `alice` on the host above:

| Port   | Reaches                                  |
| ------ | ---------------------------------------- |
| `22`   | the **selected** member, whichever it is |
| `2201` | `shop`                                   |
| `2202` | `api`                                    |

```
ssh developer@dev-alice                # :22 → the selected member → its tmux session
ssh -p 2201 developer@dev-alice        # shop, whatever is selected
ssh -p 2202 developer@dev-alice        # api
mosh developer@dev-alice               # the selected member
scp -P 2202 file dev-alice:~/api/
```

Every member runs its own ssh service on its port, authenticates you with
its own entry's `access.ssh.keySource`, and drops you into its `workspaces`
tmux session at the shared root — where a session works across every
repository. Every repository of the pod is a tmux session of its own,
named by the repository and opened in `/workspace/<name>` (so `cd ..` is
the root): this member's own session runs the Procfile's processes, each
other one holds a login shell in its directory. `prefix s` lists them,
Alt+Left/Right steps between them, `prefix Tab` returns to the last one,
and the right of the status bar reads `<you>@<member>`;
`services.tmuxSession` names the session of a standalone container only.
The pod shares one host key,
so a switch never changes what your client sees. The card also prints a
`~/.ssh/config` block so each member has a name of its own:

```
Host dev-alice
  HostName dev-alice
  User developer
Host dev-alice-shop
  HostName dev-alice
  User developer
  Port 2201
```

## Switching

`select` moves the public name (the apex and the port names) and the
port-22 front door to one member. Nothing restarts; established ssh
sessions keep their connection; only the next `ssh dev-alice` lands on the
new member.

```mermaid
sequenceDiagram
  actor A as alice
  participant API as member api
  participant SHOP as member shop
  participant P as public name
  Note over P: shows api
  A->>API: factory-select shop
  API-->>P: route + port 22 now point at shop
  Note over P: shows shop — a few seconds, nothing restarted
  A->>SHOP: ssh dev-alice (port 22)
  Note over API: still running, no public route<br/>ssh -p 2202 reaches it
```

Three ways, one result:

- **From the app**: the Pod screen's DEV URL section (one tap per dev
  container), or `/select <name>` in a DM with your pod's agent. The agent
  runs the pod's own `factory-select`, so nothing new holds a credential,
  and only the pod's owner can switch it.
- **From inside any member**: `factory-select <name>` (`factory-select`
  alone lists the members and the current selection). No credential leaves
  the host; a member can only pick from its own pod.
- **From the workflow**: `action: select`, picking the dev container from
  the `entry` list (the fleet's container entries; `current` keeps what is
  shown, which is what a routine `provision` wants). The run
  then checks that the public name answers 200 on the member's `health`
  path and that port 22 reaches it.

The member that is not selected keeps running, and its public PORT names
keep answering (a public port label belongs to one member of the pod, so
nothing contends for it); only the apex — and the path-routed ports on it —
moves with the selection. DNS never changes on a switch: every member's
public names are published once, at provision.

## Who may open a pod's names

Every public name of a pod — the apex and each port name — is behind the
same GitHub sign-in as the app. The host's ingress asks the coordination
server before every request; a browser without a sign-in **for that name**
is sent to the app (`https://app.<zone>/auth/pod`), which hands it a
single-use ticket back to the pod's name, where it becomes a cookie for that
name alone, good for twelve hours and ended early when the person loses push
access to the fleet's repositories. Nothing of the app's own session reaches
a pod: a pod serves whatever its developer's checkout serves, and a cookie
shared across the zone would be a token every pod could read
.

A member opts one port out of the gate with `auth: none` in its own file
(`docs/devcontainer.md`, "Who may open a public port") — for a webhook or
callback target no browser sign-in can precede. The port a member's
`services.s3.public` names is open by default, a presigned URL being its own
authorisation. The gate is the host's: the fleet declares nothing, and the
coordination server learns the zone (the host's first DNS zone) and the
app's origin (`https://app.<zone>`) from the host spec at converge.

## Keeping a host converged: `fleet-sync`

`fleet-sync` (the daily job from `sync.schedule`, or on demand) converges
**every pod on the host** to the fleet file. For each pod, each repository
in the fleet is compared with what the pod holds:

```mermaid
flowchart LR
  r["A repository in the fleet…"]
  r --> u["unchanged, or only its sha moved"] --> ku["member keeps running<br/>same container, same session"]
  r --> c["its dev-container file changed,<br/>or a new image was published"] --> rc["member keeps running, reported <b>stale</b><br/>the engineer's own provision applies it"]
  r --> a["added"] --> j["joins every existing pod<br/>nobody re-dispatches provision"]
  r --> d["removed or disabled"] --> l["member leaves every pod<br/>storage kept, its public names pruned"]
  r --> n["no longer allowed for this person"] --> o["left out of their pod<br/>never torn down"]
```

A repository that leaves the fleet leaves its files and databases in each pod, in case it comes back. To delete them
from one person's pod, and nothing else in it:

```bash
hq pod storage remove <repository> --host <id> --user <login>    # lists its volumes
hq pod storage remove <repository> --host <id> --user <login> --confirm "remove <repository>"
```

There is no backup. It is refused while the fleet file still lists the repository.

Three rules protect people. `fleet-sync` **never restarts a running
container** — nobody consented to that: a member whose dev-container file
changed, or whose image the run pulled past (a new release), keeps running
and its pod is reported `stale`, naming the container and why; the
engineer applies it with their own `provision`, when it suits them. A
moved commit alone is never a change — the clone lives on the member's
storage and `sync` fast-forwards it. A pod whose owner **cannot be
checked** (the lookup failed rather than answered "no") is reported as
failed and nothing runs on it. And someone allowed for nothing is
**skipped and reported**, never torn down unless the fleet's owner opted in
— otherwise offboarding is an admin's explicit `teardown` with `user:`
([Quickstart](quickstart.md#what-each-action-does)). The run summary lists
every pod with its members, their shas and ports, the selection and the
outcome.

### Pods that sleep

A pod nobody uses still holds memory. With `sync.sleep` the host itself looks at every pod once a minute and
puts one to sleep when nothing of it was in use for some time:

```yaml
sync:
  sleep:
    afterMinutes: 60 # default
```

That is all it takes: the next `hq fleet sync --host <id>` turns it on. `hq fleet sleep --host <id>` shows every pod: when
it was last in use and by what, what kept it awake lately, and when it goes to sleep if nothing uses it. `sleep: {}` takes every default.

A sleeping pod is stopped, never removed. Its network container keeps running, so its name and its ssh port stay; its
volumes and files are untouched. What ran in it is gone: a terminal, a development server and an open agent
conversation end as they do when a computer is turned off.

**In use** means any of these. What the host cannot measure counts as in use, so a pod is never stopped on a guess.

- Somebody is connected over ssh.
- A program started from a terminal still runs (a build, a test, an agent's command), for three times `afterMinutes` at
  most: a development server left open does not hold a pod for good. A chat agent at work on a message is
  one of these. The pod's own windows (`sync`, `watchdog`, `library`) are not.
- An agent waits for its owner's answer, for as long as the question is open.
- A `hq pod run` is in the pod.
- A page of its web address is open, on a port behind the sign-in.
- Its containers use more than half of one processor, or receive more than 1 MiB a minute.
- Its owner asked for it: `hq pod keep-awake --host <id> --user <login> --for 4h`.

**It wakes** on the first ssh connection, which waits until the pod is up and then goes on (`wakeOnSsh: false` turns that
off); when a signed-in person opens its web address, whose page loads once the app answers (`wakeOnWeb: false`); when its
owner writes to its agent, which answers once the pod is up, a minute or two later (`wakeOnMessage: false`); on `hq pod wake`, `hq pod run`, and a provision, sync or switch from the command line or the app; and at a time of day, if you set one:

```yaml
sync:
  sleep:
    mode: stop
    wake:
      at: "08:30"
      days: [mon, tue, wed, thu, fri] # default
      timezone: America/Sao_Paulo # default UTC
```

A tab left open does not wake it: it shows that the workspace is asleep, with a link that wakes it. A port with `auth: none`
wakes nothing, since anybody can reach it. A message wakes it when its owner, or another agent of theirs, writes it in the
agent's channel or names the agent; somebody else's does not.

`fleet-sync` installs the timer, changes it when the file changes, and leaves a sleeping pod asleep: its row says `asleep`
and it is converged by the first run after it wakes. The owner's access is still checked, and the pod of a person who is no longer
allowed is closed, asleep or not. Remove `sleep` and the next run wakes every pod and takes the timer away. The host needs
systemd.

| Key             | Type                      | Default | Meaning                                                                                               |
| --------------- | ------------------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `afterMinutes`  | whole number, 10 to 10080 | `60`    | How long nothing of the pod must have been in use                                                     |
| `mode`          | `stop` or `watch`         | `stop`  | `watch` stops nothing and only writes down what it would do                                           |
| `wakeOnSsh`     | true or false             | `true`  | The first ssh connection wakes the pod                                                                |
| `wakeOnWeb`     | true or false             | `true`  | A signed-in person who opens its web address wakes the pod                                            |
| `wakeOnMessage` | true or false             | `true`  | A message its owner writes to its agent wakes the pod                                                 |
| `wake`          | `at`, `days`, `timezone`  | —       | Wake every sleeping pod at a time of day                                                              |
| `stopServer`    | true or false             | `false` | With `mode: stop`: the server stops itself once every pod on it has slept for fifteen minutes (below) |

**The server too.** Sleeping pods free memory, not money: the server is billed all the same. On AWS a stopped server
is not billed for its machine (its disk and its address are), so there `stopServer: true` lets the server stop
itself once every pod has slept for fifteen minutes and nobody is signed in to it. Nothing on a stopped server can wake it: `hq host wake
--host <id>` starts it, with the host's AWS keys, and then the pods wake as above. It is refused with `wake`, on a host that runs the gateway, and on a cloud that bills a
stopped server as a running one.

### When a person is no longer allowed

The first run that finds that **no entry allows** a pod's owner writes that
down in the pod's own record, with the date. Every later run reports how
long it has been: "unauthorised for 9 days (since the day it was first seen)". A lookup that
fails (GitHub unreachable, no installation) is never taken for an answer: it
is a failed row and nothing is recorded. When the person is allowed again,
the next run converges the pod as usual and the note is gone.

By default the pod is also **closed**: the run stops every container of the
pod and removes nothing, so the person's connection ends and the pod stops
using the server, and its storage, names and record stay. Every later run
stops it again if anyone started it. When the person is allowed again, the
next run starts it as usual. A fleet that only wants the report says
`offboard: report`, and a fleet that wants pods of people who left to go away
says so:

```yaml
sync:
  offboard: teardown
  offboardAfterDays: 14 # default
```

Once the owner has been unauthorised for `offboardAfterDays` days, the run
removes the pod the way a `teardown` does: containers, public names and the
tailnet device go, storage stays unless a member's own file says otherwise.
Running it again finds nothing left to remove.

**What happens to a connection before the next run.** A pod asks for the
person's public keys on every connection, from the key source the file names
(by default their GitHub keys), and the person's keys do not depend on their
organisation membership. So a person who left can still connect to their pod
until the next `fleet-sync` closes it, which is at most a day with the daily
schedule, and only if they are still on the tailnet. Removing them from the
tailnet and from the fleet's `users` list is the same-minute step; closing
the pod is what makes the removal complete.

### A removal that did not finish

A `teardown` or `purge` marks the pod's record as being removed before it
takes anything down, and deletes the record last, once the public names and
the tailnet device are gone. If a run stops halfway (the DNS service refused,
the runner died), the pod shows as **half removed**: `provision`, `sync` and
`select` refuse it and say to run `teardown` again, and the next `fleet-sync`
finishes the removal by itself. A pod that was removed while a `fleet-sync`
was queued is reported `gone` and never rebuilt.

An engineer's own `sync` is the same idea for one pod: every member
fast-forwards its clone and re-runs its `updateContentCommand`, every
workspace pulls — fast-forward only, never a reset, so a commit you made in
a workspace clone is never lost.

## Discovery: a rule instead of a list

A fleet of twenty repositories does not have to name each one. A `discover`
rule lists an organisation's repositories and expands to entries when the
file is read:

```yaml
discover:
  - org: acme
    topic: orchestrator # only repositories carrying this topic
    exclude: [acme-handbook, "legacy-*"] # names or globs
    autoJoin: join # `plan-only` (the default) shows, never starts
    access:
      github: { org: acme }
repos:
  - url: acme/billing # an explicit entry always wins: its own ref, owner, pod settings, `enabled: false`
    ref: release
    access:
      github: { org: acme }
```

| Key                                       | Default                         | Meaning                                                                                                                                                                              |
| ----------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `org`                                     | — (required)                    | The organisation (or user) whose repositories are listed. Archived repositories are never taken                                                                                      |
| `topic`                                   | every repository of `org`       | Only repositories carrying this topic. Without it, `exclude` is how you narrow the rule                                                                                              |
| `exclude`                                 | none                            | Repository names or globs (`*`, `?`), matched against the name and against `owner/name`                                                                                              |
| `ref`                                     | the repository's default branch | The ref every discovered entry is read at                                                                                                                                            |
| `access`                                  | — (**required**)                | The same block an entry has: who may hold a pod with these repositories                                                                                                              |
| `devcontainer`, `enabled`, `owner`, `pod` | as on an entry                  | Applied to every discovered entry (`pod.sshPort` cannot be pinned for a whole rule)                                                                                                  |
| `autoJoin`                                | `plan-only`                     | `plan-only`: the run lists what the rule found and adds no entry — nothing is read or started, so a topic drifting cannot start a container. `join`: they are entries like any other |

An expanded entry equals the entry you would have written by hand: same ref
rules, same file read at the sha, same ssh port. Entries keep a stable order —
explicit ones in file order, then each rule's repositories by name — and ports
follow the pod's record (see "Many repositories"), so a repository that gains
the topic takes the next free port and moves nobody. If two rules list one
repository, the first keeps it; an explicit entry beats every rule.

`hq validate` and `hq plan` print each rule's expansion
(`discover acme topic orchestrator: 5 found, 2 joined, 3 pending (autoJoin: plan-only)`),
list the entries a rule added (`discovered`), and carry `"source":
"explicit"|"discovered"` on every row of `--json`. `--offline` cannot list an
organisation: the rule is reported as not expanded.

**A listing that fails removes nothing.** A rule whose listing cannot be read
(not found, a server error, a redirect, an empty answer, something that is
not a repository list) is reported **unreachable** and treated as unknown, not
as "no repositories". `fleet-sync` keeps every member the pods already hold
from that organisation, pinned at the commit they were last converged at, and
says so; a developer's own `provision`, `sync` and `select`, and a host
`converge` (which admits people by the fleet's repositories), stop with the
same message instead of shrinking a pod or the sign-in. When the listing
answers again, a repository that lost the topic leaves every pod like any
removed member (its storage is kept).

## Fleet status

`hq fleet status [--host <id>] [--json]` shows every entry once, and
changes nothing:

```
fleet .hq/factory.yml (host dev-host): 5 entries, 3 pod(s)

owner platform
  acme/web@main → a1a1a1a · container · explicit · ssh :2201 · behind · 1/2 pod(s) current · last sync 2026-11-11T05:20:00.000Z
  acme/api@b2b2… · container · explicit · ssh :2202 · in sync · 3/3 pod(s) current
no owner
  acme/notes@main → c3c3c3c · workspace · explicit · not provisioned
  acme/found@main · container · discovered · pending
discover acme topic orchestrator: 2 found, 1 pending (autoJoin: plan-only)
```

Each row has its owner (rows are grouped by it), kind, the commit its ref
resolves to, whether it was written or discovered, and its ssh port. With the
host's pod records it adds how many pods hold the entry, how many of those are
at the current commit (`in sync`, `behind`, `not provisioned`), and when the
host last wrote a pod's record, which is the last provision, `fleet-sync` or
select. A repository a pod still holds that the fleet no longer lists is
`departed`; one held while its organisation's listing cannot be read is also
marked `UNREACHABLE listing` and is not reported as removed. An entry whose
dev-container file does not resolve is `unreadable` with the reason, a
`plan-only` find is `pending`, a disabled entry `disabled`.

`--offline` reads the fleet file alone (no repository, no host); `--no-records`
reads the repositories but does not ask the host. Neither writes anything.

## An isolated member

Every member of a pod shares one network namespace (`net`'s), which is why two
members cannot both own `5432`, run nested containers or hold the same port number.
`repos[].pod.isolated: true` takes one member out of it. **Experimental:** it is built and tested against the
rendered files and has not run on a real pod ([Known limits](known-limits.md#what-is-experimental)).

```yaml
repos:
  - url: acme/web
    ref: main
    access: { github: { org: acme } }
  - url: acme/lab
    ref: main
    access: { github: { org: acme } }
    pod: { isolated: true }
```

- **Its own namespace.** The member has its own address, so it may own `5432`
  and `6379` (its database, Redis and object store join it, not `net`), declare
  a port number another member also uses, and run nested containers (the isolating
  runtime, on a host that has one). `validate` skips the shared-namespace
  checks for it and still refuses two public port names alike across the pod.
- **Reached with a jump host.** It has no `:22` on the pod's tailnet address.
  The card prints `ssh -J <user>@<pod>:<port> -p <sshPort> <user>@<address>`
  and the ssh config entry carries `ProxyJump` through a shared member.
- **Its ports route to it.** Every non-default public port keeps its own
  hostname behind the sign-in, routed to the member's own container. Its default
  port is not published at the apex: the apex and the `:22` front door belong to
  a member of the shared namespace, so `select` and `--entry` refuse an isolated
  member and `pod.default` may not name one.
- **Still behind the proxy.** The pod's egress network stops having a gateway
  (`internal`), and only the proxy is also on an outbound-only network, so the
  proxy is the member's only way out (DNS is the proxy too). `net` stops
  forwarding and allows exactly one more destination: each isolated member's
  sshd (`address:port`) for the jump. The proxy must be on
  (`egress.proxy.enabled: false` is refused), the member keeps the capability
  drops and `no-new-privileges` (except under the isolating runtime, like the
  single container), and `provision` tries a literal public address from it,
  which must refuse.
- **Limits.** Adding or removing the first or last isolated member recreates
  `net` (its environment and compose change), which a plain `provision` does and
  the unattended sync only reports. Members of the shared namespace and isolated
  ones can reach each other's ports (one person, one trust domain). `features.mosh`
  is not for an isolated member.

## One pod per person per team

A team is a fleet: one `.hq/factory.yml`, the host or hosts it names, and the gateway they run. A person who is in two
teams is the same GitHub login in two fleets, and holds **one pod per team**. Each pod holds all of that team's
repositories, with that team's secrets, egress rules and tailnet tag, so two teams never share a container.

The pod is named by its project, the first label of `pod.hostnames.default`, and it appears on your tailnet under
`pod.tailscale.hostname`. Two fleets that both keep the default `dev-{user}` would name the same pod. Put the
team in both templates:

```yaml
pod:
  default: acme/app
  hostnames:
    default: dev-{user}-acme.{zone}
    port: "{port}-dev-{user}-acme.{zone}"
  tailscale:
    hostname: dev-{user}-acme
```

The second team writes `-beta` in the same places. Alice then has `dev-alice-acme` and `dev-alice-beta`: two
containers, two tailnet devices, two sets of public names, and two pod records that never meet. A team that is
the only one on its account and tailnet can keep the defaults.

Inside one team a person has one pod, on the one host the `place` rules name. To move them, `teardown` on the old
host, change the rule, then `provision` on the new one; `provision` refuses a host the rules did not choose and
says so. [Two teams on one account](#two-teams-on-one-account) shows the check that catches two fleets which
would name the same pod.

## Two teams on one account

Two teams can run on one cloud account, one tailnet and one DNS zone. Each team is its own fleet, with
its own `.hq/factory.yml`, its own host spec and its own gateway. What the two share is the account around them, and a
name there can belong to one team only. [Several teams](teams.md) is the guide for the whole setup: the two ways to separate teams,
a person in two teams, boards and a gateway cluster.

`hq validate` reads one fleet, so it cannot see the other. `--against` reads both:

```sh
hq validate acme/.hq/factory.yml --against beta/.hq/factory.yml
```

It reads the two fleet files and the host specs they name, compares every name each one writes, and exits `1`
with one line per clash. Each line names both files, the field each one writes the value in, and what to
change. Nothing is read from GitHub and nothing is changed. Give it a third fleet with a second `--against`;
every pair is compared.

What each team keeps to itself:

| What                                               | Where the team writes it                                                          | A clash means                                                                                                                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| The pod project, the first label of the pod's apex | `pod.hostnames.default`                                                           | One login in both teams would hold one pod record that both teams rewrite. Applies where the two hosts keep their state in one place. |
| The pod's tailnet device                           | `pod.tailscale.hostname`                                                          | Two pods of one login ask for one device name.                                                                                        |
| Public names in one zone                           | `pod.hostnames.default`, `pod.hostnames.port`, an entry's `hostnames`             | A DNS name points one place.                                                                                                          |
| The gateway's public name and the app origin       | `gateway.host`, and `dns.zones[0]` (the app origin is `https://app.<first zone>`) | Two sign-ins would meet on one origin.                                                                                                |
| The state stack                                    | `state.app` and the host `id`                                                     | One host's stack and stored secrets would be written from two fleets.                                                                 |
| The host's name                                    | `id`                                                                              | The tailnet device and the DNS ownership tag `managed-by=factory/<id>` would be shared.                                               |
| The cloud resource names                           | `namePrefix`                                                                      | The second server, key and firewall would find the first team's.                                                                      |
| The gateway cluster                                | `gateway.cluster.bucket` (its prefix) and the stored key's name                   | Two gateways on one prefix are one gateway.                                                                                           |

Teams on one bucket each use their own prefix and their own 32-byte key: the same bucket is fine, the same
prefix or the same stored key is not.

The fix is in the team's own files, a literal that says whose it is, as in [One pod per person per
team](#one-pod-per-person-per-team) and in the host spec:

```yaml
# acme/.hq/factory.yml
pod:
  hostnames:
    default: dev-{user}-acme.{zone}
    port: "{port}-dev-{user}-acme.{zone}"
  tailscale:
    hostname: dev-{user}-acme
```

```yaml
# acme/.hq/hosts/acme.yml
id: acme-hel1
namePrefix: acme-dev
state:
  accountId: 1234567890abcdef1234567890abcdef
  app: acme-hosts
```

The second team writes `beta` in the same places. Then `hq validate acme/.hq/factory.yml --against
beta/.hq/factory.yml` prints `no collisions between 2 fleet files` and exits `0`.

The host spec names no tailnet, so the check takes the two fleets to share one, and it takes them to share the
cloud account unless a spec says otherwise: a state in another cloud account, another AWS region or
another `state.app`, or a zone of its own, is not shared. Run it from the folder that holds both fleets, before either team converges. The flags and exit codes are
in the [command reference](cli.md#validate---against).

## Placing people by GitHub team

A `place` rule can name a GitHub team instead of a list of logins. The people in the team change in GitHub, and the
fleet follows, without an edit to `.hq/factory.yml`.

```yaml
version: 1
hosts:
  eu: ./hosts/eu-1.yml
  us: ./hosts/us-1.yml
place:
  - host: eu
    team: acme/platform # every member of the platform team
  - host: us
    team: acme/product
  - host: us # the default: everyone no rule above names
pod:
  default: acme/web
repos: [...]
```

A rule has `users`, or `team`, or neither, never both. Write two rules to name a team and some extra logins. A
team is `org/slug`: the organisation, then the team's slug as it appears in
`github.com/orgs/<org>/teams/<slug>`. Case does not matter.

- **First match wins.** The rules are read from the top. A person in two teams gets the first rule that matches,
  so put the rule that should win first. A rule with neither `users` nor `team` is the default and is last. A
  login that no rule places is refused, and the message says to add a `users` entry, a team, or a default rule.
- **A team's members are the people GitHub lists in it.** A person who leaves the team is placed by the next matching rule from the next
  run; their existing pod stays where it is and is reported as `misplaced` until you move it (`teardown` on the
  old host, then `provision`).
- **The App needs one permission.** Members are read with the GitHub App the fleet already uses to check an
  organisation. For a team rule it needs the organisation permission "Members: read" and must be installed on
  the team's organisation. The App's id and key are the stored values `gatewayAppId` and
  `gatewayAppPrivateKey` of the first host in `hosts` (or the names that host's `gateway.appFrom` gives).
- **When the members are read.** Once per run, before any host is opened: every verb that places a person
  (`provision`, `sync`, `teardown`, `purge`, `select`, `access-check`) and `fleet sync` read each named team a
  single time, in pages of one hundred, and use that answer for the whole run. A fleet whose rules name no team
  makes no call.
- **What is refused.** A team that cannot be read (GitHub answers 403 or 404, or cannot be reached) refuses the
  run before any host is opened, and the message names each team and, for 403 and 404, the missing permission or
  installation. The run is refused as a whole because a guess for one team would put a pod on the wrong host.
  A rule with both `users` and `team` is refused by `validate`, as is a team that is not written `org/slug`.
- **Offline.** `validate` checks the shape of a team rule and reads no team. `fleet list` and
  `fleet status --offline` do not need the network.

## Many repositories

A pod scales to twenty repositories without any of them naming another.

**Ports stay put.** A repository's ssh port is recorded in the pod the first
time the pod sees it. Adding a repository anywhere in the file, reordering
the file, or disabling an entry changes no other member's port; the new one
takes the lowest port nobody has held. Removing a repository retires its
port for good — adding it back later is a new entry with a new port — so a
saved ssh command never reaches someone else's repository. A pod created
before this rule keeps the ports its members already run on.

**Port names per repository.** By default a public port name belongs to one
member (`hostnames.portScope: shared`), because the name alone makes the
public hostname. With twenty independent repositories, "app" and "api" will
repeat. Set `hostnames.portScope: member` and write the hostname template
with `{repo}`:

```yaml
pod:
  hostnames:
    port: "{port}-{repo}-dev-{user}.{zone}"
    portScope: member
```

Two repositories that publish `app` now answer at `app-one-dev-alice…` and
`app-two-dev-alice…`. The single public name still belongs to the selected
repository, a hostname that two members would still render alike is
refused, and the names are published once for the whole pod. Existing
fleets keep `shared` and their current URLs.

**Only what you work on runs.** Most repositories in a large fleet are read,
searched and edited, not run. Mark them:

```yaml
repos:
  - url: acme/web # always running (the default, `start: auto`)
  - url: acme/billing
    pod: { start: on-demand } # a clone until you select it
  - url: acme/handbook
    pod: { start: clone } # a clone, never a container
pod:
  maxMembers: 4
  enforceBudget: true
```

An `on-demand` repository is validated like any member (its ports and names
are checked and reserved), but no container exists until an engineer selects
it: `select` starts that one container, moves the public name to it, and
recreates nothing else. It stays running until the pod is rebuilt without it
(`provision`, which keeps started members). Until then it is a clone in the
shared root, and its checkout is mounted in every member as usual. A `clone`
entry never starts and its dev-container file is never read.
`maxMembers` counts what runs; with `enforceBudget` the summed
`hostRequirements` of what runs must fit the host or the pod is refused.

**What an agent in a pod can do.** A coding agent runs as the developer user,
so what that user can do is what a prompt-injected agent can do. Three fields
narrow it. Every container also drops all Linux capabilities but the few it
needs (only the pod's network container keeps `NET_ADMIN`, and no member can
open a raw socket) and every pod service has a process cap, whatever the
fleet file says.

```yaml
pod:
  sudo: none # not even a setup script the agent edits can be root in its container
  tailnet: deny # and cannot reach your machines or the host over the private network
  limits: { memory: 8g, cpus: 2 } # one runaway build cannot starve the host
```

`provision` proves the first two from inside each member, as the developer
user, and fails when a new connection to the private network still opens or
`sudo` still runs in a terminal. It also tries the server's own addresses from each member
(the pod's network gateway, the cloud's metadata address, the server's public
address and, unless `tailnet` is `allow`, its private-network address) and fails
when any of them opens. One name the pod's proxy allows must still open, so a pod
with no way out at all cannot pass as a proof. A pod image from before the fields
were added is told so in a warning instead, because nothing in it could enforce
them.

## The HQ: working across the repositories

Your HQ is your own copy of the `hq` repository, cloned next to your projects. Its `.hq/` folder holds `factory.yml`, the host specs in `hosts/` and the rules
every agent reads first ([the HQ](hq.md)). By default the repositories the file lists are directories **next
to your HQ**, each under its name (the last part of its URL, in lower case):

```
<any folder>/
  <repo>/.hq/ factory.yml, the rules and skills every agent reads
  api/         acme/api
  shop/        acme/shop
```

A pod has this shape already (every repository at `/workspace/<name>`), and a
laptop gets it from one command, so the same commands work in both and, unless
[the layout](#where-the-checkouts-are-workspace) says otherwise, a
sibling is always `../<name>` from the repository's root. Run them from the repository:

| Command                      | What it does                                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `hq fleet list`              | Every entry: its path, whether it is checked out, its rules files, its worker. Reads the file and the disk only                         |
| `hq fleet clone [--pull]`    | Clones the missing ones, by default next to the repository. Never touches a directory that exists; `--pull` fast-forwards, nothing else |
| `hq fleet exec -- <command>` | Runs one command in every checked-out sibling, a few at a time, and reports each result                                                 |
| `hq fleet run --task <file>` | Starts one worker per sibling with the same rules and task: the commands of the [`agents`](#agents-which-command-a-worker-is) block     |
| `hq validate --siblings`     | The fleet check on what is on disk: each repository's dev-container file is read from its checkout, not from its ref                    |

Options and exit codes: [the command line](cli.md#the-hq-and-its-siblings).

### Which of a repository's skills the HQ links: `skills`

`hq skills sync` links the skills of every repository into the HQ as `<repo>--<skill>`, so an agent that starts in the
HQ sees them all. A repository with many of them, or with its own copy of a skill the HQ has, fills that list. An
entry's `skills` keeps it short, one way or the other:

```yaml
repos:
  - url: https://github.com/acme/shop
    skills:
      except: [setup, "scaffold-*"] # everything but these
  - url: https://github.com/acme/docs
    skills:
      only: [publish] # these and no other; [] links none
```

A name is a skill's folder; `*` stands for any run of characters. It is a filter of links and nothing else: an agent
that works in the repository itself reads every skill there. Without it, all are linked.

### Where the checkouts are: `workspace`

Side by side is the default and needs nothing written. A fleet whose
repositories live somewhere else says so in an optional `workspace:` block:

```yaml
workspace:
  root: ../repos # a folder relative to this file's folder, `.hq/`; default `../..`
  paths: # only for a checkout whose folder is not its name
    api: services/api-server # relative to root
```

| Key     | Meaning                                                                                                                                                                                                         |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `root`  | The folder that holds the checkouts, relative to the folder of the fleet file, `.hq/`. `../..` (the default) is next to the repository; `../repos` is inside it; `../../..` is two folders above the repository |
| `paths` | A map from a member name (what `fleet list` shows under NAME, in lower case) to a folder relative to `root`. A repository it does not name is `<root>/<name>`                                                   |

Three layouts, with `api` as the example, written from the root of the repository:

| Layout         | `workspace:`     | `api` is at |
| -------------- | ---------------- | ----------- |
| side by side   | none             | `../api`    |
| nested         | `root: ../repos` | `repos/api` |
| two folders up | `root: ../../..` | `../../api` |

A nested root must be ignored by the repository's git: put `repos/` in its
`.gitignore`. `hq standard check` reports a nested root that is
not ignored, and `fleet clone` refuses to clone into a folder git does not
ignore or one that holds tracked files.

**One person's layout.** The disk of one person is not the team's decision, so
a person can say another place, narrower, without touching the fleet file.
From the weakest to the strongest:

1. `workspace` in the fleet file (the team's)
2. `workspace` in `.hq/hq.local.yml`, a file beside the fleet file that is never
   committed (put it in `.gitignore`). It holds `workspace` and nothing else:
   any other key is an error, so the file cannot change what the team runs.
   Its `root` may also be an absolute path, and its `paths` are merged with
   the team's by name, the person's winning
3. the `HQ_WORKSPACE_ROOT` environment variable
4. the `--workspace-root <dir>` flag of `fleet list`, `fleet clone`,
   `fleet exec`, `fleet run`, `repo new` and `validate --siblings`

The strongest that is set wins for the root. A flag or a variable is a folder
as typed, relative to the current folder. With none of them, the checkouts are
next to the repository. `paths` always apply under whichever root won.

A pod ignores `workspace` entirely: every repository there is
`/workspace/<name>`, whatever the layout of a laptop.

**Finding the fleet file.** Every verb finds `.hq/factory.yml` from the root of your HQ, from any folder under it, and from a linked
worktree of it (the search stops at the top of the git work tree, never above it). `standard check` and `standard sync` run from the root too.
A team that wants the checkouts inside your HQ says `root: ../repos` and ignores `repos/` in its `.gitignore`.

**Which agent files the engine writes: `agentFiles`.** The default is `pointer`. Say
`none` in the fleet file to choose another:

```yaml
agentFiles: pointer # pointer | none
```

| Mode      | Written and checked                                                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pointer` | The HQ folder's own `AGENTS.md`, the engine's skills and `.agents/worker.md`, all in `.hq/`. The repository's own rules file must name `.hq/AGENTS.md` (its `CLAUDE.md` when both files exist); the engine never edits it |
| `none`    | Nothing: no agent file is written or checked                                                                                                                                                                              |

`standard sync` prints the one line the repository's rules file needs, and `standard check`
names the file it belongs in. A repository with neither `AGENTS.md` nor `CLAUDE.md` gets an
`AGENTS.md` at its root that names `.hq/AGENTS.md`.

**What an agent may read.** The folders the team's layout puts the checkouts in, as relative
to `.hq/`, are `layout.readable` in `fleet list --json`: `../../` side by side, nothing for a
nested root (it is inside the repository), the root's own path otherwise. A tool that limits
what an agent may read can take the list from there.

**The checkouts in a task folder.** A tool that gives each task a folder with a
worktree of every repository puts the HQ's worktree beside the others, so the
default layout already finds them. A folder that holds only some of the
repositories reports the others as not checked out; `fleet exec` and
`fleet run` then exit 1 unless `--allow-absent` says that is expected, and
nothing falls back to the main checkouts. A tool whose folders are not side by
side sets `HQ_WORKSPACE_ROOT` in its setup script and copies the git-ignored
`.hq/hq.local.yml` into the worktree the way it copies other ignored files.

**The check for a change that spans repositories.** A change to a
repository's dev-container file is checked against the whole fleet before it
is pushed:

```sh
hq validate --siblings
```

It runs the same refusals as the plain check (two members on one port, a
name used twice, a request outside the entry's `allow`), over the files as
they are on disk, committed or not. An entry that is not checked out is an
error naming where it was expected; `discover` rules are not expanded.

**The same task in every repository.** `fleet run` writes one prompt per
repository and starts that repository's worker in its checkout:

```sh
hq fleet run --task tasks/rename-flag.md --skill rename-checklist --dry-run
```

The prompt is the worker rules file (`agents.rules`), then, with `--skill` (a skill of
your own, here `rename-checklist`), the text of `.agents/skills/<name>/SKILL.md` in the HQ, then the
task file, each under its own heading. `--dry-run` starts nothing and prints,
for every repository, the directory, the exact command and the parts of the
prompt; the same fleet file, task and options print the same bytes every
time. A real run keeps each repository's prompt and the worker's output under
`.orchestrator/agents/<run>/` in the HQ, which is never committed.

## Refusals, in one place

A repository's own file is refused when it asks for more than its entry's [`allow`](#allow--what-the-repositorys-file-may-ask-for) grants (computed scripts, stored secrets, a pull token, egress secrets, shared resources), names its own `image.pull`, or carries text that is not what its field takes (a health path with shell syntax, a branch that is not a ref name, a backtick in a path regexp): the message names the field, or the line to add to the fleet file.

| Condition                                                                                                                                                             | Result                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `version` other than `1`                                                                                                                                              | error                                                                      |
| `host` neither a reference form nor a valid inline spec                                                                                                               | error                                                                      |
| neither `repos` nor `discover` listing anything, or the same repository twice (either spelling)                                                                       | error                                                                      |
| `url` not a repository URL or `owner/name`                                                                                                                            | error                                                                      |
| `ref` that is not a plain branch, tag or sha name (letters, digits and `. _ - / + @`; a blank, quote, `$`, backtick, `..`, a leading `-`/`/`, or a `.lock` suffix)    | error                                                                      |
| `devcontainer` absolute, climbing (`..`), or not `.json`                                                                                                              | error                                                                      |
| `access` missing, or `access.github` missing / with neither `org` nor `users`                                                                                         | error                                                                      |
| `access.tailscale.hostname` with an unknown placeholder or a dot                                                                                                      | error                                                                      |
| `sync.schedule` not five cron fields                                                                                                                                  | error                                                                      |
| `sync.sleep.stopServer` without `mode: stop`, with `wake`, on a host with the gateway, or where a stopped server is still billed                                      | error                                                                      |
| `sync.offboard` none of `report`, `close` or `teardown`, or `sync.offboardAfterDays` not a whole number of days                                                       | error                                                                      |
| any unknown key at any level                                                                                                                                          | error                                                                      |
| an `agents.workers` entry that is not a list, whose command holds a blank or a shell character, with a slot other than `{prompt}` and `{promptFile}`, or with neither | error                                                                      |
| `agents.default` or a `repos[].agent` naming no worker of `agents.workers`; `repos[].agent` without `agents:`                                                         | error                                                                      |
| a repository with no dev-container file at its ref (online)                                                                                                           | error                                                                      |
| a `ref` that cannot be resolved (online)                                                                                                                              | error                                                                      |
| `--offline`                                                                                                                                                           | warning — nothing fetched; a `repo:` host also skipped                     |
| `devcontainer: false` or `pod.sshPort` without a top-level `pod:`                                                                                                     | error — a workspace or a port means nothing without a pod                  |
| `pod.hostnames.*` without `{user}`, with `{repo}`, or not ending in `.{zone}`; `port` without `{port}`                                                                | error                                                                      |
| `pod.tailscale.hostname` without `{user}`, or with a dot                                                                                                              | error                                                                      |
| `pod.default` not listed, or naming a workspace (`devcontainer: false`, `pod.start: clone`) or an `on-demand` entry                                                   | error                                                                      |
| `pod.start: on-demand`/`clone` on a `devcontainer: false` entry, or `pod.start` without a top-level `pod:`                                                            | error                                                                      |
| `pod.isolated` on a workspace entry, an `on-demand` entry, `pod.default`, a `discover` rule, or with every enabled container entry isolated                           | error — an isolated member is never behind the apex or `:22`               |
| an isolated member with `egress.proxy.enabled: false`, or more than 100 isolated members                                                                              | error — the proxy is its only way out                                      |
| an isolated member's default port (it is not published at the apex)                                                                                                   | warning                                                                    |
| `pod.maxMembers` smaller than the number of `auto` entries (or, at provision, of what would run)                                                                      | error — lists the entries                                                  |
| `{repo}` in `pod.hostnames.port` while `portScope` is `shared`; `{repo}` in `pod.hostnames.default` always                                                            | error                                                                      |
| (online) `portScope: member` and two members' ports rendering to one hostname                                                                                         | error                                                                      |
| (online) `pod.enforceBudget` on and the members' summed `hostRequirements` over the host                                                                              | error                                                                      |
| two container entries on one ssh port (a pin colliding with a positional default counts)                                                                              | error                                                                      |
| `pod.sshPort` = `22` (the front door)                                                                                                                                 | error                                                                      |
| (online) `pod.sshPort` = `5432`, `6379`, `8079` or `9000` (the built-in services)                                                                                     | error — one database, one cache, one object store per pod                  |
| in a pod fleet, per-entry `access.tailscale`                                                                                                                          | warning — ignored; the pod has one address                                 |
| (online) `services.postgres`, `services.redis` or `services.s3` in two members                                                                                        | error — one database, one cache, one object store per pod                  |
| (online) a port **number** declared by two members, or equal to a member's ssh port                                                                                   | error — every declared port is a port of the whole pod                     |
| (online) a public port **name** declared by two members                                                                                                               | error — its hostname routes for every member at once                       |
| (online) a routed port left on the default `auth` (the sign-in) on a host with no `gateway:` block                                                                    | error — it would answer anyone; add the block, or `auth: none` on the port |
| (online) a member's name reserved (`net`, `redis`, `redis-rest`, `s3`, `s3-init`, `routes`, `egress`), all digits, or shared with another member or workspace         | error — `customizations.orchestrator.repo.name` renames it                 |
| (online) a workspace named like a file of the shared root (`agents.md`, `.claude`, …)                                                                                 | error — it would be mounted over that file                                 |
| (online) `pod.siblings` on and two members declaring different `remoteUser`s                                                                                          | error — one user is what makes a shared tree safe                          |
| (online) a member's name equal to any member's public port name                                                                                                       | error — one label space in the pod's routes                                |
| (online) a member's file declaring `hostnames` different from the pod's                                                                                               | error — the pod's templates name every member                              |
| (online) a member declaring the standard `docker-in-docker` feature                                                                                                   | warning — unavailable in a pod; the member runs without it                 |
| (online) the members' summed `hostRequirements` over the host                                                                                                         | warning                                                                    |
