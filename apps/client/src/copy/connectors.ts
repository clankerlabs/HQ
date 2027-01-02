// src/copy/connectors.ts -- the words of connectors, the apps behind them, automations and approvals.

import type { Ideas } from "../connectors/connectors.ts";

/** What a connection is for: the key the pod's agents use, or the app's own. */
export type Purpose = "agents" | "app";

// A service that has given the team no access (gateway: `access`, `access_required`).
// The service's display name is the data's own (gateway's `service`); the sentence
// is the same for every service, and plain when no name came with it. Where to
// ask is the service's own host (gateway's `host`, from the data); without one
// the sentence sends the person to whoever runs the team.
export const ACCESS = (service: string, host: string | null | undefined) =>
  `Your team does not have ${service} access yet. ${host ? `Request it from ${host}.` : "Ask whoever runs your team."}`;
export const ACCESS_GENERIC =
  "Your team does not have access to this service yet. Request it from the service.";

// You -> Connectors. The tools server beside the gateway is not named to anybody: its connectors are simply the
// team's (CONNECTORS below). Any other outside service has a card of its own in the same section: it may be connected for
// two things, each its own approval there, your agents using it and using its automations here (gateway's /connect
// rows, grouped by `service`). Its display name is the data's own; no name of one is written here.
export const CONNECT = {
  title: "Connectors",
  // a card whose only name is the id somebody gave it in a file: never the id
  unnamed: "Your account",
  notConnected: "Not connected",
  connected: "Connected",
  connectedAs: (who: string) => `Connected as ${who}`,
  since: (when: string) => `since ${when}`,
  // what connecting allows, in two plain lines
  allow: {
    agents: "Your agents can use it",
    app: "You can use its automations here",
  },
  // what a half-finished connection still lacks (said when the first approval was given and the second not)
  lacks: { agents: "your agents using it", app: "using its automations here" },
  half: "Half connected",
  partial: (what: string) => `Still to allow: ${what}.`,
  // What the connection covers at the service: chosen there, named here by the service's own labels.
  covers: (labels: readonly string[]) => `Covers: ${labels.join(", ")}`,
  noCovers: "Nothing chosen yet",
  manage: "Manage",
  manageCovers: "Choose what it covers",
  connect: "Connect",
  opening: "Opening…",
  finish: "Finish connecting",
  readFailed: "Could not check this connection.",
  checkAgain: "Check again",
  disconnect: "Disconnect",
  disconnecting: "Disconnecting…",
  confirmTitle: (service: string, purpose: Purpose) =>
    `Disconnect ${service} for ${purpose === "app" ? "this app" : "your agents"}?`,
  confirmBody: {
    agents:
      "Your agents stop using it with your account. You can connect again any time.",
    app: "You can no longer start its automations here. Nothing is deleted, and you can connect again any time.",
  },
  cancel: "Cancel",
  // The one line on your agent's page while the agents' half is not connected: the card is in You.
  agentsNeed: (service: string | null | undefined) =>
    `Your agents cannot use ${service || "it"} yet. Allow it in You, under Connectors.`,
  openSettings: "Open Connectors",
  // A connection (or a disconnection) reaches your agents by itself, in a few seconds.
  applyHint: "Done. Your agents can use it in a few seconds.",
  // One only this app uses (no agents' approval on it): ready at once.
  appConnected: "Connected. Its automations are here now.",
  disconnected: (service: string, purpose: Purpose) =>
    `${service} is disconnected for ${purpose === "app" ? "this app" : "your agents"}.`,
  failed: "The connection did not change. Try again.",
  // Why the consent page came back without a connection: the reason code
  // (`?connect_error=`), worded here. Never the service's own message.
  errors: {
    state: "That connection did not start here, or took too long. Try again.",
    denied:
      "You said no at the service. Nothing was connected. Press Connect to try again.",
    bad_code:
      "That took too long, so nothing was connected. Press Connect to try again.",
    token: "The service did not complete the connection. Try again.",
    mint: "You said yes, but the connection did not finish. Press Connect to try again.",
    // The service says this team has no access to it yet: not a fault, and trying again changes nothing.
    access: ACCESS_GENERIC,
    discovery: "The service could not be reached to sign in. Try again later.",
    unsupported:
      "This service does not let people sign in from here. Choose another connector.",
    unknown_server:
      "That connector is no longer here. Open You to see the ones your team has.",
    not_configured:
      "Connectors are not set up yet. Ask whoever set HQ up for your team.",
    failed: "The connection did not complete. Try again.",
    client_needed:
      "This service has to be set up once for your team first. Ask whoever looks after your team’s connectors.",
    sign_in_over: "That sign-in is over. Start again.",
  },
  // The service's own display name and host, when they came with the refusal.
  accessRefused: ACCESS,
  errorOther: "The connection did not complete. Try again.",
  // Under Manage, what each connection is for.
  note: {
    agents:
      "Your agents use it from your cloud computer, and it never holds your key.",
    app: "This app uses it for you, for its automations. Your cloud computer never gets it.",
  },
};

