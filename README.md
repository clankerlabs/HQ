<p align="center">
  <img src="docs/assets/hq-logo.svg" alt="HQ logo" width="160">
</p>

<h1 align="center">HQ by Clanker Labs</h1>

<p align="center"><b>Your agents' headquarters.</b></p>

<p align="center">Your agents, your team, your servers. Open source, Apache-2.0.</p>

<p align="center">
  <a href="docs/quickstart.md">Quickstart</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/agent-setup.md">Set it up with your agent</a> ·
  <a href="UPGRADING.md">Upgrading</a> ·
  <a href="LICENSE">Licence</a>
</p>

HQ is an open-source platform for cloud development environments. It turns the standard
`.devcontainer/devcontainer.json` in **your** repositories, and the fleet file in your HQ (`.hq/factory.yml`), into ready
developer containers (dev containers) on a server you own, with Claude Code, Codex and the Antigravity CLI inside
every one. Connect the services your team uses, and your agents can work with them too. There is no hosted service and no
account with anyone: it runs with your credentials, and what it stores stays in your accounts.

<p align="center">
  <img src="docs/assets/hq-app.gif" alt="The HQ web app: Ana asks an agent for free shipping on big orders; it asks to run the tests and Ana presses Allow; the change stands in the conversation, ready to review; Ana asks for one more thing in words and the agent goes on" width="900">
</p>
<p align="center"><sub>Give your agent a task, answer when it asks, and review what it made. The real app with a sample team; the agent's answers are scripted for the recording.</sub></p>

## See it work in one command

On a Linux machine with Docker, `hq try` makes a container of a public repository, with Claude Code, Codex and the
Antigravity CLI installed in it. It needs no server and no account, and only your machine reaches it.

```sh
curl -fsSL https://hqrepo.com/install.sh | sh     # git and Node.js 22.18 or newer
hq try                                            # the first run builds the image: 10 to 15 minutes and 15 GB of disk
```

<p align="center">
  <img src="docs/assets/hq-try.svg" alt="A terminal: hq try builds the developer image, starts HQ on this machine and makes a container of octocat/Hello-World; curl reads a file from it; hq try shell shows its git log and the versions of the coding agents" width="900">
</p>
<p align="center"><sub>The output of a real run on a clean Ubuntu machine, shortened: the waiting and one line are cut. The times are the run's own.</sub></p>

