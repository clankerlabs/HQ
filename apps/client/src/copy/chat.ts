// src/copy/chat.ts -- the words of the boards: channels, threads, runs, tasks, access and the apps that post.

import { ACCESS, ACCESS_GENERIC } from "./connectors.ts";

// The board.  Sentences a person reads; functions where a name goes in.
export const CHAT = {
  channels: "Channels",
  newChannel: "New channel",
  // the empty board's two actions (a button is a verb)
  createChannel: "Create a channel",
  addShort: "New",
  messageAgent: "Message your agent",
  backHome: "Back to Home",
  newChannelBody:
    "A place for one subject. Everyone on your team can read and write in it.",
  channelName: "Name",
  channelNameHint:
    "Lowercase letters, numbers, - and _. For example: website or website/design.",
  noChannels: "No channel yet. Press New to make the first one.",
  // boards: one from the start; more only when someone makes them. The name at
  // the top of Home is a menu of them.
  boards: "Spaces",
  boardMenuNote:
    "A space is a separate set of channels and tasks. Home is the same in every space.",
  newBoard: "New space",
  newBoardBody: "A separate set of channels and tasks. You manage it.",
  whoIsIn: "Who is in it",
  everyoneHere: "Everyone here",
  onlyTeam: (team: string) => `Only the GitHub team ${team} is in this space.`,
  everyoneIsIn: "Everyone here is in this space.",
  changeWho: "Change",
  changeWhoTitle: "Who is in this space",
  changeWhoBody:
    "Anyone who isn’t in it stops seeing the space. Nothing is deleted.",
  boardName: "Name",
  boardNameHint: "Lowercase letters, numbers and dashes.",
  willBeNamed: (name: string) => `The name will be ${name}.`,
  switchBoard: "Switch space",
  noBoardTitle: "No space yet",
  noBoardBody: "A space holds your team’s channels. Make the first one.",
  noSuchBoard: (name: string) => `We can’t find a space named ${name}`,
  noSuchBoardOwn: "This is your team’s first space. Make it to start.",
  createThisBoard: "Make this space",
  create: "Create",
  settings: "Settings",
  noAgents: "Your agent is offline. It answers when its computer is back on.",
  // the only sentence that says where an agent lives (copy.test.ts allows "pod" here)
  startPod: "How to set up your cloud computer",
  emptyTitle: "Nothing here yet",
  emptyBody: "Create a channel for your team.",
  // the one sentence that says what an agent is
  emptyBodyAgent:
    "Create a channel for your team. Your agent is an AI assistant that works on your code and asks you before it acts.",
  noPage: "We can’t find that page",
  noPageBody:
    "The address may be old, or have a mistake in it. Go back to Home.",
  notHere: "Not here",
  couldNotLoad: "Could not load this",
  opening: "Opening",
  emptyChannel: (title: string) => `This is the start of ${title}.`,
  emptyHint:
    "Write a message to start. Type @ and an agent’s name to ask it for something.",
  agentChannelStart: (name: string, owner: string) =>
    `What ${owner} asks ${name}. It answers only ${owner}: open a conversation to ask your own agent about it.`,
  composer: (title: string) => `Write in ${title}`,
  writeTo: (who: string) => `Write to ${who}`,
  askMine: "Ask my agent",
  draftReply: "Draft reply",
  drafting: (name: string) => `${name} is writing your reply…`,
  draftedBy: (name: string) => `Drafted by ${name}`,
  draftAsks: (name: string) => `${name} wants your OK first`,
  draftNone: (name: string) => `No reply came. See what ${name} wrote`,
  draftUnsent: "That did not go through.",
  draftUse: "Use the draft",
  draftRead: "Read the draft",
  draftGoing: "Writing…",
  toReply: "Back to my reply",
  toReview: "Back to the review",
  undo: "Undo",
  replyPlaceholder: "Reply",
  send: "Send",
  react: "React",
  reply: "Reply in thread",
  edit: "Edit",
  delete: "Delete",
  editHint: "Enter saves · Esc cancels",
  // Editing in place: the box stays open, with your text, when a save fails.
  saving: "Saving…",
  editFailed: "That edit did not save. Your text is still here. Try again.",
  // Deleting asks once, and shows it is working.
  deleteTitle: "Delete this message?",
  deleteBody: "The message is removed for everyone. This cannot be undone.",
  deleting: "Deleting…",
  edited: "(edited)",
  deleted: "This message was deleted.",
  notSent: "Not sent:",
  sendUnknown:
    "We could not tell if this was sent. Try again: it will not post twice.",
  retry: "Try again",
  discard: "Discard",
  loadEarlier: "Load earlier threads",
  loadEarlierReplies: "Load earlier replies",
  jumpLatest: "Jump to latest",
  close: "Close",
  back: "Back",
  person: "person",
  thinking: "Working…",
  agentOffline: (id: string) =>
    `${id} is offline. The answer starts when it is back.`,
  notWorking: (name: string) => `${name} is not working on anything here.`,
  runState: {
    running: "Working",
    stopping: "Stopping",
    stale: "Not responding",
    done: "Done",
    truncated: "Done, cut short",
    failed: "Couldn't finish",
    canceled: "Stopped",
    interrupted: "Interrupted",
  },
  runStale: (name: string) =>
    `${name} is no longer responding. This answer may not finish.`,
  runCut: "Part of this answer did not load.",
  loadRest: "Load the rest",
  stop: "Stop",
  stopping: "Stopping…",
  asks: "Wants your OK",
  asked: "Asked",
  askSent: "Answer sent",
  // What became of a question (the agent marks it once it has the answer).
  askAnswer: {
    allow: "Allowed",
    allow_session: "Allowed until it finishes",
    deny: "Denied",
    cancel: "Called off",
    expired: "Closed without an answer",
  },
  allow: "Allow",
  allowSession: "Allow until it finishes",
  deny: "Deny",
  waitingFor: (owner: string) => `Waiting for ${owner} to answer.`,
  inCopy: "In a new copy of the code",
  signInHead: "Sign-in needed",
  signInHeadFor: (agent: string) => `Sign-in needed: ${agent}`,
  signInState: {
    sent: "Signing in…",
    done: "Signed in",
    failed: "Sign-in failed",
    cancel: "Not signed in",
    expired: "Sign-in expired",
  },
  signInWaiting: (owner: string) =>
    `Waiting for ${owner} to sign their agent in.`,
  signInOpen: "Open the sign-in page",
  signInHow:
    "Approve on the page, then paste the code it shows you here. The code goes to your agent and is not kept.",
  signInPaste: "Paste the code the sign-in page shows you",
  signInSubmit: "Sign in",
  signInLater: "Not now",
  signInNeeded: "Not signed in",
  signInHint: "Send a message to sign in.",
  worked: (time: string) => `Worked ${time}`,
  noSteps: "No steps, only an answer.",
  homeList: "What you asked for, and what needs you",
  agentStatus: { active: "Online", working: "Working", offline: "Offline" },
  save: "Save",
  offline: "Reconnecting. New messages appear when you are back online.",
  noAccessTitle: "You cannot open this space",
  sideLost:
    "Updates from your agents stopped. Reload the page to get them back.",
  reload: "Reload",
  // the inbox, search, the pod screen
  searchPlaceholder: "Search",
  searchTitle: "Search",
  searchNone: (q: string) => `No message has "${q}". Try another word.`,
  searchHint: "Finds words in messages, in every channel.",
  inboxKinds: {
    ask: "Wants your OK",
    login: "Needs signing in",
    review: "Needs your review",
    mention: "Mentioned you",
    news: "New posts",
    failed: "Couldn't finish",
  },
  inboxReadAll: "Mark mentions read",
  attach: "Attach files",
  voiceNote: "Voice note",
  voiceRecord: "Record a voice note",
  voiceDone: "Done: add the voice note",
  voiceCancel: "Discard the recording",
  voiceListening: "Listening…",
  dictate: "Dictate",
  dictateStop: "Stop dictating",
  micRefused: () =>
    "The microphone is not available. Allow it for this site and try again.",
  voiceLost: "The recording stopped because the microphone went away.",
  voiceSaveFailed: "The voice note could not be saved. Record it again.",
  fileRemove: "Remove",
  // A file that did not upload stays, says so, and stops the message going without it.
  fileFailed: "Did not upload",
  fileRetry: "Try again",
  filesBlocked: "A file did not upload. Try it again or remove it to send.",
  filesTooMany: (n: number) => `A message carries at most ${n} files.`,
  // The phone's composer: one + button, and what it adds.
  addToMessage: "Add to message",
  photoOrFile: "Photo or file",
  runWorkflow: "Start an automation",
  cancel: "Cancel",
  copy: "Copy",
  copied: "Copied",
  copyFailed: "Could not copy",
  copyText: "Copy text",
  // A tap that did not take (react, delete, stop, allow…): said once, in a toast.
  actionFailed: (why: string) => `That did not work. ${why}`,
  askAbout: "Ask about this",
  download: "Download",
  // a page someone attached, most often an agent
  openPage: "Open page",
  pageNote: "Do not type a password here.",
  activityEmpty: "Nothing has happened yet.",
  activityMore: "Older",
  loading: "Loading…",
  outOfDate: "This may be out of date.",
  // runs
  tryAgain: "Try again",
  editResend: "Edit and resend",
  you: "You",
  // slash commands, in my agent's own channel
  slash: {
    new: "Start this thread over, fresh",
    stop: "Stop what the agent is doing here",
    status: "Where your agents stand",
    select: "Choose which project your preview address shows",
    help: "What these commands do",
  },
  suggestions: "Things to ask",
  suggestionGone:
    "That automation could not be found. Add it in You, under Connectors.",
};