// The connectors of the team: the list in Settings, and connecting one (src/connectors/connectors.ts, src/connectors/connecting.ts name the
// states these are the words of).
export const CONNECTORS = {
  // what most teams start with: Connect adds it to the team and goes on to its account
  starters: ["GitHub", "Google", "Slack"],
  loading: "Getting your connectors…",
  unread:
    "We can’t show your connectors right now. Your agents are not affected.",
  none: "No connectors yet.",
  // a line of the list
  connect: "Connect",
  connectApp: (app: string) => `Connect ${app}`,
  connectedAs: (who: string) => `Connected as ${who}`,
  connected: "Connected",
  ready: "Ready. It needs no account.",
  waits: "Set up for your team. Connect your account to use it.",
  details: (app: string) => `Open ${app}`,
  // who sets one up for the team
  ask: (login: string) => `Ask @${login}`,
  asked: (login: string) => `You asked @${login}. They see it on their Home.`,
  askMessage: (login: string, app: string) =>
    `@${login} please connect ${app} for the team. It is in You, under Connectors.`,
  managers: (logins: readonly string[]) =>
    `${logins.map((l) => `@${l}`).join(", ")} can set up connectors for the team.`,
  noManager:
    "Nobody can set up connectors yet. Ask whoever set up HQ to choose a manager.",
  chooseManager: "How to choose a manager",
  noManagerThere:
    "Only an owner or admin of this service can set up connectors for the team.",
  // the catalog
  add: "See all connectors",
  addTitle: "All connectors",
  addBody: "Choose one, then sign in to it.",
  search: "Find a connector",
  noMatch: "No connector has that name. Try another word.",
  way: { token: "Asks for a key", none: "No account needed" },
  byAddress: "Not listed? Add it by its address",
  byAddressBody:
    "Many services give agents an address of their own. Each person then signs in with their own account.",
  serverName: "Name",
  serverUrl: "Address",
  addServer: "Add it",
  adding: "Adding…",
  // behind the list
  activity: "What was used",
  groups: "Groups",
  // connecting one, step by step
  opening: "One moment…",
  notNow: "Not now",
  tryAgain: "Try again",
  setupBody: (app: string) => `Set up ${app} for your team. You do this once.`,
  setupApart:
    "This is separate from signing in to HQ, so you can change it later without locking anyone out.",
  setupThere: (app: string) =>
    `${app} asks you three things in a row: to create it, to pick projects, and to sign in. Then you come back here.`,
  setupUnfinished: (app: string) =>
    `${app} is not set up yet. Press Continue to go on.`,
  goOn: "Continue",
  owner: "Which GitHub account owns your team’s code?",
  ownerMe: "My own account",
  projectsBody: (app: string) =>
    `${app} is set up. Now choose the projects your agents may work on.`,
  projectsPick:
    "When it asks for projects, press “Only select repositories” and pick them.",
  projectsNamed: (names: readonly string[]) =>
    `Your team works on ${names.join(", ")}.`,
  projectsUnfinished: "No projects were chosen yet.",
  projectsRequested:
    "An owner of the GitHub account has to say yes first, and has been asked. Come back here after that.",
  projects: "Choose projects",
  projectsDone: "I already chose them",
  signInBody: (app: string) => `Connect your own ${app} account.`,
  sharedNote: "Everyone here will use this account.",
  startsNote:
    "Once you sign in, HQ does this by itself with that account. You can turn it off any time.",
  ownNote: "Only you and your agents will use this account.",
  cancelled: (app: string) => `You cancelled at ${app}. Nothing was connected.`,
  unfinished: (app: string) =>
    `You did not finish at ${app}. Nothing was connected.`,
  failed: (app: string) =>
    `${app} did not finish the sign-in. Nothing was connected. Try again.`,
  done: (app: string, who: string) =>
    who ? `${app} is connected as ${who}.` : `${app} is connected.`,
  doneAgents: "Your agents can use it now.",
  doneNotYet:
    "You chose which connectors your agents may use, and this one is not among them.",
  letThem: "Let my agents use it",
  tryIt: "Ask my agent to try it",
  tryItMessage: (app: string) =>
    `${app} is connected now. Please try it and tell me what you can do with it.`,
  toList: "Back to Connectors",
  toChat: "Back to the conversation",
  goOnHere: "Go on with your agent",
  needs: (agent: string, app: string) => `${agent} needs ${app}.`,
  tellGoOn: (agent: string) => `Tell ${agent} to go on`,
  goWithoutMessage: (app: string) =>
    `I am not connecting ${app} now. Please go on without it.`,
  goOnMessage: (app: string) => `${app} is connected. Please go on.`,
  expired: "This took too long, so it was stopped. Nothing was connected.",
  waiting: "Finish in the page that opens, then come back here.",
  openPage: (app: string) => `Sign in to ${app}`,
  notSetUpYet: "Not set up for your team yet.",
  notSetUp: (app: string) => `${app} is not set up for your team yet.`,
  accountTitle: "Connect an account",
  saving: "Saving…",
  returning: "Finishing the sign-in…",
  // the ways to connect an account
  ways: "How to connect",
  typeInstead: "I have an access key",
  signInInstead: "Sign in instead",
  needed: (field: string) => `${field} is needed.`,
  badNumber: (field: string) => `${field} is a number.`,
  choose: "Choose one",
  // the team's own app at a service, where its manager makes it with less than one tap
  haveOne: "I already have one",
  goBack: "Go back",
  openMake: (app: string) => `Open ${app}`,
  fileBody: (app: string) =>
    `Make a web app at ${app} with the address below, download the file it offers at the end, and choose it here.`,
  chooseFile: "Choose the file",
  fileNotWeb:
    "That file is for a desktop app. Make one of the kind “Web application”.",
  fileOther:
    "That is not the file with the client ID. It is the one offered when the app was made.",
  fileNoAddress:
    "The app does not have the address yet. Add the address to the app, download the file again, and choose it.",
  formBody: (app: string) =>
    `${app} opens with the form filled in. Make the app, then copy its client ID and secret from its page to here.`,
  handBody: (app: string) =>
    `${app} needs an app of your team’s for signing in. Make one with the address below, then enter what it gives you.`,
  redirect: "Address to give it",
  copy: "Copy",
  copied: "Copied",
  clientId: "Client ID",
  clientSecret: "Client secret",
  saveSetup: "Save and go on",
  changeSetup: "Change how it is set up",
  // the page of one
  account: "Account",
  signInAgain: "Sign in again",
  signInAgainBody:
    "Sign in again if it stopped working, or to use another account.",
  disconnect: "Disconnect",
  disconnectOwn: (app: string) =>
    `Disconnect ${app}? Your agents stop using your account. The team’s setup stays.`,
  disconnectShared: (app: string) =>
    `Disconnect ${app}? Everyone here stops using this account. The team’s setup stays.`,
  remove: (app: string) => `Remove ${app}`,
  removeBody: (app: string) =>
    `${app} is removed for everyone here, with the accounts it uses. You can add it again.`,
};

