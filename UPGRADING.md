# Upgrading

Each commit on `main` is one release. Its subject is `release <tag>`, its body lists the changes since the
release before it, and its last line names the source tag. The same list is the newest section of
[CHANGELOG.md](CHANGELOG.md).

## Take a release into your copy

If your copy was cloned from this repository:

```sh
git pull --ff-only        # the new release is the next commit
pnpm install --frozen-lockfile
pnpm run verify
```

If you keep your own changes in your copy, merge the release instead of pulling:

```sh
git remote add upstream https://github.com/<owner>/hq.git   # once
git fetch upstream
git merge upstream/main
```

Files you changed are merged by git like any other; the files the orchestrator owns (`orchestrator-deploy.yml`,
the engine, the image sources, the actions) are the ones a release changes. Keep your own repositories' files (`.hq/`,
`.devcontainer/`, `orchestrator.config.ts`) out of the orchestrator's directories so a merge never
has to touch them.

## 6.0.2: try it, know it, allow it, share it

- **Take `gateway.boardTeams`, `gateway.identity`, `gateway.peers` and `gateway.boardPeers` out of your host file.** The checks refuse them now. Who a
  space is for is chosen in the app, by the person who made it ([A space for one team](docs/app.md#a-space-for-one-team)): a board that was tied to a team
  in the host file is open to everyone here after the update, until its maker chooses the team again. Choose it right after the update.
- **The base image is `factory-base:6`.** Run your **Images** workflow on the new release first. Then write `:6` for `:5` in each dev-container
  file and Dockerfile that names it, and widen the `engine` range of each repository to `>=6.0.0 <7.0.0`.
- **Try a change before you approve it.** A review has **Try it**: the change runs at the app's usual address on your own pod, on a copy
  of the database ([Reviews](docs/board.md#reviews)).
- **Agents start with what the team knows**: what teammates asked theirs in the last day, and the facts written in `#team-notes`
  ([What your team knows](docs/app.md#what-your-team-knows)).
- **A person can allow one more site for an hour**, when an agent asks. It is off on a host you already have: set
  `gateway.peopleMayAllow: true` in the host file to turn it on ([Allow a site](docs/app.md#allow-a-site)). A host file written by
  this release has it on.
- **One channel can be shared with another HQ by a link** ([how](docs/app.md#share-a-channel-with-another-hq)), in place of the keys two gateways
  exchanged. What one gateway showed of another ends with this release; share a channel again with a link. `hq board list --gateway` is gone.
- **Your agents answer in every space you are in.**
- **An answer can carry a page or a file** your agent made, and HQ opens the page in place.
- **A channel can be read only**, for announcements: **Make read only** in its settings.
- **For all of it**, update the gateway, then provision each pod once.

## 5.3.0: any agent, any model

- **The message box chooses the model too**, for each of your agents, and how hard it thinks ([Choose the agent and the model](docs/app.md#choose-the-agent-and-the-model)).
  Update the gateway, then provision each pod once: the agent in it must be of this release to list its models.

## 5.2.0: a review anybody can decide on

- **A review says in plain words what it does**, and its code is behind **See the code**. Agents write that summary (`--summary`, or `summary`
  in the `review_open` and `review_revise` tools, which now need it). Update the gateway, then provision each pod once: an agent of an older
  release opens reviews without one.
- **Finish review is gone.** **Approve** and **Ask for changes** are on the page, and changes are asked for in your own words
  ([Deciding](docs/board.md#deciding)). Finding words in the changes and the switch between one and two columns are gone too.
- **Your own agent can check a review for you**, when you press it. It works with the agents you have now.

## 5.1.0: work on it together

- **A review needs every reviewer you named.** Before, the last decision stood for everybody. Now each person has their own: it is approved
  when all the people named with `--reviewer` approved, and one request for changes holds it until that person decides otherwise. A review decided before this
  release keeps its state. With nobody named, one approval is enough, as it was ([Deciding](docs/board.md#deciding)).
- **Files marked as viewed are kept by the gateway** and your team sees them. Marks made before were in your browser only and are not taken over.
- **Your agent can split a goal into tasks** ([Split a goal](docs/app.md#split-a-goal)). Update the gateway, then provision each pod once: the agent
  in it must be of this release to propose the tasks.

## 5.0.1: images beside another repository's

Nothing to change. If your **Images** run stops with `403 Forbidden`, another repository of the same owner already made packages with
these names. Set the repository variable `IMAGES_NAMESPACE` (for example `ghcr.io/acme/team`), run it again, and name the same
place in the host file's `image.namespace` ([Build your images first](docs/quickstart.md#build-your-images-first)).

## 5.0.0: one language, and no old names

The commands, their options and your fleet file stay as they are. Check these before you take the release:

- **Every host file names its images.** Set `image.namespace` to the registry your **Images** workflow pushes to and
  `image.signedBy` to the repository and branch that signs them ([Hosts](docs/hosts.md#imagenamespace)). `hq validate` names the
  key when it is missing. The default that borrowed this repository's namespace has ended.
- **The base image is `factory-base:5`.** Run your **Images** workflow on the new release first. Then write `:5` for `:4` in each dev-container
  file and Dockerfile that names it, and widen the `engine` range of each repository to `>=5.0.0 <6.0.0`.
- **Provision each pod once on 4.x before you move**, if you have not since 3.0. Records of a pod written by older releases are no longer read.
- **Deploy each stage once on 4.x before you move** (`hq infra deploy --stage <name>`), if its last deploy was before 7 December 2026.
  The state of an older one names its resources in a way that is no longer read, and a deploy would plan to make them again.
- **Node.js 22.18 or newer** runs `hq`. The command, the board client and the engine are TypeScript, and Node runs it as it is.
- **`hq` is the only command.** The script `pnpm orchestrator` is gone: write `pnpm hq`.
- **A workflow of yours that calls the toolkit's or the replicator's files by path** writes `.ts` in place of `.mjs`
  (`cli.ts`, `check.ts`, `export.ts`). The actions of this repository already do.
- **`orchestrator.static.json` with a key the toolkit does not know is refused**, and the message names the key.
- **The board's tool `board_task_complete` takes `body`**; its old `result` is gone. `hq agent run --harness` refuses a name it does
  not know in place of starting Claude Code.
- **Move the web app and the gateway together.** They must be of the same release.
- **Files moved.** Every package and app has the same folders and names now, so nearly every source file of the web app, the engine, the board
  client and `hq` is in a new place. If you changed their files in your copy, move those changes. In your own workflows and scripts, write
  the new paths:

  | It was                                        | It is now                                           |
  | --------------------------------------------- | --------------------------------------------------- |
  | the engine's `replicator/`                    | `packages/orchestrator/src/replicator/`             |
  | the engine's `deploy/`                        | `packages/orchestrator/src/deploy/`                 |
  | the engine's `src/engine-range.ts`            | `packages/orchestrator/src/replica/engine-range.ts` |
  | `scripts/<name>.mjs` at the root              | `scripts/<name>.ts`                                 |
  | the board client's `diff-safety`, `repo-spec` | `board/diff-safety`, `repositories/repo-spec`       |

- **Three scripts of the root have a new name**: `typecheck` is `check:types`, `schema:check` is `check:schema`, `orchestrator` is `hq`.
- **Tests run with Node's own test tool.** Jest is gone. If your copy has tests of its own for the engine, import `describe` and `it` from
  `node:test` and check with `node:assert/strict`; `pnpm test` runs them.
- **Build the images and provision the pods again after the update.** The scripts inside a pod no longer read what an image older than
  4.0 left behind, and a pod's containers have to come from the same release.
- **A repository on the standard** gets `scripts/check-lockfile-registry.ts` from `hq standard sync --write`. Delete the old
  one, which ends in `.mjs`.
- **The web app's build is complete by itself.** `pnpm run build` in `apps/client` writes `dist/_worker.js` and `dist/_headers`. Take the step that
  copied them out of a workflow of yours.
- **The web app's old addresses are gone**: `/settings`, `/inbox`, `/work`, `/agents`, `/pod`, `/overview`, `/activity`, `/review` and a space's `inbox`
  and `tasks` no longer lead to a page. [The addresses it has](docs/app.md#addresses).
- **A schedule's id is `s12` or `12`.** Another spelling is refused.

## 4.2.2: the gateway's source in TypeScript

Nothing in your files has to change, and the gateway's data stays as it is: a gateway of 4.2.1 opens it too. Move the gateway to
this release; a pod needs no `provision` for it.

- **The gateway's source is TypeScript**, in one folder for each job under `apps/gateway/src`. If you changed files of the gateway in your
  copy, move those changes to the new files.
- **Its JSON answers are on one line.** A script that reads them with `jq` is not affected; one that looks for a space after a colon is.
- **State machines are called lifecycles in the code.** If your code imports the shared package's `core/machine` or `core/machine-test`,
  import `core/lifecycle` or `core/lifecycle-test`.

## 4.2.0: automations by asking, and approvals on Home

Nothing in your files has to change. Move the gateway and the host to this release, then run `provision` for each pod: the agents live in
the pod's image, and an agent of an older one does not propose automations. What runs in the pod stops for the restart; clones and databases stay.

- **Ask for something at a set time.** Write "every weekday at 9, tell me what broke" to your agent and press **Turn on** under its answer.
  It then asks your own agent at that time, on your clock ([The web app](docs/app.md#automations)).
- **One list of automations**, in You: yours, and the schedules of your connectors, each with a switch. A connector's automation can be started there too.
- **A connector's scheduled run that asks first is on Home**, with all it is about to send, **Allow** and **Deny**. You get an alert. It was on the connector's page only.

## 4.1.0: questions wait for you, and everyone asks their own agent

Nothing in your files has to change. Move the gateway and the host to this release, then run `provision` for each pod: the agents live in
the pod's image. What runs in the pod stops for the restart; clones and databases stay.

- **A question waits until you answer it.** It was refused after 30 minutes. The agent works on other messages meanwhile, and a pod
  that sleeps when idle stays awake while a question is open. Stop ends the work that waits.
- **Quiet until tomorrow, or until Monday**, under **Notifications** in You. It holds the alerts on all your devices and never answers for you.
- **A teammate can no longer ask your agent**, with your yes or without it. Plans from Anthropic, OpenAI and Google are for one person.
  In a conversation of yours they press **Ask my agent**, and their own agent reads the thread and answers them.
- **When a teammate tags you, your agent can draft the reply.** Press **Draft reply** and it writes in your
  message box, where you change it and send it. Nothing starts and nothing is sent by itself. The app no longer offers somebody else's agent to tag.
  Questions that wait for a **Let it answer** when you upgrade are closed. `listen: "workspace"` still lets everyone use an agent:
  set it only for one on a key your organization may use for the whole team.

## 4.0.2: the logo beside the name, and yours in its place

The app shows a logo on the sign-in screen and in the top bar, before its name. With the `hq` look it is now a black and
white mark. To show your own, replace one picture in a brand pack of yours
([Brand packs](apps/client/brands/README.md#only-the-logo)), then build your images again. If you replaced the pictures inside
`apps/client/brands/hq` itself, keep yours when you merge this release, or move them to a pack of your own.

## 4.0.1: a pod behind its own proxy keeps its agents after a sync

Only a pod with `egress.proxy` turned on is affected, since 3.3.0. After a `sync`, or a `provision` that added or removed a
repository, its agents went offline in the app and git got no credential until the pod was started again. Move the images to
this release, then run `provision` for the pod again.

## 4.0.0: your own Terraform and dev container files

- **Your own Terraform runs your stages.** Return a Terraform folder from `terraform(ctx)` in `orchestrator.config.ts`, and `hq infra`
  shows its plan, applies exactly that plan, reports drift and removes previews. Each stage has a state of its own
  ([Environments](docs/environments.md#your-own-terraform)).
- **Your own Terraform makes the server.** Name the folder under `terraform` in the host file, and HQ reads the server's address from an
  output. Other outputs reach your pods as secrets ([Hosts](docs/hosts.md#a-server-from-your-terraform)).
- **A dev container file you already have makes your pods.** `hq devcontainer build` builds its image, Features, `Dockerfile` or
  Compose file included, on any Linux image with a package manager such as `apt`, `apk` or `dnf`. Its volumes, its run options and
  every one of its setup steps are read ([Dev containers](docs/devcontainer.md#the-image-of-a-file-written-for-an-editor)).
- **Setup commands can use `sudo` inside their own container**; terminals and agents cannot. That is `pod.sudo: setup`, the new
  default. Set `none` to keep it off ([Dev containers](docs/devcontainer.md)).
- **The host file** writes the state's settings directly under `state` (`backend`, `accountId`, `app`), as
  [`examples/.hq/hosts`](examples/.hq/hosts) shows for each profile.
- **The images** are `v4.0.0`, and the base image's float is `factory-base:4`. Run your **Images** workflow, then move
  `gateway.imageTag` and the `image` of your dev container files.
- **Sysbox 0.7.2** fixes CVE-2026-138002. A host set up with `--sysbox` gets it at its next converge with that flag. While
  containers run on the older one, the converge leaves it and names them: remove those containers (their volumes stay), converge
  again, and provision them.
- **Docker 28 or newer** runs a host on your own machine. A server HQ sets up has it.

## 3.17.1: a pod behind its own proxy reaches the gateway

Only a pod with `egress.proxy` turned on is affected, since 3.3.0. Its agents stayed offline in the app and git got no
credential, because the program that asks the gateway for both did not trust the pod's proxy. Move the images to this
release, then run `provision` for the pod again.

## 3.17.0: every agent in the app, and asking a teammate's agent

Run `provision` for your pod again after the host is on this release. The agents live in the pod's image, so until then the pod keeps
the agents it has, and the app offers no new copy. What runs in the pod stops for the restart; clones and databases stay.

- **A pod answers with Claude Code, Codex and the Antigravity CLI from the start.** The two new ones ask for a sign-in at your
  first message to them. Each waiting agent takes about 50 MB of memory. To keep one agent, set
  `"agents": { "chat": { "harnesses": ["claude"] } }` in the dev-container file and provision the pod again.
- **Each agent after the first works in git worktrees of its own**, unless `agents.chat.worktrees` is `false`.
- **An agent's name no longer depends on how many there are.** Claude Code is always `<login>.<label>`, Codex `<label>-codex` and
  Antigravity `<label>-agy`. If your file listed several, Claude Code loses its `-claude` suffix; if it listed only Codex or
  only Antigravity, that agent gains its suffix. The conversations you had with an agent that changes its name stay on the
  board, where the app's search finds them, and new ones begin under the new name.
- **A conversation can work in a new copy of the code.** Choose **New copy** in the message box, and two conversations with the same
  agent no longer edit the same files. The main copy stays the default, and it is what your dev server shows.
- **A teammate's question to your agent now asks you first** instead of being ignored: **Let it answer** or **Not now** on your Home. Nothing
  runs before your yes, and the card says what the agent can use. `listen: "workspace"` works as before.

## 3.16.0: a simpler web app

Nothing in your files has to change. The new app and the gateway belong together, so move both to this release.

- **Three places.** Home is one list of what you asked and what waits on you. Team has the people, the channels and the tasks.
  You has the connectors, the automations, your agent and the settings. Addresses you saved still open the right page.
- **A review stands in the conversation it was asked for in**, and what you send back to the agent arrives there. For a
  review opened before this release it arrives in the agent's own channel, as it did.
- **The return address of a connector's sign-in is `/you/connectors`**, and the app takes care of it. You change nothing at the services.

## 3.15.0: suggestions in an empty conversation

- **Release checks are an automation like any other.** Their own page in Settings is gone. A manager adds them from the
  suggestions or from the list of connectors and connects an account, and they start by themselves.
- **If you turned Release checks on in 3.14.0, remove them from the connectors and add them again.** The ones made there stop
  working. The tasks they made stay on the board.
- **An empty conversation with your agent suggests what to ask.** GitHub, Google and Slack add lines of their own once they are
  connected. One tap sends the line, also in the first steps on Home.

## 3.14.0: newer proxies in front of your host

- **Converge every host once.** Traefik moves to 3.8.3, `cloudflared` to 2026.12.2 and Caddy to 2.11.9, which close
  published security advisories. Each proxy restarts once, so open connections drop for a few seconds.
- **Requests that change protocol to unencrypted HTTP/2 (`Upgrade: h2c`) are answered as plain HTTP/1.1.** WebSockets are not
  affected.
- **`caddy-direct` now gets certificates for the names under your zones.** Before, it asked for the zone's own name only, so
  a pod's address had no certificate.
- **A release worth taking can become a task on your board.** Once GitHub is connected, a manager turns on **Release checks** in
  Settings, **Connectors**. They are off until then.
- **`pnpm run verify` reads the pinned container images too**, against the Go vulnerability database.

## 3.13.1: a backup holds the connected accounts too

- **Take a new backup once your host runs this version.** On a host with `gateway.tools`, `hq gateway backup` now puts the
  connected accounts, the connectors and the automations in the same archive as the people and the boards, and
  `hq gateway restore` and `hq host move` bring them back. An archive made before holds the gateway's own data only.
- **The archive opens those accounts**, so keep it where only you can read it. [What a restore needs on another
  host](docs/known-limits.md#backing-up-and-restoring-the-gateway) is one page.

## 3.13.0: one list of connectors, and somebody who manages it

- **Settings has one list, Connectors.** What was called integrations, team apps and apps is one word, each with its own
  **Connect**, and workflows are automations. HQ links people and their agents to the tools server of your host by itself, so nobody
  presses anything for it. Accounts that are connected stay connected. `gateway.tools.label` is `Connectors` unless you set it.
- **A host with `gateway.tools` names who may set up connectors.** Without a name nobody could add one, and nothing said so. Put your
  GitHub login in the `gateway:` block of the host spec, `defaultManagers: [your-login]`, before `hq host up`: a spec with
  the tools server and nobody named is refused before anything changes.
- **`hq setup host` writes it for you**, from the first login of `--users`, or from `--managers`. More managers are more names
  in the same list. Somebody added to it is a manager once the host is up again, with nothing to connect again.

## 3.12.0: removing an environment removes everything

`hq infra remove` now deletes every resource an environment created, `production` included, and fails if one is left.
Before, a protected environment's resources and every site were kept ([Removing a
stage](docs/environments.md#removing-a-stage)).

- **The confirmation changed.** `--confirm "remove <stage>"` replaces `--allow-destroy '*'`, and every environment but a
  preview needs it. Without it the command lists what it would delete and changes nothing.
- **Render `infra.yml` again** when you move the engine pin (`hq standard sync --write`). Its `allow_destroy` input is
  gone, and the box `delete_secrets` deletes the environment's stored secrets too. In your own calls of
  `orchestrator-deploy.yml` and `orchestrator-release.yml`, `allow_destroy` is for a deploy only.
- **Two smaller removals are new.** `hq pod storage remove <repository>` deletes what a repository that left the fleet
  left in one person's pod, and `hq secrets remove <NAME>` deletes one stored host secret. Both list first and need
  `--confirm`.
- **`hq pod sleep`, `wake` and `keep-awake` work.** They stopped with an error about `--entry` before.

## 3.11.0: connected apps, tools and workflows, and a neutral look

Your team can connect the services it uses and run workflows from the web app ([Integrations](docs/integrations.md)). It is
off until you choose it: one line in the host spec, `gateway.tools.host`, runs a tools server on your own host, or
`integrations:` in the fleet file lists one that runs elsewhere. Both need the gateway image of this release, so move the
engine pin (`hq fleet bump`), build the images, set `gateway.imageTag` to `v3.11.0`, and add either only then.
People connect accounts, answer an agent that asks for approval, and manage the apps (who may use one, schedules, webhooks,
code, what was used) in HQ's own web app. They sign in wherever the service has a sign-in. `hq host up` makes the secrets the
tools server needs, and every pod's agents have it with no line in a dev-container file.

- **Everyone connects their services once more.** A connection made by an earlier gateway to a server of `agents.http`
  ends, and Settings asks the person to connect it again.
- **`integrations[].mcp` is gone.** It was in the source for a short time: `api` is the only address now.
- **A neutral look.** The web app's default look, the `hq` brand pack, is now plain greys, light and dark, with round
  corners, labels in normal case and a grey icon. Your own brand pack looks as it did: the new tokens for corners, sizes
  and marks are optional, and a pack that does not set them stays square ([Brand packs](apps/client/brands/README.md)).
  To keep the old look of `hq`, copy that folder from 3.9.0 to a new name in `apps/client/brands/` and name it in
  `replica.json` `brand.id`.
- **Pods copy no library skills at start.** The base image no longer has `factory-pod-library`: a pod's skills are the ones
  in its repositories and in your HQ. `hq container provision` moves a pod to the new image.
- **There is no 3.10.0.** What it was to hold is in this release.

## 3.9.0: a simpler web app, with alerts on a closed phone

Nothing in your files has to change. To get the new web app on your host, move the engine pin (`hq fleet bump`), let
your `Images` workflow build the images, then set the host spec's `gateway.imageTag` to `v3.9.0`.

- **Four places.** The web app has Home, Inbox, Work and Agents, and Settings is behind your name. Finishing a review
  is one step. Addresses you saved still open the right page.
- **Alerts reach a closed phone.** Turn them on in the app ([The web app](docs/app.md)). The gateway makes its own key, so
  there is no setting. A gateway behind a firewall must reach four more hosts over HTTPS: `hq egress hosts --host <id>`
  lists them.
- **A fresh HQ needs no install step.** The first engine command in a new clone installs what it needs by itself.

## 3.0.0: the host spec says machine, runtime and transport

This release breaks the host spec and a few names around it, so it is a new major version. Nothing keeps the old
spellings as an alias: each is refused, and the message names the new one, so `pnpm hq validate` on each of your
host specs and dev-container files lists what is left to change. Do these in your own HQ and in every repository
whose `.devcontainer/devcontainer.json` the fleet lists.

- **`compute` is three keys.** `machine` is what the engine creates (`existing`, `hetzner`, `aws` or `exec`),
  `runtime` is how pods run (`compose`) and `transport` is how the engine reaches the host (`ssh`, or `local` for
  the machine `hq` runs on). The files in `examples/` and [Hosts](docs/hosts.md) show each shape whole; the old
  keys move like this:

  | In a 2.x host spec                   | Now                                                                                                                                                                                                                  |
  | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `compute.provider: hetzner` or `aws` | `machine.provider: hetzner` or `aws`, its block beside it, plus `runtime: compose`                                                                                                                                   |
  | `compute.sshKeyFrom`                 | `transport: { provider: ssh, ssh: { keyFrom } }`                                                                                                                                                                     |
  | `compute.provider: existing-host`    | `machine.provider: existing`, `runtime: compose`, `transport.ssh.address` and `user`                                                                                                                                 |
  | `compute.firewall`                   | `machine.firewall`                                                                                                                                                                                                   |
  | `compute.provider: custom`           | `machine.provider: exec`: a program of yours hands the engine a machine over JSON ([protocol](docs/hosts.md#a-machine-a-program-hands-over)); a module that declared your server inside the engine's program is gone |
  | `access.provider: ssh-direct`        | `access.provider: none` with `transport.provider: ssh` and `machine.firewall.ssh: true`                                                                                                                              |

  (`dns.provider: custom` is unchanged.) A combination that cannot work is refused with the reason.

- **Profiles are one word.** `init host --profile` takes `docker`, `ssh`, `hetzner` or `aws`. `own-server` is now `ssh`; `aws`
  and `hetzner` are as they were. The name `this-machine` only ever stood on `main`; it is `docker`. That profile defaults its
  host id to `local`, so its file is `.hq/hosts/local.yml`. `pnpm hq profiles` prints the table, and
  `pnpm hq doctor --host <id>` adds the checks of the host's profile.
- **State backends are named for where the state lives.** `state.orchestrator.backend` is `file`, `s3`, `r2` or
  `ephemeral`. The old `local`, `aws` and `cloudflare` are refused, naming `file`, `s3` and `r2`. Renaming `cloudflare`
  or `aws` changes nothing else: the same bucket is read. **Renaming `local` does**: a `file` state is the folder `$XDG_DATA_HOME/hq/state` (else the
  data folder of your home folder) on Linux and the system's application folder (`~/Library/Application Support`) on macOS, and a
  `local` state was kept in the infrastructure tool's own folder under `$XDG_CONFIG_HOME` (else `~/.config`), which the
  engine no longer reads. Before the first `host up` or `host converge` with `backend: file`, copy the `state` folder
  of that tool folder to the same place in the tool's folder under the new one, and check with
  `pnpm hq secrets list --host <id>` that the names you expect are there. A converge on an empty state would create
  the host's resources a second time. [State](docs/state.md) says more, and `hq state export` and `import` carry a
  state to another machine.
- **A host that ends with its run is a state backend, not a flag.** `host up --ephemeral` is gone (it is refused as an
  unknown flag). Set `state.orchestrator.backend: ephemeral` in the host spec, which keeps the state in the runtime
  folder, and give the host its own end with `host up --ttl <duration>` (`45s`, `90m`, `2h`, `1d`, at most `7d`;
  default `4h`). `--ttl` on a host whose state is not `ephemeral` is refused. `init host --profile docker` writes
  `ephemeral` where `CI` is set and `file` otherwise.
- **A tool a container carries is a Dev Container Feature.** `customizations.orchestrator.features` (such as
  `{"mosh": true}`) is refused. Declare the Feature under the file's own top-level `features` key, one entry per
  tool: `"ghcr.io/<owner>/features/mosh:1": {}`, `"ghcr.io/devcontainers/features/docker-in-docker:2": {}`. If the
  file already has a `features` key, put the entries there: a key written twice in one object is refused too,
  because the last one silently won. [Dev containers](docs/devcontainer.md) lists the Features the engine ships.
- **The version of Claude Code is an option of its Feature.** The base image is built from Features, one layer each,
  and a container that asks for `ghcr.io/<owner>/features/claude-code:1` sets `{ "version": "<exact version>" }`
  (and `acpVersion` for the adapter) instead of relying on the `CLAUDE_CODE_VERSION` argument of the base image's
  Dockerfile, which is gone. A file that sets neither gets the version the Feature pins.
- **The images a host runs must exist and be signed before a converge.** A host checks the signature of each
  registry image it pulls ([below](#your-images-are-multi-arch-and-signed-and-a-host-checks-the-signature)), so a
  `gateway.imageTag` or a float that names a tag your HQ's **Images** workflow has not published and signed is
  refused, and the gateway keeps the release it runs. Run **Images** for the new tag first (it starts by itself only
  when `orchestrator.config.ts` changes, so dispatch it when only a pin moved), then move the tag in the host spec,
  then push. The float tag is the major version of the release your HQ builds (`factory-base:3` after this one), and
  it moves only when **Images** publishes that major: a dev-container `image` or a `baseImageFloat` that names
  the earlier float keeps the images that line last had, which are not signed by this release.

## Your images are multi-arch and signed, and a host checks the signature

The `Images` workflow builds `factory-base` and `factory-gateway` for linux/amd64 and linux/arm64, each on a
runner of its own architecture (`ubuntu-24.04-arm` for arm64: a private repository needs a plan that offers it),
publishes one multi-arch image under the exact tag and signs it keyless with cosign. A host pulls each registry
image by digest and runs it only with a signature from the repository its spec names. When you take the release:

1. Render the workflow again (`hq standard sync --write`), commit, and run **Images** once.
2. Add `image.signedBy` to every host spec whose `image.namespace`, `image.netImage` or `gateway.image` is a
   registry: `owner/name@branch` of the repository whose `images.yml` built the images (your HQ) and the branch
   it runs on (`acme/hq@main`). A host accepts a signature made on that branch alone. `validate` refuses the
   spec until it is there.
3. A network that allows only named hosts also needs `tuf-repo-cdn.sigstore.dev` and `ghcr.io` (the cosign
   image); `hq egress hosts --host <id>` lists them.

Images published before this release carry no signature, so a host refuses them: let **Images** publish this
release's tag before the host converges or a pod is provisioned. A tag that already exists and is unsigned (a run
that stopped after it made the tag) is signed by running **Images** again: it builds nothing for the tag that is
there, checks it, signs it and moves the float. A host that builds its images on the machine (`localhost/…`) checks nothing and can
pull the Dockerfiles' base image from a mirror (`image.baseRegistry`).

## Your HQ is its own repository

The fleet file is `.hq/factory.yml` and the host specs are `.hq/hosts/<id>.yml`. A fleet file or a `hosts/` folder at
the root of a repository is not read, and there is no setting that picks another place. To move an HQ that
keeps them at the root, run this in that repository and commit:

```sh
mkdir -p .hq
git mv factory.yml .hq/factory.yml
git mv hosts .hq/hosts
```

The `host:` lines need no change, because they are relative to the fleet file. Checkouts go next to the
repository, at `../<name>`. `agentFiles` takes `pointer` (the default) or `none`; the engine writes
`.hq/AGENTS.md` and nothing else. The `managed-by` tags stored on existing resources change in place at the next
converge.

## The mechanism is now replicas

The mechanism that turns a release into a copy is the replicator feature (`hq replicator export|check|notes|publish`).
Each repository it publishes to is a **replica**, and a repository declares its replicas in the `replicas` block of its
`orchestrator.config.ts` ([Replicas](docs/replicas.md)). `hq standard sync --write` renders the workflow
`replicas.yml` from that block, one job per replica, named after it. When you take the release that carries the
change:

- **`replica.json`.** It says who a copy of the engine is. The file a copy keeps about where it came from is
  `.replica/source.json`; it carries no commit id and no name of the source.
- **The App.** The GitHub App that publishes a replica has the purpose `replicator`
  (`hq setup app link --purpose replicator --repository <owner/name>`), and its stored values are `replicatorAppId`
  and `replicatorAppPrivateKey`. It holds four permissions on the one repository: Contents (read and write),
  Metadata (read), Workflows (read and write) and Actions (read and write). An App made with an earlier version holds
  Contents alone, and the copy's `.github/workflows` files need Workflows to be pushed, so it must accept the added
  permissions: open its settings, add Workflows and Actions at read and write, then have an owner of the account open
  the installation page and accept the request. `hq setup app link --purpose replicator --repository <owner/name>` says
  which permission is short and prints the page. The `release` App is unchanged (Contents and Metadata). See
  [GitHub Apps](docs/github-apps.md).
- **The workflow.** A repository that declares replicas has `replicas.yml`, rendered by `hq standard sync --write`.
  It starts on a release tag, and a dispatch with `dry_run` set to `true` shows the commit it would make and pushes
  nothing. A repository that declares none has no such file.

## One command: `hq`

`hq` is the one command of a copy: `pnpm hq <verb>`. It passes each verb to the part that owns it, the engine
or the board client, with the same arguments and exit code ([the command line](docs/cli.md)).

- `pnpm orchestrator <verb>` is `pnpm hq <verb>`; the verbs and their options are unchanged.
- `coordinator <verb>` is `hq <verb>`, and the verbs of a pod's repositories are under `hq pod`:
  `coordinator sync` is `hq pod sync` (also `status`, `json`, `add`, `rm`, `publish`, `peers`, `events`, `leave`).
- `hq status` and `hq doctor` report on both parts at once.
- An HQ in a repository beside a checkout of `hq` adds the script
  `"hq": "node ../<checkout>/packages/hq/bin/hq.mjs"` next to its `orchestrator` script.

## The engine's command and configuration are now `orchestrator`

CLANKER.NET is the replicator, made of orchestration and coordination. Its orchestration engine, its command line and its configuration
file were called `replicator`; they were renamed to `orchestrator`, and nothing keeps the old names. (`replicator`
now names only the feature that publishes a copy, `hq replicator`.)
When you take the release that carries the rename, in your own repositories:

- `replicator.config.ts` is `orchestrator.config.ts`; the engine's API import is `orchestrator`, not `replicator`.
- `pnpm replicator <verb>` is `pnpm orchestrator <verb>`; the verbs are unchanged. The engine's folder is
  `packages/orchestrator`.
- The environment variables `REPLICATOR_*` are `ORCHESTRATOR_*` (`REPLICATOR_STATE_TOKEN`,
  `ORCHESTRATOR_STATE_ACCOUNT`, `ORCHESTRATOR_WORKDIR`, ...).
- In a host spec, `state.provider: replicator` and the `state.replicator` block are `state.orchestrator`; in
  `.devcontainer/devcontainer.json`, `customizations.replicator` is `customizations.orchestrator`.
- The reusable workflows are `orchestrator-deploy.yml`, `orchestrator-host.yml`, `orchestrator-infra.yml`,
  `orchestrator-pod.yml` and `orchestrator-release.yml`, with the input `orchestrator_ref`; the action is
  `setup-orchestrator`. Run `orchestrator standard sync --write` to render the managed files again.
- The work folder is `.orchestrator/`, and the objects that hold a stage's outputs in the state bucket are
  `orchestrator-outputs/<app>/<stage>`: run one deploy of each stage and they are written again.
- A stage's state keeps its resources: the components carry the type they were stored under as an alias, so the
  first deploy after the rename plans no deletion. Read the plan once before you apply it.
- A host keeps its old firewall table `replicator_host` and unit `replicator-host-firewall.service` until you
  remove them (`systemctl disable --now replicator-host-firewall.service`, `nft delete table inet replicator_host`
  after a converge has written the new ones). Pods are recreated by their next sync, which gives their networks
  the new label.
- The mail service seals its messages under new labels. Deploy the mail service of the same release together
  with the engine your products use: a product still on an older engine cannot seal to it.

## Your HQ now builds its images

Earlier releases published the two images a host runs (`factory-base`, the developer container, and
`factory-gateway`, the sign-in and coordination server) to one registry namespace that every copy pulled from.
This release publishes none. Your HQ builds both itself, in your own account, from the engine at the commit it
pins, and keeps them in your own registry. They are private unless you change the package's own settings. What
to do when you take it, once:

1. In `orchestrator.config.ts`, set `standard.values.images` to `true`. Set `imagesNamespace` too when the
   images should go somewhere other than `ghcr.io/<owner of your HQ>`; the registry must be `ghcr.io`, because
   the workflow's own token is the only credential. Run `pnpm hq standard sync --write`: it renders
   the `images.yml` workflow.
2. Run the **Images** workflow once, from the default branch. It builds both images and pushes them with the
   exact tag of the release you pin (`vX.Y.Z`), and `factory-base` also gets the float `:<major>`. A later
   `pnpm hq fleet bump` moves the pin, and the same workflow runs on that push.
3. In each host spec, set `image.namespace` to the namespace the workflow pushed to, and give `image.pull.tokenFrom`
   a token with `read:packages` while the packages are private. `pnpm hq init host --image-namespace <namespace>`
   writes the block for a new host. Then move `gateway.imageTag` to a tag your HQ built.
4. In each repository whose container is built `FROM` the base image, or whose dev-container file names it in
   `image`, write your own namespace there. `pnpm hq init devcontainer --image-namespace <namespace>` writes the
   `image` of a new file.

Every host names its own namespace. Images already pulled are not removed,
and a host keeps running the tag it runs until you move its spec.

## What a release changes

Each release commit's body carries its release notes: the features, the fixes, and any step an operator must
take before the new release runs (a new secret to seed, a new host setting). Read them before you merge.

### Standards and rendered pipelines

- The standard sets are `repo` (the repository layout the engine ships) and `hq-repo` (the reference set that
  extends it); `standard.profile` in `orchestrator.config.ts` names one. The `hq` add-on of the fleet file is separate.
- The set renders the repository's own `.github/workflows/ci.yml` (and `deploy.yml` and `infra.yml` when the
  value `deploy` is `true`) from templates. Set `standard.values.engineRef` to the 40-character engine commit you
  run, then `orchestrator standard sync --write`. A workflow you keep as it is goes under `standard.own` with a
  reason. See `docs/standard.md`, "The pipeline" and "Change a default".

## Rolling back

Check out the previous release commit (`git log --oneline` shows the tags) and run the same steps. A host
keeps the image tag its spec names, so rolling a host back is a change to that spec, not to this copy: your
HQ's registry still holds every exact tag it built.