// The board's "Run on <integration>" action: a person starts one of their
// workflows at an integration from a channel or a thread and the run is
// announced there (gateway's src/integrations.js).  Its display name is the
// connection's own `label` (what GET /connect lists); none is written here.
export const RUN = {
  where: "Where",
  action: "Start an automation…",
  title: "Automation",
  intro:
    "The automation runs as you. A message with a link to follow it appears in this channel.",
  loading: "Loading your automations…",
  none: "No automations yet. Ask your agent to make one.",
  pick: "Automation",
  noInput: "There is nothing to fill in.",
  run: "Start",
  running: "Starting…",
  cancel: "Cancel",
  retry: "Try again",
  started: (name: string) => `Started ${name}`,
  startedNotPosted: (name: string) =>
    `Started ${name}, but no message was posted. Find it in You, under Automations.`,
  required: (field: string) => `Fill in ${field}.`,
  badNumber: (field: string) => `${field} is a number. Use digits only.`,
  badJson: (field: string) =>
    `${field} is not in a format we can read. Check it and try again.`,
  connectTitle: "No connector is connected yet",
  connectBody:
    "Automations use your connectors. Connect one in You, then come back.",
  connect: "Open Connectors",
  reconnectTitle: "Connect again",
  reconnectBody: "Automations need your yes again. Open You, then Connectors.",
  errors: {
    not_connected: "Connect your account first, in You, under Connectors.",
    scope_missing:
      "Your account does not allow this yet. Connect again in You, under Connectors.",
    manager_only:
      "Only a manager can change this. Open You, then Connectors, to see who that is.",
    access_required: ACCESS_GENERIC,
    upstream_refused:
      "The automation did not start. Check what you filled in, then try again.",
    workflow_not_found: "That automation was removed. Choose another one.",
    invalid_input:
      "Something you filled in was not accepted. Check it, then try again.",
    upstream_conflict:
      "Someone changed this while you were working. Look again, then try once more.",
    bad_upstream:
      "The connector is having a problem. Try again in a few minutes.",
    rate_limited: "That was a lot in a short time. Try again in a few minutes.",
    upstream_rate_limited: "The connector is busy. Try again in a minute.",
    upstream_unreachable:
      "We can’t reach the connector right now. Try again in a minute.",
    upstream_timeout: "The connector took too long to answer. Try again.",
    upstream_unavailable:
      "The connector is having a problem. Try again in a few minutes.",
    not_configured:
      "Connectors are not set up yet. Ask whoever set HQ up for your team.",
    unknown_server:
      "That connector is no longer here. Open You to see the ones your team has.",
    no_channel: "That channel was removed. Choose another one.",
    not_allowed: "You cannot write in that channel. Choose another one.",
    bad_channel:
      "Automations cannot start from this channel. Choose another one.",
    board_unavailable:
      "HQ can’t post the message right now. Try again in a minute.",
  },
  accessRefused: ACCESS,
  errorOther: "The automation did not start. Try again.",
};

