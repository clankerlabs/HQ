# Connectors

A connector lets your team and its agents use a service such as GitHub, Google or Slack, each person with their own account. The
connectors, their accounts and their automations are in the web app, and no pod receives a credential.

They come from an **integration**: a system that holds the accounts and does the work.

There are two ways to have one: [run a tools server on your host](#run-one-on-your-host), which is one line in the host
spec, or [list a system that runs somewhere else](#add-one-that-runs-elsewhere).

HQ names no system in its code. An integration is described by one address, and anything that answers the calls on this page
works.

| Word           | What it is                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------ |
| **Connector**  | A service the integration works with, such as GitHub or Notion. Its API calls it an app          |
| **Account**    | The sign-in a connector uses: shared by everyone in your organization there, or one person's own |
| **Automation** | Something a connector can run. The API calls it a workflow                                       |
| **Run**        | One start of an automation                                                                       |
| **Manager**    | Somebody who may set up connectors for the team                                                  |

## Run one on your host

HQ can run a tools server beside the gateway. It holds the accounts your team
connects (GitHub, Notion, Linear and many more), the tools made from them and their automations. Everything it stores
stays on your server. Add this to the `gateway:` block of the host spec:

```yaml
gateway:
  tools:
    host: tools.example.com
  defaultManagers: [your-login] # who may set up connectors for the team
```

Then bring the host up:

```sh
hq host up --host <id>
```

That is the whole setup. The engine makes the secrets it needs, starts it, writes its public name, creates its
administrator, makes HQ its sign-in, lists its connectors in the web app and gives it to
[your agents](#your-agents). There is nothing to add to the fleet file or to a dev-container file. The secrets are written
to your secret store, so the engine must be able to write there; a store that only reads refuses with the name it lacks.

- **Nobody makes a second account.** A person signs in through HQ. The GitHub logins in `gateway.defaultManagers` manage it:
  they set up connectors and connect the accounts everyone shares. Everyone else uses those and connects their own. `hq setup host`
  writes the login you run it for there, and a host with `gateway.tools` and nobody named is refused before anything
  changes. One more manager is one more name in that list, and the next `hq host up` makes them one.
- **A person who loses access to HQ loses it there too**, within about an hour, with the accounts they had connected. A
  shared account stops when the person who connected it leaves, so connect it with a team login where the service has one.
- **Everything is in HQ's web app.** Nobody needs the server's own pages: accounts, approvals and
  [managing the connectors](#manage-the-connectors) are all in HQ.
- **People sign in; few services ask for a key.** See [signing in](#signing-in-or-a-key).

What it needs:

| It needs                           | Because                                                                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| About 1 GB of memory               | It holds that from the start, and may use up to 2 GB. Count it with your pods                                              |
| A public name                      | `ingress.provider` is `cloudflare-tunnel`, `direct` or `caddy-direct`. The people and the agents who use it reach it there |
| `runtime: compose`                 | It is one container of the host's own runtime                                                                              |
| The gateway image v3.11.0 or newer | An older one does not know it                                                                                              |

**Its data** is the volume `tools_data`, which a converge never removes. `hq gateway backup`, `hq gateway restore` and
`hq host move` copy it together with the gateway's data, so one archive holds the people, the boards, the connected
accounts, the connectors and the automations
([Backing up and restoring the gateway](known-limits.md#backing-up-and-restoring-the-gateway)).

The engine moves its version with its own releases, and a new version changes the data as it starts. So the data is
first copied as it was to the volume `tools_data-previous` (its folder `data`). The server restarts when the gateway does.

**To stop using it**, remove the block and run `hq host up --host <id>`. The container, its route and its name go. The data stays until
you run `docker volume rm tools_data`.

## Add one that runs elsewhere

List it in your fleet file, `.hq/factory.yml`:

```yaml
integrations:
  - name: tools
    label: Our tools
    api: https://tools.example.com/api
    scopes: ["offline_access"]
```

| Key      | Required | Meaning                                                                                                                                                                                                        |
| -------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`   | yes      | Its id: lowercase letters, digits and `-`, 32 at most, each one once. Changing it asks everyone to connect again                                                                                               |
| `label`  | yes      | What the app calls it                                                                                                                                                                                          |
| `api`    | yes      | Where its API answers, `https`, without a `/` at the end. The only address a person's token is sent to                                                                                                         |
| `manage` | no       | `true`: its connectors are [managed](#manage-the-connectors) from HQ too. The tools server of your host always is, without saying so. Write it only for a system that takes [those calls](#calls-for-managing) |
| `scopes` | no       | What a person is asked to allow. None by default. Without `offline_access`, or what the system uses for it, a person connects again when a token ends                                                          |

The gateway image (`gateway.imageTag` of the host spec) must be v3.11.0 or newer. An older one reads the entry as a
server for your agents, and would give their pods the connection.

Check the file with `hq validate`, then land it. The gateway has the list after the next `hq host up --host <id>`. Connections
are encrypted with the host's connect key: when it has none yet (a host with a tools server has one), make it with
`hq secrets rotate GATEWAY_CONNECT_KEY --host <id> --yes` first. Remove an entry the same way: it is gone from the app, and nothing
changes at the other system.

## Use it

Every connector is used the same way: **Connect**, sign in at the service, and you are back in HQ.

| You want to                        | Go                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Connect a tool or service          | You, **Connectors**, **Connect** beside it                                                                                           |
| Find one that is not in the list   | **See all connectors**, choose it, then sign in                                                                                      |
| Use one that is not set up yet     | **Ask** beside it: a manager gets your message on their Home                                                                         |
| Give an agent the account it needs | **Connect** under its answer in the conversation. When you are back, the agent goes on                                               |
| Disconnect an account              | Open the connector, **Disconnect** beside the account                                                                                |
| Remove a connector                 | Open it, **Remove**, with the accounts only it used                                                                                  |
| Answer an agent                    | Open the link the agent gives: it shows what the agent wants to do, and you allow it or not                                          |
| Start an automation                | You, **Automations**, **Start**, or in a channel or a thread: **+** beside the message box on a phone, the play button on a computer |
| Pause one that runs by itself      | You, **Automations**, its switch                                                                                                     |
| See the runs, or stop one          | You, **Automations**                                                                                                                 |
| Answer a scheduled run             | Home, **Allow** or **Deny**. You get an alert, and it waits 15 minutes                                                               |

A started automation is announced in the channel or thread it was started from, as a message of yours with a link to
it. A person can start ten runs in ten minutes. Only a person starts one: an agent cannot.

A shared account is used by everyone in the organization there, so only a manager (an owner or admin there) can add or
remove a connector, or connect and disconnect a shared account. Everyone else sees what is connected.

With the tools server of your host there is nothing else to press: HQ links each person to it when they open the app. An
integration that runs elsewhere has a **Connect** of its own first, because its people sign in there. It may also have a page of its own for
connecting an account, which opens in a new tab.

### Signing in, or a key

Where a service lets people sign in, that is what the app offers, and a key (a token you copy from the service) stands behind **Use a key
instead** when it takes one too. The list of all connectors says of each which it is.

- **Notion, Linear and many more** need nothing set up: you sign in, and that is all.
- **GitHub, Google and Slack** let people sign in only through an app that the team has there. A manager makes it once, from
  **Connect**, and everyone else only signs in:

  | Service | What the manager does                                                                                                                                              |
  | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | GitHub  | Presses **Continue**. GitHub asks three things in a row: to create it, to pick projects, and to sign in. Nothing is copied                                         |
  | Google  | Makes a web app on the page HQ opens, with the address HQ shows, then chooses the file Google offers at the end. Google has no way for another program to make one |
  | Slack   | Makes the app from a form HQ has filled in, then copies its client ID and secret back. Slack hands them over in no other way                                       |

  A team that already has an app there presses **I already have one** and enters its client ID and secret.

- **Some connectors ask for a key although the service has a sign-in** at a server of its own: Stripe and Vercel, for example. HQ
  lists that server first, as **You sign in**.
- **The rest have no sign-in for other software.** Their key is typed in once, is sealed on your server, and is never shown again or
  given to an agent.

### Manage the connectors

For the tools server of your host, and for an integration with `manage: true`. It is behind each connector's name in You, **Connectors**, so that whoever only
uses them never meets it.

| You want to                              | Go                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Choose who may use one                   | Open it, **Who can use it**: everyone, some groups, or only who added it. A new one is for everyone  |
| Make a group of people                   | **Groups**, under the list                                                                           |
| Let your agents use only some connectors | **Your agents may use**, under the list: all, some or none (the tools server of your host)           |
| End another sign-in of yours there       | The same place, **Also signed in as you**                                                            |
| Put one on a schedule                    | Open it, **On a schedule**. Yours alone, or for everyone when a manager turns it on                  |
| Have a service tell it of something      | Open it, **When something happens at a service**                                                     |
| See or change its code                   | Open it, **See the code**. What does not build is saved and not used                                 |
| Add a tool server that is in no list     | **See all connectors**, **Not listed? Add it by its address**. It must be one that people sign in to |
| Get an idea of what to ask               | Your agent's conversation while it is empty, or Home on a phone. One tap asks it                     |
| Get a task when a release is worth it    | One of GitHub's lines there ([how it works](#get-a-task-for-a-release-worth-taking))                 |
| See what was used                        | **What was used**, under the list: 30 days, everyone's for a manager and your own otherwise          |

Schedules and webhooks show only when the connector has some. A change to what your agents may use holds from their next call.

### Get a task for a release worth taking

**Release checks** is an automation like any other, ready to be added. Once GitHub is connected, a manager's
empty conversation offers **Make a task when a release is worth taking**. It is also in You, **Connectors**, **See all connectors**,
as **Release checks**. They sign in to GitHub for the
account that looks while nobody is there, and that is all: it looks at once, and then every day. Its page has the schedule, to
turn off or run again, and You, **Automations** says how each look went.

- **What it reads:** the lock files (pnpm, npm, Yarn, Bun) and the container images in the Dockerfiles and Compose
  files of the repositories your server knows. Then it reads the releases and security advisories on GitHub.
- **What becomes a task:** a release that fixes a known security problem in the version you use, or a minor or major release that
  is at least three days old and adds something. Not every release: a patch that only fixes small things is left out.
- **How many:** at most three open at once, and one for each thing you use. A newer version is a comment on the open task. A
  security fix never waits for the others.
- **What you do with it:** **Ask my agent** hands it to your agent in the task's own thread. **Not now** closes it: that version is not
  suggested again, and nothing but a security fix for 30 days.
- **What it looks at:** the images your projects run and the packages most of them share, twelve in all, and security fixes for
  everything. To change that, press **See the code** and open `settings.ts`: how many, and the names to leave out.

It changes nothing on GitHub, and on the board it can only write tasks in one channel, `releases`. It works with the tools
server of your host, or an integration with `manage: true`. It stops when the person who added it leaves the team; remove it
and add it again then. It does
not see versions written inside your own code, nor dependencies of languages other than JavaScript.

## What HQ keeps

Your connection, encrypted on the gateway, and for the release checks who added them and a hash of the key they write tasks with. The connectors, the accounts, the automations and the state of every
run are read from the integration each time they are shown. When some connectors do not answer, the list names them.

Your token goes to `api` and nowhere else. It is never in a page, a log, an error or a pod.

## What the system must answer

### Sign-in

The gateway finds the sign-in from `api`: the protected-resource metadata of that address (RFC 9728), then the
authorization server's metadata (RFC 8414). The authorization server must support PKCE with `S256`, and either accept a
client metadata document as the client id or have a registration endpoint (RFC 7591), where the gateway then registers
itself each time a person connects. Nothing is registered there by hand. The token is asked for `api` (RFC 8707).

### Calls

All paths are under `api`, take and return JSON, and carry the person's token as a bearer. `{org}` is the
`organization` that `/context` answered.

| Call                                                                                    | What HQ reads from the answer                                                  |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /context`                                                                          | `organization`, `slug`, `role` (`owner` and `admin` may change what is shared) |
| `GET /organizations/{org}/inventory`                                                    | `apps`, `accounts`, `appLinks` (shared accounts), `links` (the person's own)   |
| `GET /organizations/{org}/catalog?search=&limit=`                                       | A list of `{id, name, description}`                                            |
| `POST /organizations/{org}/apps/install` with `{entry, name}`                           | The app                                                                        |
| `GET /organizations/{org}/apps/{app}`                                                   | The app, with `requirements.accounts`                                          |
| `DELETE /organizations/{org}/apps/{app}`                                                | Any JSON body                                                                  |
| `POST /organizations/{org}/apps/{app}/accounts/{app or user}/{requirement}/connections` | A connection (below)                                                           |
| `GET /organizations/{org}/connections/{id}`                                             | A connection                                                                   |
| `DELETE /organizations/{org}/accounts/{account}`                                        | Any JSON body                                                                  |
| `GET /organizations/{org}/apps/{app}/workflows`                                         | A list of `{name, description, inputSchema}`                                   |
| `GET /organizations/{org}/apps/{app}/workflow-runs?limit=`                              | `items`: `{id, app, workflow, status, createdAt, failure}`                     |
| `POST /organizations/{org}/apps/{app}/workflow-runs` with `{workflow, input, key}`      | The run. The same `key` again answers the first run and starts nothing         |
| `POST /organizations/{org}/apps/{app}/workflow-runs/{run}/terminate`                    | The run                                                                        |

**A connection** is `id`, `url`, `target.name` and `state.status` (`pending`, `completed` or `expired`). There are two
ways to finish one, and the system chooses:

- **On its own page.** `provider.definition.auth` is empty or absent. HQ opens `url` and asks again until it is done.
- **In HQ's app.** `provider.definition.auth` names the ways to connect. HQ then also needs `provider.id`,
  `redirectUri` and these calls:

| Call                                                                                                     | When                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `POST /organizations/{org}/connections/{id}/submit` with `{method, fields}`                              | A way of type `secrets`: its `fields` is a JSON Schema, and `plain` names the fields that are not secret |
| `GET /organizations/{org}/providers/{provider}/oauth/{method}/setup`                                     | A way of type `oauth2`: `mode` (`automatic` needs no OAuth app), `issuer`, `clients`                     |
| `POST /organizations/{org}/connections/{id}/oauth/start` with `{method, client}`                         | The person signs in: `authorizationUrl`, or `status` `completed`                                         |
| `GET` and `POST /organizations/{org}/oauth-clients`, `PATCH /organizations/{org}/oauth-clients/{client}` | A manager saves the team's OAuth app, or changes it; a change carries the `revision` it was made from    |

A run's `status` is `queued`, `running`, `waiting`, `paused`, `complete`, `errored` or `terminated`. Fields HQ does
not read may be left out or added.

A refusal is an ordinary HTTP status. HQ shows its own sentence for it and never the system's text, except the
reason a run of yours failed.

| Status         | What the person is told                                                          |
| -------------- | -------------------------------------------------------------------------------- |
| 401            | Connect again                                                                    |
| 403            | Connect again and allow it, or that only an owner or admin there can change this |
| 404            | It is no longer there                                                            |
| 409            | It changed there in the meantime                                                 |
| 400, 422       | The input was not accepted                                                       |
| 429            | Try again shortly                                                                |
| 5xx, no answer | It could not be reached. A call waits 15 seconds                                 |

### Calls for managing

Only an integration with `manage: true` must answer these. All are under `/organizations/{org}`.

| Call                                                                                                                                                 | For                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `POST /apps/import` with `{source: {kind: "mcp", name, url}}`                                                                                        | Adding a tool server by its address                     |
| `GET` and `PATCH /apps/{app}/access`                                                                                                                 | Who may use an app: `audience`, `revision`, `canManage` |
| `GET` and `POST /groups`, `GET`, `PATCH` and `DELETE /groups/{group}`                                                                                | Groups of people                                        |
| `GET /apps/{app}/schedules/definitions`, `PATCH /apps/{app}/schedules/{name}`, `POST …/run`, `GET /scheduled-runs?app=`                              | Schedules; a shared one is changed with `scope: "app"`  |
| `GET /apps/{app}/webhook-definitions`, `…/webhook-sources`, `…/webhooks`, `PUT …/webhook-sources/{account}/config`, `POST …/webhooks/{id}/reconcile` | Webhooks                                                |
| `POST /apps`, `DELETE /apps/{app}`, `POST …/accounts/app/{requirement}/connections`, `POST /connections/{connection}/submit`                         | Adding the release checks                               |
| `GET /apps/{app}/workspace`, `GET …/deployments`, `POST …/commits`, `POST …/deploy`, `POST …/activate`                                               | An app's code and its versions                          |
| `GET /tool-calls?range=&status=&cursor=`                                                                                                             | What was used                                           |

## Your agents

**With the tools server of your host there is nothing to set up.** Every pod's agents have it as `team-tools`, linked to
their person when that person first opens the web app. They may use every connector the person can, until the person
[chooses fewer](#manage-the-connectors). The agents act as
them and never hold the credential: the pod's proxy adds it. So a repository that turns the proxy off
(`egress.proxy.enabled: false`) does not get it. A pod has it from its next provision.

**An integration that runs elsewhere** may have an MCP address of its own. List that under `agents.http` in the
dev-container file ([the dev-container file](devcontainer.md)), with a `connect` block.

A person stays in charge. A tool that asks for approval gives the agent a link to HQ's web app, which shows the action and
all that the agent gave it. Only that person, signed in, can allow it there: an agent's own token is refused. If a dev-container file lists the tools
server for itself, HQ leaves that entry as it is: keep `?elicitation_mode=browser` in its address, because without it such
a tool can run without asking.

## Limits

- Files that a run produces are not shown. Open them at the integration.
- An app's own web page is not shown either.
- A scheduled run that asks first is announced for the tools server of your host only, for a schedule you turned on in HQ or whose page you opened there.
- Holding agents to some connectors, and finishing a webhook that is made by hand at a service, work for the tools server of your host only.
- Answering an agent in HQ's app works for the tools server of your host. One that runs elsewhere shows its own page for it.
- A signed-in gateway is needed, because a connection belongs to a person.
