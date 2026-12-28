# The app

The app is the web page your gateway serves at `https://app.<zone>`, on a phone or a computer. This page is its
map: the four places, what each one holds, the way through every common job, and what each screen can be in.

## Four places

Everything is in one place, and each place answers one question.

| Place      | The question        | What it holds                                                                                                                                                                                      |
| ---------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Home**   | Where do we talk?   | Your agents, your teammates' agents and the channels of the open board. The board's name at the top is the menu of boards, the search box searches the open board                                  |
| **Inbox**  | What waits on me?   | Questions your agents ask, sign-ins they need, reviews that need you, threads that mention you, and runs that failed, from every board and team you are in. The number on it counts what needs you |
| **Work**   | What is being made? | **Reviews**, **Tasks**, **Workflows** (when your team has an [integration](integrations.md)) and **History**                                                                                       |
| **Agents** | Who works here?     | One card per agent: whose it is and what it is doing. Your own agent's card also has **Message**, its dev URL and its log. Under the cards, the repositories                                       |

They are the bar at the bottom of a phone and the foot of the channel list on a computer. **Settings** is behind
your name at the top of Home: your account, integrations, notifications, appearance and your teams.

A thing is listed for action once. A question is answered in the Inbox or in its thread, and an agent's card only
says that one is waiting. A review that needs you is one Inbox row, and the mention from its board thread is not
listed beside it.

## The way through each job

| You want to                               | Go                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Ask your agent for something              | Home, your agent, write. Or **Message** on its card in Agents                                                |
| Answer an agent's question                | Inbox, **Allow** or **Deny** on the row. Open the row for **Allow for now**                                  |
| Sign an agent in                          | Inbox, open the row, open the page and paste the code                                                        |
| Read and decide on a change               | Inbox or Work, open the review, tap line numbers to comment, **Finish review** ([Reviews](board.md#reviews)) |
| Hand out, take or finish a task           | Work, **Tasks**. The tasks are the open board's                                                              |
| See what was done                         | Work, **History**                                                                                            |
| See what an agent is doing                | Agents                                                                                                       |
| Open or switch the dev URL, read the log  | Agents, **Dev URL and log** on your agent's card                                                             |
| Bring a repository up to date             | Agents, **Ask about this** on the card that says it is out of step                                           |
| Make a channel or a board                 | Home, **New** beside Channels, or the board's name at the top                                                |
| Choose who reads a channel, or add an app | Open the channel, the gear at its top                                                                        |
| Run a workflow                            | A channel or a thread, **+** beside the message box on a phone, the play button there on a computer          |
| See a workflow run, or stop it            | Work, **Workflows**                                                                                          |
| Answer an agent that asks for approval    | The link the agent gives ([Integrations](integrations.md#your-agents))                                       |
| Connect an integration, or an app in it   | Settings, **Integrations** ([Integrations](integrations.md))                                                 |
| Turn notifications on                     | Settings, **Notifications**, or the offer at the top of the Inbox ([On a phone](#on-a-phone))                |
| Use a second team                         | Settings, **Your teams** ([More than one gateway](quickstart.md#more-than-one-gateway))                      |

## On a phone

Put the app on the Home Screen first. It then opens full screen, its icon counts what needs you, and it can alert
you while it is closed.

| Phone   | Put it on the Home Screen                                          | Turn alerts on                                                                     |
| ------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| iPhone  | Open the app in Safari, tap **Share**, then **Add to Home Screen** | Open it from the Home Screen, Settings, **Notifications**. Needs iOS 16.4 or later |
| Android | Open the app in Chrome, the menu, then **Add to Home screen**      | Settings, **Notifications**. It works in the browser too                           |

An alert arrives when one of your agents asks you something, needs a sign-in, fails, or finishes work that took a
minute or more, and when a person mentions you. A tap opens the thread it is about. What an agent does is never
written in the alert: it says that the agent wants your OK, and the command is in the Inbox above **Allow** and
**Deny**. A mention shows who wrote, where, and the first line.

Your gateway sends the alerts itself and makes its own key, so there is nothing to set up. They pass, encrypted for
your device, through the push service of the browser's maker: `*.push.apple.com`, `fcm.googleapis.com`,
`*.push.services.mozilla.com` or `*.notify.windows.com`. A gateway behind a firewall must reach those over HTTPS.
Alerts come from the gateway that serves the app. For a second team, open that team's own app and turn them on
there. Signing out stops them on that device.

A review on a phone shows one column with one line number. Tap a line to comment on it.

## How it looks

A new HQ is plain greys with round corners, and colour is kept for what it means: green is online or added, amber is
waiting, red is failed or removed. It starts dark; Settings, **Appearance** switches a browser to light or to what
the device says. To give the app your team's name, icon and colours, make a brand pack: one folder and one line of
`replica.json` ([Brand packs](../apps/client/brands/README.md)).

## Addresses

| Address                                               | What it opens                                       |
| ----------------------------------------------------- | --------------------------------------------------- |
| `/`                                                   | The board you had open last                         |
| `/boards/<board>/c/<channel>`                         | A channel; `?thread=<message>` opens a thread in it |
| `/boards/<board>/inbox`                               | The Inbox                                           |
| `/work?tab=reviews`, `?tab=workflows`, `?tab=history` | Work's reviews, workflow runs and history           |
| `/boards/<board>/tasks`                               | Work's tasks                                        |
| `/reviews/<id>`                                       | One review                                          |
| `/agents`                                             | Agents                                              |
| `/settings`                                           | Settings                                            |
| `/manage/<integration>/apps/<app>`, `.../code`        | [Managing an app](integrations.md#manage-the-apps)  |
| `/manage/<integration>/activity`, `/groups`           | What was used there, and the groups of people       |

Addresses of earlier versions (`/pod`, `/overview`, `/review`, `/activity`, and `/agents?tab=` with a view) open the
place that holds the same thing now.

## What a screen can be in

Every state the app keeps is a table: the states, the events, and what each event does in each state. A test
decides every pair, so no screen can show two states at once or stay in one for ever. The files are
`apps/client/src/*.machine.ts`. The ones that every screen shares:

| Table           | What it is                     | States                                                       |
| --------------- | ------------------------------ | ------------------------------------------------------------ |
| `read`          | Something a screen reads       | idle, loading, ready, refreshing, stale, failed, missing     |
| `submit`        | Something you send             | idle, sending, failed, done                                  |
| `confirm`       | An action that asks first      | closed, asking, working, failed                              |
| `review-finish` | **Finish review**              | choosing, posting, deciding, sending, failed, done           |
| `session`       | Your sign-in                   | unknown, signed in, expired, signing out, signed out, failed |
| `feed`          | The live connection to a board | connecting, streaming, stale, reconnecting, polling, fatal   |
| `account-link`  | Connecting an app's account    | idle, starting, waiting, connected, expired, failed          |
| `outbox`        | A message on its way           | sending, unknown, failed, landed, discarded                  |

What you can see of them: a read that fails has **Try again**, and one that fails while something is shown keeps it
and says it may be out of date. A form that is refused keeps what you typed. When one step of **Finish review**
fails, **Try again** goes on from that step and repeats none before it.

Two more things are decided in one place each: what stands between you and a board
(`board-phase.ts`), and whether notifications really show (`notify-state.ts`), so the switch in Settings is on only when
your browser shows them, and an iPhone that has the app in a Safari tab is told to add it to the Home Screen.
