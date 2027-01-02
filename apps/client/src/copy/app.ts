// src/copy/app.ts -- the words of the app around the boards: its name, its places, signing in, Home, Team, You and reviews.

import brand from "@brand/brand.json" with { type: "json" };

// The app's name: the brand pack's (brands/<id>/brand.json, picked by replica.json `brand.id`).
export const APP_NAME = brand.name;
// This replica's documentation: `docsUrl` of replica.json, injected by
// vite.config.ts at build (empty under node, where the tests import this file).
export const DOCS_URL = typeof __DOCS_URL__ === "undefined" ? "" : __DOCS_URL__;

/** One page of it: a docs site serves `<page>`, docs read on GitHub are the file `<page>.md`. Empty when no address is known. */
export const docsPage = (page: string, base: string = DOCS_URL) =>
  base ? `${base}${page}${base.includes("/blob/") ? ".md" : ""}` : "";

// One entry per route with a literal URL.  A path not in the table is still
// titled (see src/main.tsx).
export const TITLES = {
  "/": "Home",
  "/team": "Team",
  "/you": "You",
  "/you/connectors": "Connectors",
  "/you/automations": "Automations",
  "/you/agent": "Your agent",
  "/search": "Search",
  "/login": "Sign in",
};

// The three places a phone's bottom bar (and a wide screen's list) goes to (src/app/places.ts).
export const TABS = {
  label: "Main navigation",
  home: "Home",
  team: "Team",
  you: "You",
};

// The one route anyone may load without a session.
export const LOGIN_PATH = "/login";

export const SERVER = {
  loading: "Opening HQ…",
  fatalTitle: "We can’t open HQ right now",
  fatalBody: "Your messages are safe. Check your connection, then try again.",
  // Signed in, but refused: no push access to the repository that admits
  // people.  Not a connectivity problem, and the headline says so.
  accessDeniedTitle: "You cannot open this team yet",
  noWorkspace:
    "HQ is not set up yet. Ask whoever set it up for your team to finish the setup.",
  retry: "Try again",
  openSettings: "Open You",
};

// The login screen.  One button: GitHub's redirect, and back.
export const LOGIN = {
  eyebrow: "Members only",
  body: "Sign in with GitHub to reach your team.",
  button: "Continue with GitHub",
  again: "Start again",
  another: "Use another account",
  checking: "Checking sign-in",
  unavailable:
    "Signing in is not set up yet. Ask whoever set HQ up for your team.",
  redirecting: "Taking you to GitHub",
  // Why GitHub's redirect came back without a session: the worker's reason
  // code (`/login?error=`), worded here.  Never GitHub's own message.
  errors: {
    state: "That sign-in did not start here, or took too long. Try again.",
    web_flow_off:
      "Signing in with GitHub is not set up yet. Ask whoever set HQ up for your team.",
    denied: "You cancelled at GitHub. You are not signed in. Try again.",
    github: "GitHub did not complete the sign-in. Try again.",
    bad_code: "That GitHub sign-in was already used or has expired. Try again.",
    access_required:
      "This GitHub account cannot open this team yet. Ask the team to add you on GitHub.",
    no_repo_access:
      "This GitHub account cannot open this team yet. Ask the team to add you to its projects on GitHub.",
    not_allowed:
      "This GitHub account cannot open this team yet. Ask the team to add you on GitHub.",
    failed: "The sign-in did not complete. Try again.",
  },
  signedInAs: "Signed in as",
  signOut: "Sign out",
  // Signing out waits for the browser to be signed out; when it cannot, it says why and stays.
  signOutErrors: {
    offline:
      "Could not sign out. You look to be offline. Try again when you are back.",
    timeout:
      "Signing out is taking too long. Check your connection and try again.",
    failed: "Could not sign out. Try again.",
  },
  // Learned while the app is open: the sign-in ended. What was written stays on screen.
  expired: "You were signed out. What you wrote is still here.",
  signInAgain: "Sign in again",
};