// What to ask with a connector, in an empty conversation once it is connected (src/connectors/connectors.ts `suggestionsOf`), by its name.
export const IDEAS: Readonly<Record<string, Ideas>> = {
  github: {
    ask: [
      "Show me what is waiting for my review.",
      "Which of my issues should I start with?",
    ],
    add: {
      entry: "Release checks",
      says: "Make a task when a release is worth taking.",
    },
  },
  google: {
    ask: [
      "What is on my calendar tomorrow?",
      "Find the document I worked on last week.",
    ],
  },
  slack: {
    ask: [
      "Tell me what I missed in Slack today.",
      "Find what we decided last week, and who has something to do.",
    ],
  },
};

// One connector, on pages of its own behind its line in Settings.
export const MANAGE = {
  // who may use it
  who: "Who can use it",
  audience: { everyone: "Everyone", groups: "Groups", creator: "Private" },
  audienceNote: {
    everyone: "Everyone on the team can use it.",
    groups: "Only the people of the groups you choose can use it.",
    creator: "Only the person who added it can use it.",
  },
  save: "Save",
  saving: "Saving…",
  noGroups: "There is no group yet.",
  makeGroup: "Make a group",
  pickGroup: "Choose at least one group.",
  nothing:
    "This connector does nothing by itself. Your agents use it when you ask them to.",
  // what it does at a set time
  schedules: "On a schedule",
  mine: "Yours alone",
  shared: "For everyone",
  ask: "Ask me before it changes anything",
  next: (when: string) => `Next run ${when}`,
  last: (how: string, when: string) => `${how} ${when}`,
  went: {
    succeeded: "Went well",
    failed: "Failed",
    cancelled: "Stopped",
  } as Readonly<Record<string, string>>,
  ended: "Ended",
  running: "Running now",
  runNow: "Run it now",
  waiting: "Asking you something",
  answer: "Answer",
  needsAccount: "Connect your account first.",
  // what a service tells it
  webhooks: "When something happens at a service",
  webhookOn: "Listening",
  webhookSoon: "Being set up",
  webhookFailed: "Not working",
  webhookOff: "Off",
  webhookOver: "Turned off. It is still to be removed at the service.",
  webhookFinish: "Finish setting it up",
  webhookChange: "Change",
  webhookSet: "Turn on",
  webhookRetry: "Try again",
  webhookStop: "Turn off",
  webhookStopBody: "This connector no longer hears about this.",
  webhookRemove: "Remove the address",
  webhookRemoveBody:
    "This connector no longer listens. At the service, remove what has this address, then say so here.",
  webhookUnknown: "This one can only be set by one of your agents.",
  webhookTitle: "Set up at the service",
  webhookRemoveTitle: "Remove at the service",
  webhookAddress: "Address",
  webhookSecret: "Secret",
  webhookSecretAsk: "The secret the service gave you",
  webhookDone: "I added it",
  webhookRemoved: "I removed it",
  webhookSaid: "That is all. It is told when something happens.",
  webhookGone: "That is all. It is gone.",
  webhookBack: "Done",
  // its code
  code: "Code",
  codeOpen: "See the code",
  file: "File",
  notText: "This file is not text.",
  readOnly: "Only a manager, or who added this connector, can change it.",
  saveCode: "Save and use it",
  savedLive: "Saved, and in use now.",
  savedNot:
    "Saved, but it does not work yet, so the version before is still in use:",
  versions: "Versions",
  inUse: "In use",
  useThis: "Use this one",
  leave: "What you wrote is not saved.",
  // what was done
  activity: "Activity",
  noActivity: "Nothing was used in the last 30 days.",
  every: "Everything",
  failed: "Failed",
  denied: "Not allowed",
  older: "Show older",
  status: {
    succeeded: "Done",
    failed: "Failed",
    denied: "Not allowed",
    expired: "Not answered",
    "awaiting-approval": "Waits for a yes",
  } as Readonly<Record<string, string>>,
  // groups
  groups: "Groups",
  groupsBody:
    "People who may use the same connectors. Choose a group on the page of a connector.",
  newGroup: "New group",
  editGroup: "Change",
  groupName: "Name",
  people: "People",
  peopleIn: (n: number) => (n === 1 ? "1 person" : `${n} people`),
  removeGroup: "Remove",
  removeGroupBody: (name: string) =>
    `The people of ${name} lose the connectors it was chosen for.`,
  // what the person's agents may use
  agents: "Your agents may use",
  agentsMay: { all: "All", some: "Some", none: "None" },
  agentsNow: { all: "All connectors", none: "No connectors" },
  agentsCount: (n: number, of: number) => `${n} of ${of} connectors`,
  agentsBody: {
    all: "Connectors added later are included.",
    some: "Choose which ones. Connectors added later are not included.",
    none: "Your agents can use no connector. Your accounts stay connected, so you can change this any time.",
  },
  agentsNotReady: "Connect your account to it first",
  agentsPick: "Choose at least one connector, or choose None.",
  agentsChange: "Change",
  agentsUnread: "We can’t show what your agents may use right now.",
  others: "Also signed in as you",
  endOther: "Sign out",
  endOtherBody: (name: string) => `${name} can no longer use your connectors.`,
};

