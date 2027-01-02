# The app

The app is the web page your gateway serves at `https://app.<zone>`, on a phone or a computer. This page is its
map: the three places, what each one holds, the way through every common job, and what each screen can be in.

## Three places

| Place    | What it holds                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **Home** | One list of what you asked your agents and what waits on you, and each conversation behind its line                             |
| **Team** | The people and what their agents do, the channels, and the tasks of the open space                                              |
| **You**  | [Connectors](integrations.md), automations, your agent, notifications, appearance, the space you have open and your other teams |

They are the bar at the bottom of a phone and the foot of the list on a computer.

A space is a separate set of channels and tasks. The one you choose in You is what **Team** shows, and a new one opens there. Your
agents answer in your team's first space, so **Home** and **You** are the same whichever space you choose, and **Needs you** lists what waits in all of them.

**Home** has three groups, and one that is empty is not shown:

- **Needs you:** a question of your agent's, a sign-in it needs, a review, an answer that failed, and a message that mentions
  you, from every space and team you are in. The number on Home counts them.
- **Working:** what each agent does at the moment, and for how long.
- **Done:** the rest, the newest first.

A thing is listed once. A conversation whose agent asks you something is under **Needs you** and nowhere else.

**A conversation** is one column: what you wrote, what the agent answers, its question where it asks it, and the change it
wants you to look at. An answer that is over says how long it took; tap that to read its steps. The agent's own work goes on when you
leave, and **Stop** is at the top while it does.

## Automations

Ask your agent for something at a time: "every weekday at 9, tell me what broke". Its answer ends with a card that says what it will
do and when, and **Turn on** starts it. The agent only proposes; nothing runs until you press that. From then on HQ sends the words on
the card to that agent at that time, on your clock, as a message of yours. Each time begins a conversation of its own, on your
own agent and plan, and wakes a pod that sleeps.

You, **Automations** lists all of them, with a switch for each. Tap one to run it now, open its last answer or delete it. The schedules of your connectors are in the
same list. An automation goes on when you sign out of a device. It stops by itself when you may no longer use HQ, and its line says so.

## Split a goal

Under Team, **New** beside Tasks, write a goal and press **Have my agent split it**, or ask your agent in your own words. Its answer
ends with a card of tasks. Change the words, take tasks out or add some, pick the channel and press **Share with the team**. The agent only
proposes: no task exists until you press that.

Under Team, **Tasks**, everyone then sees the goal, how many of its tasks are done, and each task with **Take it** and **Give to my
agent**. Your card in the conversation shows the same, and who is on what. Nobody is given a task by somebody else, and no agent starts on one until its
owner hands it over.

## The first time

Home opens with three things to do: ask your agent for something, connect GitHub, and put HQ on your phone (on a computer, turn
notifications on). Each is ticked when it is done, wherever you did it, and the list goes after the last or when you press **Hide**.
Somebody who cannot set GitHub up for the team sees whom to ask. A step this device or this HQ does not offer is not listed.