// Team: the other people, the channels and the tasks (src/team/team-view.tsx), and one person's page.
export const TEAM = {
  people: "People",
  online: (agent: string) => `${agent} is online`,
  offline: (agent: string) => `${agent} is offline`,
  seen: (agent: string, when: string) => `${agent} was here ${when}`,
  agent: "Agent",
  agents: "Agents",
  history: "What happened",
  notes: "Facts every agent starts with",
  notesStart:
    "Write one short fact in each message. When a conversation begins, every agent on the team reads the newest 20 and who wrote them.",
  notesHint: "For example: the payment tests need the card 4242.",
  folderOpen: (folder: string, n: number) =>
    `${folder} · ${n} ${n === 1 ? "file" : "files"}`,
};

// You (src/app/you.tsx).
export const YOURS = {
  agent: "Your agent",
  agents: "Your agents",
  spaceName: "Space",
};

// Reviews: a change an agent or a teammate asks the team to read, comment on and decide on.
export const REVIEWS = {
  title: "Review",
  state: {
    open: "Not decided yet",
    changes_requested: "Changes asked for",
    approved: "Approved",
    closed: "Closed",
  },
  decide: {
    approved: "Approve",
    changes_requested: "Ask for changes",
    closed: "Close without deciding",
    open: "Reopen",
  },
  decided: {
    approved: "Approved.",
    changes_requested: "Changes asked for.",
    closed: "Closed.",
    open: "Open again.",
  },
  revision: (n: number) => `Version ${n}`,
  revisionPick: "Version",
  openComments: (n: number) => `${n} open ${n === 1 ? "comment" : "comments"}`,
  agent: "agent",
  person: "person",
  linked: "Open the linked change",
  files: "Files",
  seeCode: "See the code",
  viewed: "Viewed",
  viewedCount: (n: number, total: number, anybody: number) =>
    `${n} of ${total} viewed${anybody > n ? `, ${anybody} with the team` : ""}`,
  people: "Who decides, and who is here",
  says: {
    approved: "approved",
    changes_requested: "asked for changes",
    waiting: "has not decided",
    here: "is here",
  },
  reading: (names: string) => `${names} here now`,
  viewedBy: (names: string) => `Viewed by ${names}`,
  withheld: "Hidden, because it looks like a password or key",
  noLines: "No lines to show",
  commentOn: (line: number) => `Comment on line ${line}`,
  commentPlaceholder: "Say what should change, in your own words",
  saveDraft: "Save draft",
  draft: "Draft",
  removeDraft: "Remove",
  drafts: (n: number) =>
    `${n} ${n === 1 ? "comment" : "comments"} not sent yet`,
  how: "Tap a line number to comment.",
  withDrafts: (n: number) =>
    `Your ${n === 1 ? "comment" : `${n} comments`} on the code ${n === 1 ? "goes" : "go"} with it.`,
  goesOn: (agent: string) =>
    `${agent} reads your words and starts on the changes.`,
  everyoneReads: "Whoever made the change reads it, and so does the team.",
  check: "Have my agent check it",
  checkBody:
    "Your agent reads the change and tells you in plain words whether to approve. You still decide.",
  checking: (agent: string) => `${agent} is checking it…`,
  checked: (agent: string) => `${agent} checked it`,
  checkAsks: (agent: string) => `${agent} wants your OK first`,
  notChecked: (agent: string) => `${agent} could not check it`,
  suggests: {
    approved: (agent: string) => `${agent} would approve this.`,
    changes_requested: (agent: string) => `${agent} would ask for changes.`,
  },
  askMore: (agent: string) => `Ask ${agent} more`,
  finishFailed: (why: string) =>
    `That did not finish. What was already sent is kept. ${why}`,
  commentsSent: "Comments sent.",
  commentOnly: "Send only these",
  resolve: "Resolve",
  reopen: "Open again",
  resolved: "Resolved",
  sent: "Sent to the agent",
  elsewhere: "Comments on other versions",
  onRevision: (n: number) => `version ${n}`,
  peopleOnly: "Only a person can decide on a review or comment on it.",
  try: "Try it",
  tryBody:
    "Runs the app with this change on a copy of its database. What it sends out, such as an email, is really sent.",
  tryInstead: "This takes the place of the other change you are trying.",
  trying: {
    "": "Getting it ready…",
    code: "Copying the code…",
    data: "Copying the data…",
    packages: "Setting it up…",
    app: "Starting the app…",
  },
  tryStopping: "Stopping…",
  tryRuns: "The app runs with this change",
  tryRunsOld: "The app runs with an earlier version of this change",
  tryRunsBody:
    "Your team can open it too. Until you stop it, it takes the place of your own version at this address.",
  tryTeammate: (login: string) => `${login} is trying this change`,
  tryOpen: "Open the app",
  tryNewest: "Try the newest version",
  tryStop: "Stop and delete the copy",
  tryCancel: "Cancel",
  tryFailed: "The app does not start with this change",
  tryWhy: "See why",
  tryAgain: "Try again",
  missing: "There is no such review",
  missingBody:
    "The review may have been removed, or it belongs to another team.",
};