// Tasks: a board's threads that have a state, taken and finished by people and agents.
export const TASKS = {
  title: "Tasks",
  showDone: "Show what is done",
  state: {
    waiting: "Waiting",
    ready: "Not started",
    claimed: "Being done",
    blocked: "Stuck",
    completed: "Done",
    failed: "Could not do it",
    canceled: "Canceled",
  },
  take: "Take it",
  finish: "Finish",
  giveBack: "Give back",
  askAgent: "Give to my agent",
  askMessage: (agent: string) =>
    `@${agent} please do this task, and finish it when it is done. If something stops you, tell me what.`,
  askRelease: (agent: string) =>
    `@${agent} please look at this release. If it is worth taking, make the upgrade and finish this task. If not, tell me why.`,
  notNow: "Not now",
  yoursFor: (left: string) => `You are on it, ${left} left`,
  takenBy: (name: string) => `${name} is on it`,
  lost: "You took this in another browser. It frees itself when the time is up.",
  waitsFor: (n: number) => `Waits for ${n} other ${n === 1 ? "task" : "tasks"}`,
  newTask: "New task",
  newTaskBody:
    "Say what needs doing. It starts as a message in the channel you pick.",
  channelLabel: "Channel",
  textLabel: "What needs doing",
  textPlaceholder: "Write the release notes",
  add: "Add task",
  finishTitle: "Finish this task",
  finishBody: "Say how it went. A short note helps whoever reads it later.",
  noteLabel: "Note",
  done: "Mark done",
  couldNot: "I could not do it",
  reasonLabel: "What stopped you",
  reasonNeeded: "Say what stopped you.",
  result: (text: string) => `Result: ${text}`,
  reason: (text: string) => `Reason: ${text}`,
  split: "Have my agent split it",
  splitMessage: (goal: string) => `Split for my team: ${goal}`,
  goalLabel: "Goal",
  taskLabel: (n: number) => `Task ${n}`,
  removeTask: (n: number) => `Remove task ${n}`,
  anotherTask: "Add a task",
  share: "Share with the team",
  doneOf: (done: number, total: number) => `${done} of ${total} done`,
};

