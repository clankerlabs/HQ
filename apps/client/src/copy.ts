// src/copy.ts -- the words the interface shows, in one place.
//
// The app is named by its brand pack in every sentence a user reads, and no vendor or
// protocol name reaches the screen: the server keeps its name in code and in
// the README, and this file is where the screen's own words live.
//
// THE WORDS: conversation, channel, thread, reply, agent,
// space, connector. What the app does not say to a person: workspace, server,
// coordination, fleet, dev host, plumbing, and pod (bar the one allow-listed
// sentence that says where an agent lives). `copy.test.ts` reads every string
// here and fails on one of them. A sentence is short, a button is a verb.
//
// PLAIN JavaScript, so a test reads APP_NAME from here rather than carrying a
// copy, and the title it asserts is the title the app sets.

import type { Ideas } from './connectors.ts';
import brand from '@brand/brand.json' with { type: 'json' };

/** What a connection is for: the key the pod's agents use, or the app's own. */
export type Purpose = 'agents' | 'app';

// The app's name: the brand pack's (brands/<id>/brand.json, picked by replica.json `brand.id`).
const APP_NAME = brand.name;
// This replica's documentation: `docsUrl` of replica.json, injected by
// vite.config.ts at build (empty under node, where the tests import this file).
const DOCS_URL = typeof __DOCS_URL__ === 'undefined' ? '' : __DOCS_URL__;

/** One page of it: a docs site serves `<page>`, docs read on GitHub are the file `<page>.md`. Empty when no address is known. */
export const docsPage = (page: string, base: string = DOCS_URL) => (base ? `${base}${page}${base.includes('/blob/') ? '.md' : ''}` : '');

// One entry per route with a literal URL.  A path not in the table is still
// titled (see src/main.tsx).
const TITLES = {
  '/': 'Home',
  '/team': 'Team',
  '/you': 'You',
  '/you/connectors': 'Connectors',
  '/you/automations': 'Automations',
  '/you/agent': 'Your agent',
  '/search': 'Search',
  '/login': 'Sign in',
};

// The three places a phone's bottom bar (and a wide screen's list) goes to (src/places.ts).
const TABS = {
  label: 'Main navigation',
  home: 'Home',
  team: 'Team',
  you: 'You',
};

// The one route anyone may load without a session.
const LOGIN_PATH = '/login';

const SERVER = {
  loading: 'Opening HQ…',
  fatalTitle: 'We can’t open HQ right now',
  fatalBody: 'Your messages are safe. Check your connection, then try again.',
  // Signed in, but refused: no push access to the repository that admits
  // people.  Not a connectivity problem, and the headline says so.
  accessDeniedTitle: 'You cannot open this team yet',
  noWorkspace: 'HQ is not set up yet. Ask whoever set it up for your team to finish the setup.',
  retry: 'Try again',
  openSettings: 'Open You',
};

// The login screen.  One button: GitHub's redirect, and back.
const LOGIN = {
  eyebrow: 'Members only',
  body: 'Sign in with GitHub to reach your team.',
  button: 'Continue with GitHub',
  again: 'Start again',
  another: 'Use another account',
  checking: 'Checking sign-in',
  unavailable: 'Signing in is not set up yet. Ask whoever set HQ up for your team.',
  redirecting: 'Taking you to GitHub',
  // Why GitHub's redirect came back without a session: the worker's reason
  // code (`/login?error=`), worded here.  Never GitHub's own message.
  errors: {
    state: 'That sign-in did not start here, or took too long. Try again.',
    web_flow_off: 'Signing in with GitHub is not set up yet. Ask whoever set HQ up for your team.',
    denied: 'You cancelled at GitHub. You are not signed in. Try again.',
    github: 'GitHub did not complete the sign-in. Try again.',
    bad_code: 'That GitHub sign-in was already used or has expired. Try again.',
    access_required: 'This GitHub account cannot open this team yet. Ask the team to add you on GitHub.',
    no_repo_access: 'This GitHub account cannot open this team yet. Ask the team to add you to its projects on GitHub.',
    not_allowed: 'This GitHub account cannot open this team yet. Ask the team to add you on GitHub.',
    failed: 'The sign-in did not complete. Try again.',
  },
  signedInAs: 'Signed in as',
  signOut: 'Sign out',
  // Signing out waits for the browser to be signed out; when it cannot, it says why and stays.
  signOutErrors: {
    offline: 'Could not sign out. You look to be offline. Try again when you are back.',
    timeout: 'Signing out is taking too long. Check your connection and try again.',
    failed: 'Could not sign out. Try again.',
  },
  // Learned while the app is open: the sign-in ended. What was written stays on screen.
  expired: 'You were signed out. What you wrote is still here.',
  signInAgain: 'Sign in again',
};