// Home's one list (src/home/home.tsx), and a conversation (src/chat/channel.tsx).
export const HOME = {
  needs: "Needs you",
  working: "Working",
  done: "Done",
  more: "Show more",
  yours: "Your conversations",
  asked: "Sent",
  ask: (agent: string) => `Ask ${agent}`,
  what: "Describe what you want",
  news: (n: number) => `${n} new ${n === 1 ? "post" : "posts"}`,
  askNew: "Ask for something new",
  pick: "Agent and model",
  pickAgent: "Agent",
  pickModel: "Model",
  pickEffort: "How hard it thinks",
  effort: "Effort",
  modelsSignIn:
    "Send it a message to sign in. Its models show here after that.",
  modelsNone: "This agent picks the model by itself.",
  copy: "Which copy of the code to work on",
  copies: {
    main: "Main copy",
    own: (agent: string) => `${agent}’s copy`,
    new: "New copy",
  },
  start: "What should I work on?",
  review: (by: string | null) =>
    by ? `${by} asks for a review` : "Ready to review",
  mentioned: (by: string) => `${by} mentioned you`,
  changes: "Changes",
  preview: "Preview",
  seeAll: "Open review",
  runAsks: (app: string) => (app ? `${app} · needs your OK` : "Needs your OK"),
  runOpen: "Answer",
  notAsked: "Your message did not go. It is still in the box above.",
};

// The first time on Home (src/home/first-steps.ts).
export const FIRST_STEPS = {
  title: "Start here",
  hide: "Hide",
  done: "Done",
  steps: {
    ask: "Ask your agent for something",
    connect: "Connect GitHub",
    phone: "Put HQ on your phone",
    hear: "Hear when an agent needs you",
  },
  askBody:
    "Your agent is an AI assistant that works on your code, and asks you before it acts. Try one of these:",
  examples: [
    "Tell me what this project does.",
    "Find one small thing to improve, and show me before you change it.",
    "Every weekday at 9, tell me what changed since the day before.",
  ],
  offline: "Your agent works on a computer of its own, which is not on yet.",
  computer: "How to set up its computer",
  notifyBody:
    "HQ tells you when an agent has a question, even while you do something else.",
  notify: "Turn on",
};

// The choices of You.
export const SETTINGS = {
  notifications: "Notifications",
  notificationsBlocked:
    "This browser blocks notifications for the app. Allow them in its site settings.",
  notificationsNone: "This browser has no notifications.",
  notificationsInstall:
    "To hear from your agents here, tap Share, then Add to Home Screen. Open HQ from your Home Screen and turn this on.",
  quiet: { tomorrow: "Quiet until tomorrow", monday: "Quiet until Monday" },
  quietUntil: (when: string) => `Quiet until ${when}`,
  quietEnd: "End now",
  quietFailed: "That did not go through. Try again.",
  appearance: "Appearance",
  appearanceModes: { system: "System", dark: "Dark", light: "Light" },
  statusOff: "Reconnecting",
  guide: "Read the guide",
};

// More than one team (src/api/gateways.ts, src/api/roster.ts): a person in two teams signs in to each, and
// their boards and what waits on them are listed together, each row named by its team.
export const GATEWAYS = {
  title: "Your teams",
  body: "You belong to more than one team. Each keeps its own spaces, and signing out of one leaves the others.",
  home: "Main",
  signedIn: "Signed in",
  signedOut: "Not signed in",
  open: "Open",
  signIn: "Sign in",
  signOut: "Sign out",
  signOutFailed: "Could not sign out of that team. Try again.",
};