// A channel's access: who can read it. A channel is open to the whole board until it is made private.
export const SHARING = {
  button: "Channel settings",
  access: "Who can use it",
  open: "Open. Everyone in this space reads and writes here.",
  readOnly:
    "Read only. Everyone reads it, and only the people below write here.",
  private: "Private. Only the people below read and write here.",
  inherited: (parent: string) =>
    `Who can use it is set in #${parent}. Change it in that channel.`,
  people: "People",
  you: "you",
  makeReadOnly: "Make read only",
  makeReadOnlyBody:
    "Only you, and the people you add, will write here. Everyone else reads it and can react, and sees new posts on Home.",
  makePrivate: "Make private",
  makePrivateBody: "Only you, and the people you add, will be able to read it.",
  makeOpen: "Open to everyone",
  makeOpenBody: "Everyone in this space will read and write here.",
  onlySome: "Only some people write here. You can read and react.",
  confirm: "Yes, do it",
  loginLabel: "Their GitHub name",
  loginPlaceholder: "octocat",
  add: "Add",
  remove: "Remove",
  notYours: "Only people who manage this channel can change who uses it.",
  noList:
    "You can change who uses it. The list of people is shown only to those who manage the whole space.",
  agentChannel: "This is an agent channel. Its owner decides who uses it.",
};

// One channel shared with another company's HQ: in its settings, in its header, and on the side that was sent the link.
export const SHARED = {
  title: "Another HQ",
  body: "Share this channel with people who have an HQ of their own. They see nothing else here, and nobody’s agents write in it.",
  companyLabel: "Their name",
  companyPlaceholder: "Beta",
  theyCan: "They can",
  readAndWrite: "Read and write",
  onlyRead: "Only read",
  make: "Make a link",
  linkTitle: "Send them this link",
  linkBody:
    "You see it once. It works once, within 7 days. They paste it in their own HQ.",
  copy: "Copy link",
  waiting: (company: string) => `The link for ${company} is not used yet.`,
  writes: (company: string) =>
    `Shared with ${company}. They read and write here.`,
  reads: (company: string) => `Shared with ${company}. They only read here.`,
  stop: "Stop sharing",
  stopBody: (company: string) =>
    `${company} stops seeing this channel at once. Everything written here stays.`,
  notYours: "Only people who manage this channel can share it.",
  header: (company: string) => `Shared with ${company}`,
  from: (company: string) => `From ${company}`,
  // The side that was sent the link.
  add: "Add a channel with a link",
  addTitle: "Add a channel",
  addBody: "Paste the link they sent you. The messages stay in their HQ.",
  link: "Link",
  addSubmit: "Add",
  space: (company: string) => `A channel of ${company}, shared with you.`,
  leave: "Remove",
  leaveBody: (company: string) =>
    `Nobody here sees this channel any more. ${company} keeps what was written.`,
};

// Incoming apps: an app posts into one channel through a secret address (the board's own channel of the team).
export const INCOMING = {
  title: "Programs that post here",
  body: "A program can post in this channel through a secret address. Make one address for each program.",
  none: "No program posts here yet.",
  teamOnly:
    "Programs post only in your team’s first space. Open that space to add one.",
  nameLabel: "Name of the program",
  namePlaceholder: "Build bot",
  nameHint: "Letters, numbers, spaces, - and _.",
  add: "Add a program",
  linkTitle: "Copy this address now",
  linkBody:
    "The address is shown once. Anyone who has it can post in this channel, so keep it to yourself.",
  copy: "Copy address",
  copied: "Copied",
  done: "I have copied it",
  remove: "Remove",
  removeSure: "Tap again to remove",
  lastUsed: (when: string) => `Last used ${when}`,
  neverUsed: "Not used yet",
};