// The board.  Sentences a person reads; functions where a name goes in.
const CHAT = {
  channels: 'Channels',
  newChannel: 'New channel',
  // the empty board's two actions (a button is a verb)
  createChannel: 'Create a channel',
  addShort: 'New',
  messageAgent: 'Message your agent',
  backHome: 'Back to Home',
  newChannelBody: 'A place for one subject. Everyone on your team can read and write in it.',
  channelName: 'Name',
  channelNameHint: 'Lowercase letters, numbers, - and _. For example: website or website/design.',
  noChannels: 'No channel yet. Start one with +.',
  // boards: one from the start; more only when someone makes them. The name at
  // the top of Home is a menu of them.
  boards: 'Spaces',
  boardMenuNote: 'A space is a separate set of channels.',
  newBoard: 'New space',
  newBoardBody: 'A separate set of channels. Everyone can read and write in the space, and you manage it.',
  boardName: 'Name',
  boardNameHint: 'Lowercase letters, numbers and dashes.',
  willBeNamed: (name: string) => `The name will be ${name}.`,
  switchBoard: 'Switch space',
  noBoardTitle: 'No space yet',
  noBoardBody: 'A space holds your team’s channels. Make the first one.',
  noSuchBoard: (name: string) => `We can’t find a space named ${name}`,
  noSuchBoardOwn: 'This is your team’s first space. Make it to start.',
  createThisBoard: 'Make this space',
  create: 'Create',
  settings: 'Settings',
  noAgents: 'Your agent is offline. It answers when its computer is back on.',
  // the only sentence that says where an agent lives (copy.test.ts allows "pod" here)
  startPod: 'How to set up your cloud computer',
  emptyTitle: 'Nothing here yet',
  emptyBody: 'Create a channel for your team.',
  // the one sentence that says what an agent is
  emptyBodyAgent: 'Create a channel for your team. Your agent is an AI assistant that works on your code and asks you before it acts.',
  noPage: 'We can’t find that page',
  noPageBody: 'The address may be old, or have a mistake in it. Go back to Home.',
  notHere: 'Not here',
  couldNotLoad: 'Could not load this',
  opening: 'Opening',
  emptyChannel: (title: string) => `This is the start of ${title}.`,
  emptyHint: 'Write a message to start. Type @ and an agent’s name to ask it for something.',
  agentChannelStart: (name: string, owner: string) => `What ${owner} asks ${name}. It answers only ${owner}: open a conversation to ask your own agent about it.`,
  composer: (title: string) => `Write in ${title}`,
  writeTo: (who: string) => `Write to ${who}`,
  askMine: 'Ask my agent',
  draftReply: 'Draft reply',
  drafting: (name: string) => `${name} is writing your reply…`,
  draftedBy: (name: string) => `Drafted by ${name}`,
  draftAsks: (name: string) => `${name} wants your OK first`,
  draftNone: (name: string) => `No reply came. See what ${name} wrote`,
  draftUnsent: 'That did not go through.',
  draftUse: 'Use the draft',
  draftRead: 'Read the draft',
  draftGoing: 'Writing…',
  toReply: 'Back to my reply',
  undo: 'Undo',
  replyPlaceholder: 'Reply',
  send: 'Send',
  react: 'React',
  reply: 'Reply in thread',
  edit: 'Edit',
  delete: 'Delete',
  editHint: 'Enter saves · Esc cancels',
  // Editing in place: the box stays open, with your text, when a save fails.
  saving: 'Saving…',
  editFailed: 'That edit did not save. Your text is still here. Try again.',
  // Deleting asks once, and shows it is working.
  deleteTitle: 'Delete this message?',
  deleteBody: 'The message is removed for everyone. This cannot be undone.',
  deleting: 'Deleting…',
  edited: '(edited)',
  deleted: 'This message was deleted.',
  notSent: 'Not sent:',
  sendUnknown: 'We could not tell if this was sent. Try again: it will not post twice.',
  retry: 'Try again',
  discard: 'Discard',
  loadEarlier: 'Load earlier threads',
  loadEarlierReplies: 'Load earlier replies',
  jumpLatest: 'Jump to latest',
  close: 'Close',
  back: 'Back',
  person: 'person',
  thinking: 'Working…',
  agentOffline: (id: string) => `${id} is offline. The answer starts when it is back.`,
  notWorking: (name: string) => `${name} is not working on anything here.`,
  runState: { running: 'Working', stopping: 'Stopping', stale: 'Not responding', done: 'Done', truncated: 'Done, cut short', failed: "Couldn't finish", canceled: 'Stopped', interrupted: 'Interrupted' },
  runStale: (name: string) => `${name} is no longer responding. This answer may not finish.`,
  runCut: 'Part of this answer did not load.',
  loadRest: 'Load the rest',
  stop: 'Stop',
  stopping: 'Stopping…',
  asks: 'Wants your OK',
  asked: 'Asked',
  askSent: 'Answer sent',
  // What became of a question (the agent marks it once it has the answer).
  askAnswer: { allow: 'Allowed', allow_session: 'Allowed until it finishes', deny: 'Denied', cancel: 'Called off', expired: 'Closed without an answer' },
  allow: 'Allow',
  allowSession: 'Allow until it finishes',
  deny: 'Deny',
  waitingFor: (owner: string) => `Waiting for ${owner} to answer.`,
  inCopy: 'In a new copy of the code',
  signInHead: 'Sign-in needed',
  signInHeadFor: (agent: string) => `Sign-in needed: ${agent}`,
  signInState: { sent: 'Signing in…', done: 'Signed in', failed: 'Sign-in failed', cancel: 'Not signed in', expired: 'Sign-in expired' },
  signInWaiting: (owner: string) => `Waiting for ${owner} to sign their agent in.`,
  signInOpen: 'Open the sign-in page',
  signInHow: 'Approve on the page, then paste the code it shows you here. The code goes to your agent and is not kept.',
  signInPaste: 'Paste the code the sign-in page shows you',
  signInSubmit: 'Sign in',
  signInLater: 'Not now',
  signInNeeded: 'Not signed in',
  signInHint: 'Send a message to sign in.',
  worked: (time: string) => `Worked ${time}`,
  noSteps: 'No steps, only an answer.',
  homeList: 'What you asked for, and what needs you',
  agentStatus: { active: 'Online', working: 'Working', offline: 'Offline' },
  save: 'Save',
  offline: 'Reconnecting. New messages appear when you are back online.',
  noAccessTitle: 'You cannot open this space',
  sideLost: 'Updates from your agents stopped. Reload the page to get them back.',
  reload: 'Reload',
  // the inbox, search, the pod screen
  searchPlaceholder: 'Search',
  searchTitle: 'Search',
  searchNone: (q: string) => `No message has "${q}". Try another word.`,
  searchHint: 'Finds words in messages, in every channel.',
  inboxKinds: { ask: 'Wants your OK', login: 'Needs signing in', review: 'Needs your review', mention: 'Mentioned you', failed: "Couldn't finish" },
  inboxReadAll: 'Mark mentions read',
  attach: 'Attach files',
  voiceNote: 'Voice note',
  voiceRecord: 'Record a voice note',
  voiceDone: 'Done: add the voice note',
  voiceCancel: 'Discard the recording',
  voiceListening: 'Listening…',
  dictate: 'Dictate',
  dictateStop: 'Stop dictating',
  micRefused: () => 'The microphone is not available. Allow it for this site and try again.',
  voiceLost: 'The recording stopped because the microphone went away.',
  voiceSaveFailed: 'The voice note could not be saved. Record it again.',
  fileRemove: 'Remove',
  // A file that did not upload stays, says so, and stops the message going without it.
  fileFailed: 'Did not upload',
  fileRetry: 'Try again',
  filesBlocked: 'A file did not upload. Try it again or remove it to send.',
  filesTooMany: (n: number) => `A message carries at most ${n} files.`,
  // The phone's composer: one + button, and what it adds.
  addToMessage: 'Add to message',
  photoOrFile: 'Photo or file',
  runWorkflow: 'Start an automation',
  cancel: 'Cancel',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Could not copy',
  copyText: 'Copy text',
  // A tap that did not take (react, delete, stop, allow…): said once, in a toast.
  actionFailed: (why: string) => `That did not work. ${why}`,
  askAbout: 'Ask about this',
  download: 'Download',
  activityEmpty: 'Nothing has happened yet.',
  activityMore: 'Older',
  loading: 'Loading…',
  outOfDate: 'This may be out of date.',
  // runs
  tryAgain: 'Try again',
  editResend: 'Edit and resend',
  you: 'You',
  // slash commands, in my agent's own channel
  slash: {
    new: 'Start this thread over, fresh',
    stop: 'Stop what the agent is doing here',
    status: 'Where your agents stand',
    select: 'Choose which project your preview address shows',
    help: 'What these commands do',
  },
  suggestions: 'Things to ask',
  suggestionGone: 'That automation could not be found. Add it in You, under Connectors.',
};