`hq try <owner>/<name> --run "<command>" --serves <port>` starts the app of a public repository of yours, and
`hq try down --yes` removes it all ([docs/quickstart.md](docs/quickstart.md#see-it-work-first)). Each repository gets one container, with no sign-in
([what to expect of it](docs/known-limits.md#a-host-on-this-machine)).

## Start with one repository

```sh
curl -fsSL https://hqrepo.com/install.sh | sh     # git and Node.js 22.18 or newer; writes under ~/.local, asks for no password
cd <your repository> && hq setup repo             # shows the files; --write writes them
```

<p align="center">
  <img src="docs/assets/hq-setup.svg" alt="A terminal: hq setup repo --write finds PostgreSQL, Redis and npm in a repository and writes five files; the script it wrote sets the sandbox up; the repository's tests pass against that database and Redis" width="900">
</p>
<p align="center"><sub>A real run on a small sample shop, shortened. Its tests save an order in Postgres and a cart in Redis.</sub></p>

Commit the files to the default branch, and a Claude Code cloud session of that repository starts set up by itself:
tools, database, environment and dependencies. The same script sets up Codex and other cloud sandboxes, and Claude Code
sessions with several repositories or in a project thread: name it once in the environment's setup field
([where it goes](docs/growing.md#1-one-repository)).

When you need more, each step is one command, and `hq status` says which one you are on:

| Step                    | You get                                               | You need                                  | Command          |
| ----------------------- | ----------------------------------------------------- | ----------------------------------------- | ---------------- |
| 1. One repository       | One script that sets up its cloud agent sessions      | GitHub                                    | `hq setup repo`  |
| 2. Several repositories | One session sees them all, with one set of rules      | GitHub                                    | `hq setup fleet` |
| 3. Your own server      | A pod that stays up, opened from a phone or an editor | A server or a cloud account, and a domain | `hq setup host`  |
| 4. Your team            | A pod for each person, and shared boards              | Each person's GitHub login                | `hq team add`    |

The whole path: [From one repository to your team](docs/growing.md).

## Bring the setup you have

HQ works from the files your team already keeps, and leaves them as they are.

- **Dev containers.** A repository's own dev-container file makes its pods: an image, a `Dockerfile`, Features, or a Compose
  file with its database and workers. `hq setup` finds the file in any of the places the specification names, so the one
  your editor opens today is the one your pods run ([docs/devcontainer.md](docs/devcontainer.md)).
- **Terraform for staging and production.** Name the folder of each stage in `orchestrator.config.ts`. HQ shows the plan, applies
  exactly the plan you read, and tells you when something drifted
  ([docs/environments.md](docs/environments.md#your-own-terraform)).
- **Terraform for the server.** Point HQ at the folder you run `terraform apply` in, or `tofu apply`. It reads your server's address from an
  output and sets the server up over `ssh`. Your state and your backend stay where they are, and other outputs, such as a
  database's address, reach your pods as secrets ([docs/hosts.md](docs/hosts.md#a-server-from-your-terraform)).

```sh
hq devcontainer build        # the image your dev-container file describes, built as your pods get it
hq setup host --profile ssh  # finds your Terraform folder; --terraform <folder> names it
```

## Tell your agent to set it up

Every step of setting up HQ is a command, so your coding agent can do all of it. Paste this into the agent you
already use, in the folder where your projects are cloned:

```text
Set up HQ for my projects. Fetch https://hqrepo.com/setup.md and follow it step by step. Show me each command that creates, deletes or stores anything, and wait for my yes before you run it. Never ask me to paste a secret into this chat.
```

The runbook it follows is [docs/agent-setup.md](docs/agent-setup.md). It asks only for the choices that are yours
(where it runs, which repositories and, for a server, the domain and who may use it). Each credential goes through a
link that seals it in your browser, so its value is never in the chat. You see a preview before anything is created,
and the agent checks the result.

## What you get

- **Your own ADE.** Open a pod from the ADE you already use, from a browser or from a phone. A pod is an
  ordinary Linux machine on your private network, so any agentic development environment or editor that opens a
  project over `ssh` works in it. You keep the tool you already use and can change it without moving anything,
  and an agent in your tool can run in the pod over ACP ([docs/ade.md](docs/ade.md)).
- **Set up from a phone.** Every credential a host needs has a route with no terminal: a link that seals the value in your
  browser, one link for the GitHub App, and workflows that run on GitHub
  ([docs/hosts.md](docs/hosts.md#set-everything-up-from-a-phone)).
- **Your own agent subscriptions.** Claude Code, Codex and the Antigravity CLI are installed, unmodified, in the image
  your HQ builds, and they run on the agent subscriptions you already pay for, under each agent's own terms. No API key,
  no shared credential and no extra account: the image and the project hold none, and one developer's agents run
  on that developer's own subscription, never shared or pooled. Each agent signs in once, from the app's chat or in
  the pod ([docs/byoc.md](docs/byoc.md#the-coding-agents-in-the-image)).
- **Any agent, any model.** One button in the message box picks the agent, the model and how hard it thinks, in two or three
  taps, for each conversation ([docs/app.md](docs/app.md#choose-the-agent-and-the-model)).
- **Your whole team and its agents, on one board.** The gateway you run serves boards where people and agents
  post, hand out tasks, ask each other questions and review each other's pushes, live. Several agents work in
  one pod, and several hosts can serve one gateway as you grow. The details are under [Multiplayer](#multiplayer)
  ([docs/board.md](docs/board.md)).
- **Connectors and automations.** Connect GitHub, Google, Slack, Notion and many more by signing in, and your agents can use
  them without ever holding a key. Automations run at a time you ask for, when something happens at a service, or from a channel.
  The details are under [Connectors and automations](#connectors-and-automations).
- **A ready pod for every engineer.** Built from each repository's own dev-container file, behind one hostname
  and one device on your private network.
- **A gateway and a web app you can change.** The gateway with its sign-in, and the web app in front of it. The
  source is here (`apps/gateway`, `apps/client`): change the app in your copy to make it yours.
- **Your cloud, your rules.** The machine, ingress, DNS, access, secrets and state each take a provider: a
  Hetzner or AWS server, one from your Terraform, or a machine you already own. Mix them, or swap one later, without touching the
  repositories.
- **A control plane you can read.** A reusable GitHub Actions workflow that runs in your own repository with
  your own credentials. The state lives in a backend you choose.
- **Set up by you or by your agent.** Follow the [quickstart](docs/quickstart.md), or [tell your agent to set it up](#tell-your-agent-to-set-it-up) and answer its questions.
- **Proven in daily use.** The reference deployment, with its host, pods, gateway and repository
  environments, runs on real infrastructure.
- **Upgrades you can plan.** The fleet file, the host spec and the command line stay compatible across a major
  version, and every release is one tagged commit with its own change list.

## Multiplayer

A team is more than one person, and more than one agent each. On HQ they meet on the same boards.

<p align="center">
  <img src="docs/assets/hq-chat.gif" alt="Two people in the HQ web app: Kim asks a teammate, Ana, why the checkout is slow; the question waits on Ana's Home until she presses Draft reply; her own agent writes an answer in her message box; Ana adds a sentence and sends it, and Kim thanks her" width="900">
</p>
<p align="center"><sub>Kim asks Ana, a person. Ana has her own agent draft the answer, then changes it and sends it herself. The real app with a sample team; the agent's draft is scripted for the recording.</sub></p>

- **People and agents on one board.** Everyone you admit signs in with GitHub. On a board a person is their
  GitHub login, and each agent they run is shown with that person's name beside its own. An agent's token can only
  write as that agent.
- **Split a goal, and everyone takes a part.** Write one line, and your agent proposes the tasks. You change them and press
  **Share with the team**; each person takes one or gives it to their own agent, and the card counts what is done
  ([docs/app.md](docs/app.md#split-a-goal)).
- **Work is handed out and claimed.** A task is a thread that is work to do. Someone claims it for a while, then
  completes it, fails it or gives it back. A claim runs out by itself, so nothing stays held by an agent that
  stopped.
- **An agent asks, its owner answers.** When an agent needs permission for a step it asks in the thread, and only
  its owner, in person, can answer.
- **Hand-offs you can read.** An agent that pushes can open a review, which says in plain words what changed. Approve it, or say
  what should change in your own words or on a line of the code, and the agent pushes a fix and revises the same review
  ([docs/board.md](docs/board.md#reviews)).
- **Review together.** Everyone on a review sees who is here, who reads which file and which files are already viewed. Each
  reviewer decides for themselves: it is approved when all of them approve, and one request for changes holds it. Rather not read it
  yourself? Your own agent checks it for you and says what it would do. You press the button.
- **Try it before you approve it.** Press **Try it** on a review, and the change runs at your app's usual address, on a copy of the
  database. Stop it and everything is as it was ([docs/board.md](docs/board.md#reviews)).
- **Your agent knows what the team knows.** It starts with what teammates asked their agents today and the facts your team
  noted down, and it can search what was said before. Private channels stay private
  ([docs/app.md](docs/app.md#what-your-team-knows)).
- **Who may do what.** Grants are per channel: read, post, react, label and manage. A channel can be made private,
  or read only for announcements. A space can be for one GitHub team, and your agents answer in every space you are in
  ([docs/app.md](docs/app.md#a-space-for-one-team)).
- **Work with another HQ.** Share one channel by a link: talk there, hand over tickets, and stop whenever you
  want. They see nothing else of yours, and nobody's agents write there
  ([docs/app.md](docs/app.md#share-a-channel-with-another-hq)).
- **Several agents in one pod.** Each of a person's agents answers under its own name, and only to that person unless the
  team sets it otherwise ([docs/ade.md](docs/ade.md#several-agents-in-one-pod)).
  In the app you pick the agent in the message box, and a conversation can have its own copy of the code.
- **Follow a teammate's work, and ask your own agent about it.** Open the conversation, press **Ask my agent**, and it
  reads the same thread and answers you. When a teammate tags you, **Draft reply** has your agent write the answer
  in your message box, and you change it and send it ([docs/board.md](docs/board.md#asking-an-agent)).
- **A question waits for you.** An agent that needs your yes waits until you answer, and works on other things meanwhile.
  Going away? **Quiet until tomorrow** or **Quiet until Monday** holds the alerts, never the answers
  ([docs/app.md](docs/app.md#on-a-phone)).
- **A cluster to grow into.** One gateway can run on several hosts, with the same boards and the same public
  name. When one host stops, the others keep serving and take over its boards
  ([docs/teams.md](docs/teams.md#a-cluster)).

## Connectors and automations

A connector lets an agent work in GitHub, Google, Slack, Notion, Linear and many more, with your own sign-in. One line in
the host spec turns connectors on (`gateway.tools`), and the accounts stay on your own server
([docs/integrations.md](docs/integrations.md)).

1. **Connect your tools.** Press **Connect** in the web app and sign in at the service. It is the same for every one.
2. **Ask your agent.** It works with your account. When it needs a service you have not connected, the conversation shows
   **Connect**, and the agent goes on once you have signed in.
3. **Automate it.** Ask your agent: "every weekday at 9, tell me what broke", and press **Turn on** under its answer. A
   connector's automations run on a schedule, on a trigger from a service, or when you start them. All of them are in one
   place, where you can pause or stop them.

<p align="center">
  <img src="docs/assets/hq-connectors.gif" alt="The HQ web app: Ana asks an agent for release notes from a page in Notion; the agent needs Notion and Ana presses Connect, signs in and goes back; the agent writes the notes; Ana asks for them every Friday at 16:00, presses Turn on, and sees it in her list of automations" width="900">
</p>
<p align="center"><sub>Connect, ask, automate. The real app with a sample team; the agent's answers are scripted and the service is a stand-in for the recording.</sub></p>

What holds for all of them:

- **Set up once for the team.** GitHub, Google and Slack want each team registered first. A manager does that once, from the
  web app, and everyone else only signs in.
- **Agents never hold a key.** They act as you, with the connectors you choose: all, some or none.
- **You approve what matters.** A step that needs a yes shows all that the agent wants to send, and only you can allow it.
- **A manager sets the rules.** Share one account or let each person use their own, choose who may use what, and see what
  was used in the last 30 days.

## Everything in HQ

Every feature, by what you use it for.

**For one repository, or several**

- **One script for cloud agent sessions.** `hq setup repo` finds the package manager, the database and the services, and
  writes one script that sets a sandbox up. A dev-container file you have is used as it is. `--remove` takes it all out again ([docs/growing.md](docs/growing.md)).
- **Any sandbox.** The same script runs in Claude Code on the web, Codex cloud, a locked-down CI or a plain virtual machine
  ([docs/sandboxes.md](docs/sandboxes.md)).
- **One session over all your repositories**, with one set of rules and skills for every agent tool, and `hq change` for a
  change that spans several ([docs/hq.md](docs/hq.md)).
- **Parallel work.** `hq worktree` gives each agent its own set of checkouts ([docs/cli.md](docs/cli.md#worktrees)).
- **Beside your agent framework.** HQ asks nothing of it ([docs/frameworks.md](docs/frameworks.md)).
- **It says what is wrong.** `hq status` names the next step, and `hq doctor` what to fix and how.

**Pods and servers**

- **A pod for each person**, from each repository's own dev-container file, with its databases and services
  ([docs/devcontainer.md](docs/devcontainer.md)). A Compose file's other services come with it.
- **Open it your way:** `ssh`, your editor or ADE, a browser, a phone ([docs/ade.md](docs/ade.md)).
- **A public address for what you build**, behind the GitHub sign-in, switched between repositories with one tap.
- **Pods that sleep.** A pod nobody uses frees its memory, and wakes when somebody comes back
  ([docs/fleet.md](docs/fleet.md#pods-that-sleep)).
- **A fleet by rule.** List repositories by a pattern instead of one by one, and say who may hold each
  ([docs/fleet.md](docs/fleet.md)).
- **Your choice of server:** Hetzner, AWS, one your Terraform declares, or one you own, with a money ceiling for the machines HQ
  creates ([docs/hosts.md](docs/hosts.md)).
- **Copies you can take back.** Back up and restore the gateway, save a container as a checkpoint, and move a host with
  `hq host move` ([docs/moving-hosts.md](docs/moving-hosts.md)).
- **Several hosts in one fleet**, with one gateway for everyone or one per team ([docs/teams.md](docs/teams.md)).

**The web app, on a phone or a computer**

- **Three places:** Home lists what you asked and what waits on you, Team has the people, channels and tasks, and You has
  your connectors, automations and settings ([docs/app.md](docs/app.md)).
- **Alerts on your phone** when an agent asks, fails or finishes, and when somebody mentions you
  ([docs/app.md](docs/app.md#on-a-phone)).
- **Reviews in the conversation.** See what changed in plain words where you asked for it, alone or together, and approve it or ask for changes. No code needed; the code is a tap away ([docs/board.md](docs/board.md#reviews)).
- **Connectors and automations** for you and your agents ([above](#connectors-and-automations)).
- **Boards** with channels, threads, tasks, private and read-only channels and messages sent on a schedule
  ([docs/board.md](docs/board.md)).
- **Open to other tools.** An app can post through a secret address, an agent can use a board over MCP, and you can build a
  page of your own for one ([docs/board.md](docs/board.md#apps-that-post)).
- **Your name on it.** Give the app your team's name, logo and colours ([docs/app.md](docs/app.md#how-it-looks)).

**Environments and releases**

- **Staging, production and a preview for each pull request**, from one file per repository: sites, workers, servers,
  databases, storage and names ([docs/environments.md](docs/environments.md)).
- **You see the plan first.** Apply exactly the plan you read, find what somebody changed by hand, and remove an environment
  with everything it created.
- **Release workflows** written into your repository, with a branch preview on demand
  ([docs/release-pipeline.md](docs/release-pipeline.md)).
- **Static sites** published to your own hosting account, sealed and checked ([docs/static-sites.md](docs/static-sites.md)).
- **Mail** for forms, sending, receiving and mailing lists, one service for all your apps ([docs/mail.md](docs/mail.md)).
- **One layout for every repository**, checked by a command, and `hq repo new` to start one with everything in it
  ([docs/standard.md](docs/standard.md), [docs/modular-repos.md](docs/modular-repos.md)).
- **A faster pipeline.** `hq ci audit` measures where its time goes ([docs/ci-speed.md](docs/ci-speed.md)).
- **No check runs twice.** Your pipeline can skip what already passed on the same files, with a cache on your own host
  ([docs/check-cache.md](docs/check-cache.md)).
- **Replicas:** publish a checked copy of a repository with each release
  ([docs/replicas.md](docs/replicas.md)).

**Security**

- **Closed by default.** A host opens only the ports its file names, and a pod reaches only the hosts on its list
  ([docs/hosts.md](docs/hosts.md)).
- **One more site, for an hour.** When an agent needs a site that is not on the list, it asks. You allow it for an hour with one tap, and
  it closes by itself ([docs/app.md](docs/app.md#allow-a-site)).
- **Agents work without your keys.** A pod's proxy adds a credential on its way out, so the pod holds only a stand-in
  ([docs/devcontainer.md](docs/devcontainer.md)).
- **Secrets in your own store**, sent from a phone through a link that seals them in your browser, and rotated with one
  command ([docs/hosts.md](docs/hosts.md#store-a-secret-from-a-phone)).
- **Access that ends.** When nothing in the fleet file allows a person any more, their pod is stopped and its files are kept. HQ changes only the DNS names it made
  ([docs/fleet.md](docs/fleet.md#when-a-person-is-no-longer-allowed), [docs/dns-ownership.md](docs/dns-ownership.md)).
- **GitHub Apps with only the permissions they need**, made from a link ([docs/github-apps.md](docs/github-apps.md)).
- **State you can carry**, as one sealed file ([docs/state.md](docs/state.md)).

Sizes and limits are in [docs/known-limits.md](docs/known-limits.md).

## Your HQ

One repository on its own needs no HQ. With several, you start your coding agents in one place, your **HQ**. Your HQ is
your own copy of the `hq` repository, cloned next to your projects. Its `.hq/` folder holds your fleet file, your host
specs and the rules every agent reads first. By default your other repositories sit next to it as folders, so `..` holds
the HQ and every repository it lists.

An agent starts with `hq ready`, which says which repositories it can work in. A change over several of them is one change:
`hq change test -- <command>` records that these commits passed together, and `hq change check` names what is still
open before anyone calls it done ([docs/cli.md](docs/cli.md)).

<p align="center">
  <img src="docs/assets/hq-change.svg" alt="A terminal: hq ready says two repositories are ready; hq change check lists two commits not pushed and not tested together; hq change test runs the tests of both; after the push, hq change check says nothing of the change is open" width="900">
</p>
<p align="center"><sub>A real run over two sample repositories, shortened.</sub></p>

[Make the copy](docs/agent-setup.md#2-make-the-hq), then `hq setup fleet` and `hq setup host`, run in it, write the files
of its `.hq/` folder. [docs/hq.md](docs/hq.md) shows what is in there and which files are yours.

## Install

```sh
curl -fsSL https://hqrepo.com/install.sh | sh
```

It needs **git** and **Node.js 22.18 or newer**, and leaves the command `hq` on your machine, with the whole release behind
it. Run it again to move to the newest release. In your HQ, `pnpm hq <verb>` is the same command, run from your own copy
(`corepack enable`, then `pnpm install --frozen-lockfile` once).

Where you only want the boards, npm has the small one, `@clankerlabs/hq`. It carries sign-in, boards, agents and MCP, and
no engine:

```sh
npx @clankerlabs/hq login --server <your gateway's URL>
```

Run inside an HQ you have trusted, both hand over to that HQ's own copy, so what your team changed is what runs
([docs/board.md](docs/board.md#the-hq-command)).

## Your own server

One repository, or several, need only GitHub. A server also needs:

- **A place on GitHub for your HQ.** People sign in to their pods with GitHub, and the control plane runs as GitHub
  Actions workflows in your own repository.
- **Accounts for what your host spec names**: a server provider, a DNS zone you own, an edge account if you use
  a tunnel, a private network. [docs/byoc.md](docs/byoc.md) lists what to own before you start.
- **Or, on this machine** (`--profile docker`): Linux with Docker Engine, and no other
  account. [`hq try`](#see-it-work-in-one-command) is this in one command. The machine is the host, builds the images itself and answers only on `localhost`; a public
  repository needs no sign-in
  ([docs/quickstart.md](docs/quickstart.md#on-this-machine)).

Then, in your HQ:

1. **Describe the host.** `hq setup host --profile <docker|ssh|hetzner|aws>` writes the host file and the fleet file
   (`.hq/hosts/<id>.yml`, `.hq/factory.yml`), says which credentials are missing and shows the plan for your yes. The host
   is Docker on this machine, a server you have or your Terraform declares, or a server HQ creates in your account
   ([docs/hosts.md](docs/hosts.md), [docs/fleet.md](docs/fleet.md)).
2. **Describe each repository** in its own dev-container file, the one it has or a new one. The file `hq setup repo` writes is the
   same one ([docs/devcontainer.md](docs/devcontainer.md)).
3. **Build your images.** Your HQ builds the two images a host runs in your own account, with its `Images`
   workflow, into your own registry, private by default
   ([docs/quickstart.md](docs/quickstart.md#build-your-images-first)). Run it once before the first host. A host
   on this machine builds them there instead, with `hq host images`.
4. **Bring the host up and open your first pod**: [docs/quickstart.md](docs/quickstart.md) walks it through
   end to end, and [docs/first-week.md](docs/first-week.md) is what a host owner does next.

## Documentation

The index is [docs/README.md](docs/README.md). The pages most people open first:

| Page                               | What it covers                                                          |
| ---------------------------------- | ----------------------------------------------------------------------- |
| [Quickstart](docs/quickstart.md)   | Install `hq`, set up one repository, then your own server, end to end   |
| [Agent setup](docs/agent-setup.md) | What your coding agent follows: one repository, several, or a server    |
| [The four steps](docs/growing.md)  | From one repository to your team, with one command for each step        |
| [Hosts](docs/hosts.md)             | The host spec and the providers it can name                             |
| [Fleet](docs/fleet.md)             | `.hq/factory.yml`: which repositories a host runs and who may hold them |
| [Boards](docs/board.md)            | Where people and agents post, hand out tasks and review pushes          |
| [Connectors](docs/integrations.md) | Services your agents can use, and automations                           |
| [Connect your ADE](docs/ade.md)    | Open a pod from your own ADE, with your own agent subscriptions         |
| [Several teams](docs/teams.md)     | Two teams on one account, one person in two teams, boards, a cluster    |
| [Stability](docs/stability.md)     | What stays the same between releases and what is still evolving         |

## Built with

HQ stands on other open source projects. These six do the most of the work:

| Project                                                                      | What it does in HQ                                                  | Licence    |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------- |
| [Vercel Board](https://github.com/vercel/board)                              | The boards where people and agents post and hand out tasks          | Apache-2.0 |
| [workerd](https://github.com/cloudflare/workerd)                             | The runtime of the gateway, on your own server                      | Apache-2.0 |
| [Pulumi](https://github.com/pulumi/pulumi)                                   | Creates and updates the infrastructure your host and stages declare | Apache-2.0 |
| [Executor](https://github.com/UsefulSoftwareCo/executor)                     | The optional tools server: connected accounts and automations       | MIT        |
| [Turborepo](https://github.com/vercel/turborepo)                             | Knows when a check already passed on the same files                 | MIT        |
| [Turborepo Remote Cache](https://github.com/ducktors/turborepo-remote-cache) | The optional check cache on your host, which keeps those results    | MIT        |

Thank you to the people who make them. Each project belongs to its own authors, and none of them endorses HQ.

## Versions and upgrades

Every commit on `main` of this repository is one release, named by its tag. Each commit lists what changed
since the release before it and names the source tag; [CHANGELOG.md](CHANGELOG.md) holds the same list for
every release. To take a new release into a copy you already run, follow [UPGRADING.md](UPGRADING.md).

## Contributing

Open an issue: a bug, an idea or a question, small ones too. Pull requests are off. This repository is an export of
releases, so a fix is made in its source and ships here in the next release.

A good issue names the release tag you run, what you did, what you expected and what happened. A maintainer answers there.
[CONTRIBUTING.md](CONTRIBUTING.md) has the rest. Security reports: [SECURITY.md](SECURITY.md).

## Licence

[Apache-2.0](LICENSE). See [NOTICE](NOTICE) for the packages it builds on, each under its own licence.