On a phone the box at the foot of Home goes straight to your agent; on a computer, **Ask for something new** opens an empty conversation. The lines over the box and in an empty conversation are things to ask: one tap sends one. Each connector you connect brings its own. The button in the box names the agent and the model you write to, and changes both ([Choose the agent and the model](#choose-the-agent-and-the-model)).

## Choose the agent and the model

Press the button in the message box. It lists your agents (Claude Code, Codex, Antigravity), the models of the one you look at, and **Effort**: how
hard it thinks before it answers. One more tap picks a model; to change the agent too, tap it first. What you wrote stays, and your browser
keeps the choice of each agent for the next conversation. What the app asks an agent for you, such as **Draft reply**, goes to the same choice.

- **In a conversation** the button changes the model from your next message on. The conversation stays with the agent it began with.
- **The list is the agent's own.** Each agent says which models it offers, and HQ names none itself. An agent that lists no models picks by itself. One
  you have not used yet asks you to sign it in at your first message, and shows its models after that.
- **No model is replaced by another.** When an agent no longer offers the model you chose, its answer says so, and you choose again.
- An automation runs on the agent's own default model.

## The way through each job

| You want to                                          | Go                                                                                                                                                                                                         |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask your agent for something                         | Home, the message box on a phone or **Ask for something new** on a computer                                                                                                                                |
| Change the agent or the model                        | The button in the message box ([how](#choose-the-agent-and-the-model))                                                                                                                                     |
| Answer an agent's question                           | Home, **Allow** or **Deny** on its line. Open the line for **Allow until it finishes**                                                                                                                     |
| Ask about a teammate's conversation with their agent | Team, the person, their agent, the conversation, **Ask my agent**. Your own agent reads it and answers you                                                                                                 |
| Ask a teammate something                             | Tag them, `@` and their name, in a channel                                                                                                                                                                 |
| Answer a teammate with your agent's help             | Home, **Draft reply** under their message. The answer is written in your message box: change it and send it, or **Undo**                                                                                   |
| Sign an agent in                                     | Home, open its line, open the page and paste the code                                                                                                                                                      |
| Decide on a change                                   | Open its line, read what it does, then **Approve** or **Ask for changes** in your own words. **Open review** shows who decided what, and has your own agent check it for you ([Reviews](board.md#reviews)) |
| See what your agent's computer shows                 | **Preview** at the top of a conversation, on a computer                                                                                                                                                    |
| Hand out, take or finish a task                      | Team, under **Tasks**. **Give to my agent** hands one to yours                                                                                                                                             |
| Split a goal among your team                         | Team, **New** beside Tasks, write it, then **Have my agent split it** ([Split a goal](#split-a-goal))                                                                                                      |
| Hear of releases worth taking                        | You, **Connectors**, **GitHub** ([how](integrations.md#get-a-task-for-a-release-worth-taking))                                                                                                             |
| See what somebody and their agents did               | Team, the person                                                                                                                                                                                           |
| Read your agent's log, change what its address shows | You, **Your agent**                                                                                                                                                                                        |
| Bring a repository up to date                        | You, **Your agent**, **Ask about this** on the line that says it is out of step                                                                                                                            |
| Make a channel or a space                            | Team, **New** beside Channels. A space: You, the name beside **Space**                                                                                                                                     |
| Choose who reads a channel, or add an app            | Open the channel, the gear at its top                                                                                                                                                                      |
| Have your agent do something at a set time           | Ask it, for example "every weekday at 9, tell me what broke", then **Turn on** under its answer ([Automations](#automations))                                                                              |
| Pause, run now or delete an automation               | You, **Automations**                                                                                                                                                                                       |
| Start a connector's automation, or stop a run        | You, **Automations**, **Start**. In a channel too: **+** beside the message box on a phone, the play button there on a computer                                                                            |
| Answer a connector's scheduled run                   | Home, **Allow** or **Deny** on its line, within 15 minutes                                                                                                                                                 |
| Answer an agent that asks for approval               | The link the agent gives ([Connectors](integrations.md#your-agents))                                                                                                                                       |
| Connect GitHub, Google, Slack or more                | You, **Connectors**, **Connect** beside it ([Connectors](integrations.md))                                                                                                                                 |
| Give an agent the account it needs                   | **Connect** under its answer in the conversation. The agent then goes on                                                                                                                                   |
| Turn notifications on                                | You, **Notifications** ([On a phone](#on-a-phone))                                                                                                                                                         |
| Have no notifications for a while                    | You, **Quiet until tomorrow** or **Quiet until Monday**. They come back at nine, and **End now** ends it sooner                                                                                            |
| Use a second team                                    | You, **Your teams** ([More than one gateway](quickstart.md#more-than-one-gateway))                                                                                                                         |

## On a phone

Put the app on the Home Screen first. It then opens full screen, its icon counts what needs you, and it can alert
you while it is closed.

| Phone   | Put it on the Home Screen                                          | Turn alerts on                                                                |
| ------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| iPhone  | Open the app in Safari, tap **Share**, then **Add to Home Screen** | Open it from the Home Screen, You, **Notifications**. Needs iOS 16.4 or later |
| Android | Open the app in Chrome, the menu, then **Add to Home screen**      | You, **Notifications**. It works in the browser too                           |

An alert arrives when one of your agents asks you something, needs a sign-in, fails, or finishes work that took a
minute or more, and when a person mentions you. A tap opens the thread it is about. What an agent does is never
written in the alert: it says that the agent wants your OK, and the command is on Home above **Allow** and
**Deny**. A mention shows who wrote, where, and the first line.

**Quiet until tomorrow** and **Quiet until Monday** hold every alert on all your devices. At nine that morning, your
time, they start again, and one alert says how many came in. Home lists everything meanwhile, and a question of your
agent's waits until you answer it.

Your gateway sends the alerts itself and makes its own key, so there is nothing to set up. They pass, encrypted for
your device, through the push service of the browser's maker: `*.push.apple.com`, `fcm.googleapis.com`,
`*.push.services.mozilla.com` or `*.notify.windows.com`. A gateway behind a firewall must reach those over HTTPS.
Alerts come from the gateway that serves the app. For a second team, open that team's own app and turn them on
there. Signing out stops them on that device.

**See the code** on a phone shows one column with one line number. Tap a line to comment on it.

## How it looks

A new HQ is plain greys with round corners, and colour is kept for what it means: green is online or added, amber is
waiting, red is failed or removed. It starts dark; You, **Appearance** switches a browser to light or to what
the device says. To give the app your team's name, logo and colours, make a brand pack: one folder and one line of
`replica.json` ([Brand packs](../apps/client/brands/README.md)). The logo is one picture there, `icon.png`: the sign-in
screen, the top bar and the browser tab all show it.

## Addresses

| Address                                        | What it opens                                                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `/`                                            | Home, the same in every space                                                                         |
| `/boards/<space>/c/<channel>`                  | A channel; `?thread=<message>` opens a conversation in it                                             |
| `/boards/<space>/team`                         | Team in that space. `/boards/<space>` opens it too, but for your team's first space, which opens Home |
| `/team/<login>`                                | One person: their agents and what they did                                                            |
| `/reviews/<id>`                                | One review                                                                                            |
| `/you`                                         | You; `/you/connectors`, `/you/automations` and `/you/agent` are behind its lines                      |
| `/manage/<integration>/apps/<app>`, `.../code` | [Managing a connector](integrations.md#manage-the-connectors)                                         |
| `/manage/<integration>/activity`, `/groups`    | What was used there, and the groups of people                                                         |

## What a screen can be in

Every state the app keeps is a table: the states, the events, and what each event does in each state. A test
decides every pair, so no screen can show two states at once or stay in one for ever. The files are
`apps/client/src/*/*-lifecycle.ts`. The ones that every screen shares:

| Table           | What it is                     | States                                                       |
| --------------- | ------------------------------ | ------------------------------------------------------------ |
| `read`          | Something a screen reads       | idle, loading, ready, refreshing, stale, failed, missing     |
| `submit`        | Something you send             | idle, sending, failed, done                                  |
| `confirm`       | An action that asks first      | closed, asking, working, failed                              |
| `review-finish` | Your decision on a review      | choosing, posting, deciding, sending, failed, done           |
| `session`       | Your sign-in                   | unknown, signed in, expired, signing out, signed out, failed |
| `feed`          | The live connection to a board | connecting, streaming, stale, reconnecting, polling, fatal   |
| `account-link`  | Connecting an app's account    | idle, starting, waiting, connected, expired, failed          |
| `outbox`        | A message on its way           | sending, unknown, failed, landed, discarded                  |

What you can see of them: a read that fails has **Try again**, and one that fails while something is shown keeps it
and says it may be out of date. A form that is refused keeps what you typed. When one step of deciding on a review
fails, **Try again** goes on from that step and repeats none before it.

Two more things are decided in one place each: what stands between you and a board
(`board-phase.ts`), and whether notifications really show (`notify-state.ts`), so the switch in You is on only when
your browser shows them, and an iPhone that has the app in a Safari tab is told to add it to the Home Screen.