// A service that has given the team no access (gateway: `access`, `access_required`).
// The service's display name is the data's own (gateway's `service`); the sentence
// is the same for every service, and plain when no name came with it. Where to
// ask is the service's own host (gateway's `host`, from the data); without one
// the sentence sends the person to whoever runs the team.
const ACCESS = (service: string, host: string | null | undefined) => `Your team does not have ${service} access yet. ${host ? `Request it from ${host}.` : 'Ask whoever runs your team.'}`;
const ACCESS_GENERIC = 'Your team does not have access to this service yet. Request it from the service.';

// You -> Connectors. The tools server beside the gateway is not named to anybody: its connectors are simply the
// team's (CONNECTORS below). Any other outside service has a card of its own in the same section: it may be connected for
// two things, each its own approval there, your agents using it and using its automations here (gateway's /connect
// rows, grouped by `service`). Its display name is the data's own; no name of one is written here.
const CONNECT = {
  title: 'Connectors',
  // a card whose only name is the id somebody gave it in a file: never the id
  unnamed: 'Your account',
  notConnected: 'Not connected',
  connected: 'Connected',
  connectedAs: (who: string) => `Connected as ${who}`,
  since: (when: string) => `since ${when}`,
  // what connecting allows, in two plain lines
  allow: { agents: 'Your agents can use it', app: 'You can use its automations here' },
  // what a half-finished connection still lacks (said when the first approval was given and the second not)
  lacks: { agents: 'your agents using it', app: 'using its automations here' },
  half: 'Half connected',
  partial: (what: string) => `Still to allow: ${what}.`,
  // What the connection covers at the service: chosen there, named here by the service's own labels.
  covers: (labels: readonly string[]) => `Covers: ${labels.join(', ')}`,
  noCovers: 'Nothing chosen yet',
  manage: 'Manage',
  manageCovers: 'Choose what it covers',
  connect: 'Connect',
  opening: 'Opening…',
  finish: 'Finish connecting',
  readFailed: 'Could not check this connection.',
  checkAgain: 'Check again',
  disconnect: 'Disconnect',
  disconnecting: 'Disconnecting…',
  confirmTitle: (service: string, purpose: Purpose) => `Disconnect ${service} for ${purpose === 'app' ? 'this app' : 'your agents'}?`,
  confirmBody: {
    agents: 'Your agents stop using it with your account. You can connect again any time.',
    app: 'You can no longer start its automations here. Nothing is deleted, and you can connect again any time.',
  },
  cancel: 'Cancel',
  // The one line on your agent's page while the agents' half is not connected: the card is in You.
  agentsNeed: (service: string | null | undefined) => `Your agents cannot use ${service || 'it'} yet. Allow it in You, under Connectors.`,
  openSettings: 'Open Connectors',
  // A connection (or a disconnection) reaches your agents by itself, in a few seconds.
  applyHint: 'Done. Your agents can use it in a few seconds.',
  // One only this app uses (no agents' approval on it): ready at once.
  appConnected: 'Connected. Its automations are here now.',
  disconnected: (service: string, purpose: Purpose) => `${service} is disconnected for ${purpose === 'app' ? 'this app' : 'your agents'}.`,
  failed: 'The connection did not change. Try again.',
  // Why the consent page came back without a connection: the reason code
  // (`?connect_error=`), worded here. Never the service's own message.
  errors: {
    state: 'That connection did not start here, or took too long. Try again.',
    denied: 'You said no at the service. Nothing was connected. Press Connect to try again.',
    bad_code: 'That took too long, so nothing was connected. Press Connect to try again.',
    token: 'The service did not complete the connection. Try again.',
    mint: 'You said yes, but the connection did not finish. Press Connect to try again.',
    // The service says this team has no access to it yet: not a fault, and trying again changes nothing.
    access: ACCESS_GENERIC,
    discovery: 'The service could not be reached to sign in. Try again later.',
    unsupported: 'This service does not let people sign in from here. Choose another connector.',
    unknown_server: 'That connector is no longer here. Open You to see the ones your team has.',
    not_configured: 'Connectors are not set up yet. Ask whoever set HQ up for your team.',
    failed: 'The connection did not complete. Try again.',
    client_needed: 'This service has to be set up once for your team first. Ask whoever looks after your team’s connectors.',
    sign_in_over: 'That sign-in is over. Start again.',
  },
  // The service's own display name and host, when they came with the refusal.
  accessRefused: ACCESS,
  errorOther: 'The connection did not complete. Try again.',
  // Under Manage, what each connection is for.
  note: {
    agents: 'Your agents use it from your cloud computer, and it never holds your key.',
    app: 'This app uses it for you, for its automations. Your cloud computer never gets it.',
  },
};