// What an agent asks before it goes on, on its own page.
export const APPROVE = {
  title: "Your agent is asking",
  allow: (app: string) =>
    app ? `Let your agent use ${app}?` : "Let your agent do this?",
  answer: (app: string) =>
    app
      ? `Your agent needs an answer for ${app}`
      : "Your agent needs an answer",
  action: "Action",
  input: "With this",
  terms: "What you agree to",
  remember: "Ask me again?",
  once: "Yes, every time",
  scopes: {
    session: "Not while this agent is running",
    always: "Never for this action",
  } as Readonly<Record<string, string>>,
  yes: "Allow",
  no: "Don't allow",
  send: "Send",
  skip: "Don't answer",
  sending: "Sending…",
  allowed: "Allowed. Your agent carries on.",
  sent: "Sent. Your agent carries on.",
  refused: "Not allowed. Your agent is told.",
  answered: "This was answered already.",
  over: "This request is over. Your agent can ask again.",
};

// Automations: the runs at every connected integration.
export const RUNS = {
  title: "Automations",
  none: "No automations yet",
  notConnected: (service: string | null) =>
    service
      ? `Connect ${service} to see its automations.`
      : "Connect one of your connectors to see your automations.",
  connect: "Open Connectors",
  status: {
    queued: "Waiting to start",
    running: "Running",
    waiting: "Waiting",
    paused: "Paused",
    complete: "Done",
    errored: "Failed",
    terminated: "Stopped",
  },
  stop: "Stop",
  stopping: "Stopping…",
  unread: (apps: readonly string[]) =>
    `We can’t show the automations of ${apps.join(", ")} right now. Try again later.`,
};