// The connectors of the team: the list in Settings, and connecting one (src/connectors.ts, src/connecting.ts name the
// states these are the words of).
const CONNECTORS = {
  // what most teams start with: Connect adds it to the team and goes on to its account
  starters: ['GitHub', 'Google', 'Slack'],
  loading: 'Getting your connectors…',
  unread: 'We can’t show your connectors right now. Your agents are not affected.',
  none: 'No connectors yet.',
  // a line of the list
  connect: 'Connect',
  connectApp: (app: string) => `Connect ${app}`,
  connectedAs: (who: string) => `Connected as ${who}`,
  connected: 'Connected',
  ready: 'Ready. It needs no account.',
  waits: 'Set up for your team. Connect your account to use it.',
  details: (app: string) => `Open ${app}`,
  // who sets one up for the team
  ask: (login: string) => `Ask @${login}`,
  asked: (login: string) => `You asked @${login}. They see it on their Home.`,
  askMessage: (login: string, app: string) => `@${login} please connect ${app} for the team. It is in You, under Connectors.`,
  managers: (logins: readonly string[]) => `${logins.map((l) => `@${l}`).join(', ')} can set up connectors for the team.`,
  noManager: 'Nobody can set up connectors yet. Ask whoever set up HQ to choose a manager.',
  chooseManager: 'How to choose a manager',
  noManagerThere: 'Only an owner or admin of this service can set up connectors for the team.',
  // the catalog
  add: 'See all connectors',
  addTitle: 'All connectors',
  addBody: 'Choose one, then sign in to it.',
  search: 'Find a connector',
  noMatch: 'No connector has that name. Try another word.',
  way: { token: 'Asks for a key', none: 'No account needed' },
  byAddress: 'Not listed? Add it by its address',
  byAddressBody: 'Many services give agents an address of their own. Each person then signs in with their own account.',
  serverName: 'Name',
  serverUrl: 'Address',
  addServer: 'Add it',
  adding: 'Adding…',
  // behind the list
  activity: 'What was used',
  groups: 'Groups',
  // connecting one, step by step
  opening: 'One moment…',
  notNow: 'Not now',
  tryAgain: 'Try again',
  setupBody: (app: string) => `Set up ${app} for your team. You do this once.`,
  setupApart: 'This is separate from signing in to HQ, so you can change it later without locking anyone out.',
  setupThere: (app: string) => `${app} asks you three things in a row: to create it, to pick projects, and to sign in. Then you come back here.`,
  setupUnfinished: (app: string) => `${app} is not set up yet. Press Continue to go on.`,
  goOn: 'Continue',
  owner: 'Which GitHub account owns your team’s code?',
  ownerMe: 'My own account',
  projectsBody: (app: string) => `${app} is set up. Now choose the projects your agents may work on.`,
  projectsPick: 'When it asks for projects, press “Only select repositories” and pick them.',
  projectsNamed: (names: readonly string[]) => `Your team works on ${names.join(', ')}.`,
  projectsUnfinished: 'No projects were chosen yet.',
  projectsRequested: 'An owner of the GitHub account has to say yes first, and has been asked. Come back here after that.',
  projects: 'Choose projects',
  projectsDone: 'I already chose them',
  signInBody: (app: string) => `Connect your own ${app} account.`,
  sharedNote: 'Everyone here will use this account.',
  startsNote: 'Once you sign in, HQ does this by itself with that account. You can turn it off any time.',
  ownNote: 'Only you and your agents will use this account.',
  cancelled: (app: string) => `You cancelled at ${app}. Nothing was connected.`,
  unfinished: (app: string) => `You did not finish at ${app}. Nothing was connected.`,
  failed: (app: string) => `${app} did not finish the sign-in. Nothing was connected. Try again.`,
  done: (app: string, who: string) => (who ? `${app} is connected as ${who}.` : `${app} is connected.`),
  doneAgents: 'Your agents can use it now.',
  doneNotYet: 'You chose which connectors your agents may use, and this one is not among them.',
  letThem: 'Let my agents use it',
  tryIt: 'Ask my agent to try it',
  tryItMessage: (app: string) => `${app} is connected now. Please try it and tell me what you can do with it.`,
  toList: 'Back to Connectors',
  toChat: 'Back to the conversation',
  goOnHere: 'Go on with your agent',
  needs: (agent: string, app: string) => `${agent} needs ${app}.`,
  tellGoOn: (agent: string) => `Tell ${agent} to go on`,
  goWithoutMessage: (app: string) => `I am not connecting ${app} now. Please go on without it.`,
  goOnMessage: (app: string) => `${app} is connected. Please go on.`,
  expired: 'This took too long, so it was stopped. Nothing was connected.',
  waiting: 'Finish in the page that opens, then come back here.',
  openPage: (app: string) => `Sign in to ${app}`,
  notSetUpYet: 'Not set up for your team yet.',
  notSetUp: (app: string) => `${app} is not set up for your team yet.`,
  accountTitle: 'Connect an account',
  saving: 'Saving…',
  returning: 'Finishing the sign-in…',
  // the ways to connect an account
  ways: 'How to connect',
  typeInstead: 'I have an access key',
  signInInstead: 'Sign in instead',
  needed: (field: string) => `${field} is needed.`,
  badNumber: (field: string) => `${field} is a number.`,
  choose: 'Choose one',
  // the team's own app at a service, where its manager makes it with less than one tap
  haveOne: 'I already have one',
  goBack: 'Go back',
  openMake: (app: string) => `Open ${app}`,
  fileBody: (app: string) => `Make a web app at ${app} with the address below, download the file it offers at the end, and choose it here.`,
  chooseFile: 'Choose the file',
  fileNotWeb: 'That file is for a desktop app. Make one of the kind “Web application”.',
  fileOther: 'That is not the file with the client ID. It is the one offered when the app was made.',
  fileNoAddress: 'The app does not have the address yet. Add the address to the app, download the file again, and choose it.',
  formBody: (app: string) => `${app} opens with the form filled in. Make the app, then copy its client ID and secret from its page to here.`,
  handBody: (app: string) => `${app} needs an app of your team’s for signing in. Make one with the address below, then enter what it gives you.`,
  redirect: 'Address to give it',
  copy: 'Copy',
  copied: 'Copied',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  saveSetup: 'Save and go on',
  changeSetup: 'Change how it is set up',
  // the page of one
  account: 'Account',
  signInAgain: 'Sign in again',
  signInAgainBody: 'Sign in again if it stopped working, or to use another account.',
  disconnect: 'Disconnect',
  disconnectOwn: (app: string) => `Disconnect ${app}? Your agents stop using your account. The team’s setup stays.`,
  disconnectShared: (app: string) => `Disconnect ${app}? Everyone here stops using this account. The team’s setup stays.`,
  remove: (app: string) => `Remove ${app}`,
  removeBody: (app: string) => `${app} is removed for everyone here, with the accounts it uses. You can add it again.`,
};

// What to ask with a connector, in an empty conversation once it is connected (src/connectors.ts `suggestionsOf`), by its name.
const IDEAS: Readonly<Record<string, Ideas>> = {
  github: { ask: ['Show me what is waiting for my review.', 'Which of my issues should I start with?'], add: { entry: 'Release checks', says: 'Make a task when a release is worth taking.' } },
  google: { ask: ['What is on my calendar tomorrow?', 'Find the document I worked on last week.'] },
  slack: { ask: ['Tell me what I missed in Slack today.', 'Find what we decided last week, and who has something to do.'] },
};

// One connector, on pages of its own behind its line in Settings.
const MANAGE = {
  // who may use it
  who: 'Who can use it',
  audience: { everyone: 'Everyone', groups: 'Groups', creator: 'Private' },
  audienceNote: { everyone: 'Everyone on the team can use it.', groups: 'Only the people of the groups you choose can use it.', creator: 'Only the person who added it can use it.' },
  save: 'Save',
  saving: 'Saving…',
  noGroups: 'There is no group yet.',
  makeGroup: 'Make a group',
  pickGroup: 'Choose at least one group.',
  nothing: 'This connector does nothing by itself. Your agents use it when you ask them to.',
  // what it does at a set time
  schedules: 'On a schedule',
  mine: 'Yours alone',
  shared: 'For everyone',
  ask: 'Ask me before it changes anything',
  next: (when: string) => `Next run ${when}`,
  last: (how: string, when: string) => `${how} ${when}`,
  went: { succeeded: 'Went well', failed: 'Failed', cancelled: 'Stopped' } as Readonly<Record<string, string>>,
  ended: 'Ended',
  running: 'Running now',
  runNow: 'Run it now',
  waiting: 'Asking you something',
  answer: 'Answer',
  needsAccount: 'Connect your account first.',
  // what a service tells it
  webhooks: 'When something happens at a service',
  webhookOn: 'Listening',
  webhookSoon: 'Being set up',
  webhookFailed: 'Not working',
  webhookOff: 'Off',
  webhookOver: 'Turned off. It is still to be removed at the service.',
  webhookFinish: 'Finish setting it up',
  webhookChange: 'Change',
  webhookSet: 'Turn on',
  webhookRetry: 'Try again',
  webhookStop: 'Turn off',
  webhookStopBody: 'This connector no longer hears about this.',
  webhookRemove: 'Remove the address',
  webhookRemoveBody: 'This connector no longer listens. At the service, remove what has this address, then say so here.',
  webhookUnknown: 'This one can only be set by one of your agents.',
  webhookTitle: 'Set up at the service',
  webhookRemoveTitle: 'Remove at the service',
  webhookAddress: 'Address',
  webhookSecret: 'Secret',
  webhookSecretAsk: 'The secret the service gave you',
  webhookDone: 'I added it',
  webhookRemoved: 'I removed it',
  webhookSaid: 'That is all. It is told when something happens.',
  webhookGone: 'That is all. It is gone.',
  webhookBack: 'Done',
  // its code
  code: 'Code',
  codeOpen: 'See the code',
  file: 'File',
  notText: 'This file is not text.',
  readOnly: 'Only a manager, or who added this connector, can change it.',
  saveCode: 'Save and use it',
  savedLive: 'Saved, and in use now.',
  savedNot: 'Saved, but it does not work yet, so the version before is still in use:',
  versions: 'Versions',
  inUse: 'In use',
  useThis: 'Use this one',
  leave: 'What you wrote is not saved.',
  // what was done
  activity: 'Activity',
  noActivity: 'Nothing was used in the last 30 days.',
  every: 'Everything',
  failed: 'Failed',
  denied: 'Not allowed',
  older: 'Show older',
  status: { succeeded: 'Done', failed: 'Failed', denied: 'Not allowed', expired: 'Not answered', 'awaiting-approval': 'Waits for a yes' } as Readonly<Record<string, string>>,
  // groups
  groups: 'Groups',
  groupsBody: 'People who may use the same connectors. Choose a group on the page of a connector.',
  newGroup: 'New group',
  editGroup: 'Change',
  groupName: 'Name',
  people: 'People',
  peopleIn: (n: number) => (n === 1 ? '1 person' : `${n} people`),
  removeGroup: 'Remove',
  removeGroupBody: (name: string) => `The people of ${name} lose the connectors it was chosen for.`,
  // what the person's agents may use
  agents: 'Your agents may use',
  agentsMay: { all: 'All', some: 'Some', none: 'None' },
  agentsNow: { all: 'All connectors', none: 'No connectors' },
  agentsCount: (n: number, of: number) => `${n} of ${of} connectors`,
  agentsBody: {
    all: 'Connectors added later are included.',
    some: 'Choose which ones. Connectors added later are not included.',
    none: 'Your agents can use no connector. Your accounts stay connected, so you can change this any time.',
  },
  agentsNotReady: 'Connect your account to it first',
  agentsPick: 'Choose at least one connector, or choose None.',
  agentsChange: 'Change',
  agentsUnread: 'We can’t show what your agents may use right now.',
  others: 'Also signed in as you',
  endOther: 'Sign out',
  endOtherBody: (name: string) => `${name} can no longer use your connectors.`,
};

// What an agent asks before it goes on, on its own page.
const APPROVE = {
  title: 'Your agent is asking',
  allow: (app: string) => (app ? `Let your agent use ${app}?` : 'Let your agent do this?'),
  answer: (app: string) => (app ? `Your agent needs an answer for ${app}` : 'Your agent needs an answer'),
  action: 'Action',
  input: 'With this',
  terms: 'What you agree to',
  remember: 'Ask me again?',
  once: 'Yes, every time',
  scopes: { session: 'Not while this agent is running', always: 'Never for this action' } as Readonly<Record<string, string>>,
  yes: 'Allow',
  no: "Don't allow",
  send: 'Send',
  skip: "Don't answer",
  sending: 'Sending…',
  allowed: 'Allowed. Your agent carries on.',
  sent: 'Sent. Your agent carries on.',
  refused: 'Not allowed. Your agent is told.',
  answered: 'This was answered already.',
  over: 'This request is over. Your agent can ask again.',
};