// What my own agent does again and again (src/connectors/automation.ts), and the page of everything that starts by itself.
export const ADDRESS = {
  needs: (agent: string, host: string) => `${agent} wants to reach ${host}`,
  means:
    "For one hour your agents can use this site, and send it what they can read, your code included.",
  allow: "Allow for an hour",
  deny: "Don’t allow",
  without: "Go on without it",
  managers: (host: string) =>
    `The people who run your HQ decide which sites agents reach. Ask them to add ${host}.`,
  until: (host: string, time: string) => `${host} is allowed until ${time}`,
  title: "Sites you allowed",
  stop: "Stop now",
  goOnMessage: (host: string) =>
    `You can reach ${host} for an hour. Please go on.`,
  goWithoutMessage: (host: string) => `Please go on without ${host}.`,
};

export const AUTOMATION = {
  turnOn: "Turn on",
  isOn: "On",
  seeAll: "See all automations",
  add: "New automation",
  /** What the message box holds then: the person finishes the sentence. */
  draft: "Every weekday at 9, ",
  none: "Ask your agent for something at a time you choose, like “every weekday at 9, tell me what broke”.",
  now: "Run now",
  last: "Last answer",
  remove: "Delete",
  removeBody: "Your agent stops doing this. What it told you before stays.",
  stopped:
    "This stopped by itself, because your message could not be sent. Turn it on to try again.",
  timers: "From your connectors",
  byHand: "Start when you want",
  start: "Start",
};