// Automations: the runs at every connected integration.
const RUNS = {
  title: 'Automations',
  none: 'No automations yet',
  notConnected: (service: string | null) => (service ? `Connect ${service} to see its automations.` : 'Connect one of your connectors to see your automations.'),
  connect: 'Open Connectors',
  status: { queued: 'Waiting to start', running: 'Running', waiting: 'Waiting', paused: 'Paused', complete: 'Done', errored: 'Failed', terminated: 'Stopped' },
  stop: 'Stop',
  stopping: 'Stopping…',
  unread: (apps: readonly string[]) => `We can’t show the automations of ${apps.join(', ')} right now. Try again later.`,
};

// What my own agent does again and again (src/automation.ts), and the page of everything that starts by itself.
const AUTOMATION = {
  turnOn: 'Turn on',
  isOn: 'On',
  seeAll: 'See all automations',
  add: 'New automation',
  /** What the message box holds then: the person finishes the sentence. */
  draft: 'Every weekday at 9, ',
  none: 'Ask your agent for something at a time you choose, like “every weekday at 9, tell me what broke”.',
  now: 'Run now',
  last: 'Last answer',
  remove: 'Delete',
  removeBody: 'Your agent stops doing this. What it told you before stays.',
  stopped: 'This stopped by itself, because your message could not be sent. Turn it on to try again.',
  timers: 'From your connectors',
  byHand: 'Start when you want',
  start: 'Start',
};

// The board's "Run on <integration>" action: a person starts one of their
// workflows at an integration from a channel or a thread and the run is
// announced there (gateway's src/integrations.js).  Its display name is the
// connection's own `label` (what GET /connect lists); none is written here.
const RUN = {
  where: 'Where',
  action: 'Start an automation…',
  title: 'Automation',
  intro: 'The automation runs as you. A message with a link to follow it appears in this channel.',
  loading: 'Loading your automations…',
  none: 'No automations yet. Ask your agent to make one.',
  pick: 'Automation',
  noInput: 'There is nothing to fill in.',
  run: 'Start',
  running: 'Starting…',
  cancel: 'Cancel',
  retry: 'Try again',
  started: (name: string) => `Started ${name}`,
  startedNotPosted: (name: string) => `Started ${name}, but no message was posted. Find it in You, under Automations.`,
  required: (field: string) => `Fill in ${field}.`,
  badNumber: (field: string) => `${field} is a number. Use digits only.`,
  badJson: (field: string) => `${field} is not in a format we can read. Check it and try again.`,
  connectTitle: 'No connector is connected yet',
  connectBody: 'Automations use your connectors. Connect one in You, then come back.',
  connect: 'Open Connectors',
  reconnectTitle: 'Connect again',
  reconnectBody: 'Automations need your yes again. Open You, then Connectors.',
  errors: {
    not_connected: 'Connect your account first, in You, under Connectors.',
    scope_missing: 'Your account does not allow this yet. Connect again in You, under Connectors.',
    manager_only: 'Only a manager can change this. Open You, then Connectors, to see who that is.',
    access_required: ACCESS_GENERIC,
    upstream_refused: 'The automation did not start. Check what you filled in, then try again.',
    workflow_not_found: 'That automation was removed. Choose another one.',
    invalid_input: 'Something you filled in was not accepted. Check it, then try again.',
    upstream_conflict: 'Someone changed this while you were working. Look again, then try once more.',
    bad_upstream: 'The connector is having a problem. Try again in a few minutes.',
    rate_limited: 'That was a lot in a short time. Try again in a few minutes.',
    upstream_rate_limited: 'The connector is busy. Try again in a minute.',
    upstream_unreachable: 'We can’t reach the connector right now. Try again in a minute.',
    upstream_timeout: 'The connector took too long to answer. Try again.',
    upstream_unavailable: 'The connector is having a problem. Try again in a few minutes.',
    not_configured: 'Connectors are not set up yet. Ask whoever set HQ up for your team.',
    unknown_server: 'That connector is no longer here. Open You to see the ones your team has.',
    no_channel: 'That channel was removed. Choose another one.',
    not_allowed: 'You cannot write in that channel. Choose another one.',
    bad_channel: 'Automations cannot start from this channel. Choose another one.',
    board_unavailable: 'HQ can’t post the message right now. Try again in a minute.',
  },
  accessRefused: ACCESS,
  errorOther: 'The automation did not start. Try again.',
};

// What only a developer needs, one tap away under "Details" / "Dev URL and log"
// and nowhere else: the word lists of copy.test.ts do not apply to these strings
// (they name repositories, branches, addresses and logs, which is the point).
const DETAILS = {
  title: 'Preview and what it did',
  repos: 'Projects',
  // What a repository's status means (the raw word is the badge's tooltip).
  repoStatus: { synced: 'Up to date', ahead: 'Has unshared changes', behind: 'Out of date', diverged: 'Needs merging', 'off-branch': 'On another branch', error: "Can't be read", missing: 'Not set up', unknown: 'Unknown' },
  repoChanged: 'Changed',
  repoNoAgent: 'No agent is working on this project',
  repoRemove: 'Remove from this list',
  repoRemoveBody: (name: string) => `${name} leaves this list for everyone. Its code and its history stay as they are.`,
  log: 'What your agent did',
  logEmpty: 'Nothing yet.',
  logOwner: 'Only you see what your agents did.',
  devUrl: 'Preview',
  devUrlHint: 'Choose which project your preview shows.',
  switchWaiting: 'Waiting for your agent to switch.',
  switchNoChange: 'No change yet. Your agent may be busy or offline. Cancel to take the request back.',
  switching: (host: string | null | undefined, name: string) => `Switching ${host} to ${name}: your agent answers in its own channel.`,
};

// What a person is told when something fails: what happened and what to do, in
// words, never a code, never a status, never the server's own text (that goes
// to the console). `src/errors.ts` picks one: the code if it is one of `byCode`
// (or of RUN.errors / CONNECT.errors), else the status, else `generic`.
const ERRORS = {
  generic: 'That did not go through. Try again in a moment.',
  offline: "We can’t reach HQ. Check your connection and try again.",
  signedOut: 'You were signed out. Sign in again to carry on.',
  noAccess: "You don’t have access to that. Ask a teammate who does.",
  notFound: "We can’t find that. It may have been removed. Go back and look again.",
  changed: 'Someone changed this while you were working. Look again, then try once more.',
  tooBig: 'That file is too big. Send a smaller one, or a link to it.',
  tooMany: 'That is too many tries in a row. Wait a moment and try again.',
  rejected: "Something in what you wrote was not accepted. Check it, then try again.",
  down: 'Something went wrong on our side. Try again in a moment.',
  claimLost: 'This task is no longer yours. Open it to see who has it.',
  taken: 'Someone else took that task first. Choose another one.',
  notYourTask: 'You can’t say no to this task. Ask whoever turned on the release checks.',
  haveIt: 'Your team has this one already. Open You, then Connectors.',
  finished: 'That task is already finished. There is nothing left to do.',
  lockout: 'That would lock you out of the channel. Keep yourself among its people.',
  needsToken: 'That address takes only a key, and has no sign-in. Ask one of your agents to make a connector for it.',
  unusableServer: 'No sign-in answered at that address. Check the address, then try again.',
  badName: 'Use only letters, numbers, spaces, - and _.',
  tooManyApps: 'This channel has no room for another one. Remove one first.',
  // by the code the answer carries (what gateway and the boards say)
  byCode: {
    unauthorized: 'signedOut',
    person_only: 'noAccess',
    forbidden: 'noAccess',
    not_allowed: 'noAccess',
    access_required: 'noAccess',
    no_repo_access: 'noAccess',
    not_found: 'notFound',
    message_not_found: 'notFound',
    channel_not_found: 'notFound',
    board_not_found: 'notFound',
    conflict: 'changed',
    version_conflict: 'changed',
    too_large: 'tooBig',
    payload_too_large: 'tooBig',
    rate_limited: 'tooMany',
    invalid_cursor: 'rejected',
    invalid_input: 'rejected',
    unreachable: 'offline',
    offline: 'offline',
    claim_lost: 'claimLost',
    task_claimed: 'taken',
    task_finished: 'finished',
    grant_lockout: 'lockout',
    bad_name: 'badName',
    needs_token: 'needsToken',
    unusable_server: 'unusableServer',
    changed_meanwhile: 'changed',
    too_many: 'tooManyApps',
    already_on: 'haveIt',
    task_not_owned: 'notYourTask',
  },
};

// Tasks: a board's threads that have a state, taken and finished by people and agents.
const TASKS = {
  title: 'Tasks',
  showDone: 'Show what is done',
  state: { waiting: 'Waiting', ready: 'Not started', claimed: 'Being done', blocked: 'Stuck', completed: 'Done', failed: 'Could not do it', canceled: 'Canceled' },
  take: 'Take it',
  finish: 'Finish',
  giveBack: 'Give back',
  askAgent: 'Give to my agent',
  askMessage: (agent: string) => `@${agent} please do this task, and finish it when it is done. If something stops you, tell me what.`,
  askRelease: (agent: string) => `@${agent} please look at this release. If it is worth taking, make the upgrade and finish this task. If not, tell me why.`,
  notNow: 'Not now',
  yoursFor: (left: string) => `Yours for ${left} more`,
  takenBy: (name: string) => `Being done by ${name}`,
  lost: 'You took this in another browser. It frees itself when the time is up.',
  waitsFor: (n: number) => `Waits for ${n} other ${n === 1 ? 'task' : 'tasks'}`,
  newTask: 'New task',
  newTaskBody: 'Say what needs doing. It starts as a message in the channel you pick.',
  channelLabel: 'Channel',
  textLabel: 'What needs doing',
  textPlaceholder: 'Write the release notes',
  add: 'Add task',
  finishTitle: 'Finish this task',
  finishBody: 'Say how it went. A short note helps whoever reads it later.',
  noteLabel: 'Note',
  done: 'Mark done',
  couldNot: 'I could not do it',
  reasonLabel: 'What stopped you',
  reasonNeeded: 'Say what stopped you.',
  result: (text: string) => `Result: ${text}`,
  reason: (text: string) => `Reason: ${text}`,
};

// A channel's access: who can read it. A channel is open to the whole board until it is made private.
const SHARING = {
  button: 'Channel settings',
  access: 'Who can read it',
  open: 'Open. Everyone on your team can read it.',
  private: 'Private. Only the people below can read it.',
  inherited: (parent: string) => `The people who can read it are set in #${parent}. Change them in that channel.`,
  people: 'People',
  you: 'you',
  makePrivate: 'Make private',
  makePrivateBody: 'Only you, and the people you add, will be able to read it.',
  makeOpen: 'Open to everyone',
  makeOpenBody: 'Everyone on your team will be able to read it again.',
  confirm: 'Yes, do it',
  loginLabel: 'Their GitHub name',
  loginPlaceholder: 'octocat',
  add: 'Add',
  remove: 'Remove',
  notYours: 'Only people who manage this channel can change who reads it.',
  noList: 'You can change who reads it. The list of readers is shown only to those who manage the whole space.',
  agentChannel: 'This is an agent channel. Its owner decides who reads it.',
};

// Incoming apps: an app posts into one channel through a secret address (the board's own channel of the team).
const INCOMING = {
  title: 'Programs that post here',
  body: 'A program can post in this channel through a secret address. Make one address for each program.',
  none: 'No program posts here yet.',
  teamOnly: 'Programs post only in your team’s first space. Open that space to add one.',
  nameLabel: 'Name of the program',
  namePlaceholder: 'Build bot',
  nameHint: 'Letters, numbers, spaces, - and _.',
  add: 'Add a program',
  addressTitle: 'Copy this address now',
  addressBody: 'The address is shown once. Anyone who has it can post in this channel, so keep it to yourself.',
  copy: 'Copy address',
  copied: 'Copied',
  done: 'I have copied it',
  remove: 'Remove',
  removeSure: 'Tap again to remove',
  lastUsed: (when: string) => `Last used ${when}`,
  neverUsed: 'Not used yet',
};

// Team: the other people, the channels and the tasks (src/app/Team.tsx), and one person's page.
const TEAM = {
  people: 'People',
  online: (agent: string) => `${agent} is online`,
  offline: (agent: string) => `${agent} is offline`,
  seen: (agent: string, when: string) => `${agent} was here ${when}`,
  agent: 'Agent',
  agents: 'Agents',
  history: 'What happened',
  folderOpen: (folder: string, n: number) => `${folder} · ${n} ${n === 1 ? 'file' : 'files'}`,
};

// You (src/app/You.tsx).
const YOURS = {
  agent: 'Your agent',
  agents: 'Your agents',
  spaceName: 'Space',
};

// Reviews: a change an agent or a teammate asks the team to read, comment on and decide on.
const REVIEWS = {
  title: 'Review',
  state: { open: 'Open', changes_requested: 'Changes asked', approved: 'Approved', closed: 'Closed' },
  decide: { approved: 'Approve', changes_requested: 'Request changes', closed: 'Close review', open: 'Reopen' },
  decided: { approved: 'Approved.', changes_requested: 'Changes requested.', closed: 'Closed.', open: 'Open again.' },
  revision: (n: number) => `Version ${n}`,
  revisionPick: 'Version',
  openComments: (n: number) => `${n} open ${n === 1 ? 'comment' : 'comments'}`,
  agent: 'agent',
  person: 'person',
  linked: 'Open the linked change',
  files: 'Files',
  showFiles: 'Show files',
  hideFiles: 'Hide files',
  viewed: 'Viewed',
  viewedCount: (n: number, total: number) => `${n} of ${total} viewed`,
  layout: 'Layout',
  unified: 'One column',
  split: 'Two columns',
  find: 'Find in the changes',
  findCount: (i: number, n: number) => (n ? `${i} of ${n}` : 'Not found'),
  findNext: 'Next',
  findPrev: 'Previous',
  withheld: 'Hidden, because it looks like a password or key',
  noLines: 'No lines to show',
  commentOn: (line: number) => `Comment on line ${line}`,
  commentPlaceholder: 'Say what should change',
  saveDraft: 'Save draft',
  draft: 'Draft',
  removeDraft: 'Remove',
  drafts: (n: number) => `${n} ${n === 1 ? 'draft' : 'drafts'} not sent yet`,
  how: 'Tap a line number to comment.',
  finish: 'Finish review',
  finishBody: 'Your comments, your decision and what the agent is sent go together.',
  finishFailed: (why: string) => `That did not finish. What was already sent is kept. ${why}`,
  finished: 'Review sent.',
  commentOnly: 'Comment only',
  toAgent: 'Send comments to the agent',
  toAgentBody: 'They go as one message, and the agent can start on them.',
  sayWhat: 'To request changes, first tap a line number and say what should change.',
  resolve: 'Resolve',
  reopen: 'Open again',
  resolved: 'Resolved',
  sent: 'Sent to the agent',
  elsewhere: 'Comments on other versions',
  onRevision: (n: number) => `version ${n}`,
  peopleOnly: 'Only a person can decide on a review or comment on it.',
  missing: 'There is no such review',
  missingBody: 'The review may have been removed, or it belongs to another team.',
};

// Home's one list (src/chat/Home.tsx), and a conversation (src/chat/Channel.tsx).
const HOME = {
  needs: 'Needs you',
  working: 'Working',
  done: 'Done',
  more: 'Show more',
  asked: 'Sent',
  ask: (agent: string) => `Ask ${agent}`,
  what: 'Describe what you want',
  askNew: 'Ask for something new',
  pick: 'Which agent to ask',
  copy: 'Which copy of the code to work on',
  copies: { main: 'Main copy', own: (agent: string) => `${agent}’s copy`, new: 'New copy' },
  start: 'What should I work on?',
  review: (by: string | null) => (by ? `${by} asks for a review` : 'Ready to review'),
  mentioned: (by: string) => `${by} mentioned you`,
  changes: 'Changes',
  preview: 'Preview',
  seeAll: 'Open review',
  askChanges: 'Ask for changes',
  runAsks: (app: string) => (app ? `${app} · needs your OK` : 'Needs your OK'),
  runOpen: 'Answer',
  notAsked: 'Your message did not go. It is still in the box above.',
};

// The first time on Home (src/first-steps.ts).
const FIRST_STEPS = {
  title: 'Start here',
  hide: 'Hide',
  done: 'Done',
  steps: { ask: 'Ask your agent for something', connect: 'Connect GitHub', phone: 'Put HQ on your phone', hear: 'Hear when an agent needs you' },
  askBody: 'Your agent is an AI assistant that works on your code, and asks you before it acts. Try one of these:',
  examples: ['Tell me what this project does.', 'Find one small thing to improve, and show me before you change it.', 'Every weekday at 9, tell me what changed since the day before.'],
  offline: 'Your agent works on a computer of its own, which is not on yet.',
  computer: 'How to set up its computer',
  notifyBody: 'HQ tells you when an agent has a question, even while you do something else.',
  notify: 'Turn on',
};

// The choices of You.
const SETTINGS = {
  notifications: 'Notifications',
  notificationsBlocked: 'This browser blocks notifications for the app. Allow them in its site settings.',
  notificationsNone: 'This browser has no notifications.',
  notificationsInstall: 'To hear from your agents here, tap Share, then Add to Home Screen. Open HQ from your Home Screen and turn this on.',
  quiet: { tomorrow: 'Quiet until tomorrow', monday: 'Quiet until Monday' },
  quietUntil: (when: string) => `Quiet until ${when}`,
  quietEnd: 'End now',
  quietFailed: 'That did not go through. Try again.',
  appearance: 'Appearance',
  appearanceModes: { system: 'System', dark: 'Dark', light: 'Light' },
  statusOff: 'Reconnecting',
  guide: 'Read the guide',
};

// More than one team (src/gateways.ts, src/roster.ts): a person in two teams signs in to each, and
// their boards and what waits on them are listed together, each row named by its team.
const GATEWAYS = {
  title: 'Your teams',
  body: 'You belong to more than one team. Each keeps its own spaces, and signing out of one leaves the others.',
  home: 'Main',
  signedIn: 'Signed in',
  signedOut: 'Not signed in',
  open: 'Open',
  signIn: 'Sign in',
  signOut: 'Sign out',
  signOutFailed: 'Could not sign out of that team. Try again.',
};

export { APP_NAME, AUTOMATION, DOCS_URL, TITLES, TABS, SERVER, LOGIN, LOGIN_PATH, CHAT, CONNECT, CONNECTORS, IDEAS, MANAGE, APPROVE, RUNS, RUN, TASKS, SHARING, INCOMING, TEAM, YOURS, REVIEWS, HOME, FIRST_STEPS, SETTINGS, GATEWAYS, DETAILS, ERRORS };
