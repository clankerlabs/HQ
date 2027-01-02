// src/copy/errors.ts -- the words of what failed, and of the details only a developer needs.

// What only a developer needs, one tap away under "Details" / "Dev URL and log"
// and nowhere else: the word lists of copy.test.ts do not apply to these strings
// (they name repositories, branches, addresses and logs, which is the point).
export const DETAILS = {
  title: "Preview and what it did",
  repos: "Projects",
  trying: "It shows a change you are trying.",
  tryingSee: "See the change",
  // What a repository's status means (the raw word is the badge's tooltip).
  repoStatus: {
    synced: "Up to date",
    ahead: "Has unshared changes",
    behind: "Out of date",
    diverged: "Needs merging",
    "off-branch": "On another branch",
    error: "Can't be read",
    missing: "Not set up",
    unknown: "Unknown",
  },
  repoChanged: "Changed",
  repoNoAgent: "No agent is working on this project",
  repoRemove: "Remove from this list",
  repoRemoveBody: (name: string) =>
    `${name} leaves this list for everyone. Its code and its history stay as they are.`,
  log: "What your agent did",
  logEmpty: "Nothing yet.",
  logOwner: "Only you see what your agents did.",
  devUrl: "Preview",
  devUrlHint: "Choose which project your preview shows.",
  switchWaiting: "Waiting for your agent to switch.",
  switchNoChange:
    "No change yet. Your agent may be busy or offline. Cancel to take the request back.",
  switching: (host: string | null | undefined, name: string) =>
    `Switching ${host} to ${name}: your agent answers in its own channel.`,
};

// What a person is told when something fails: what happened and what to do, in
// words, never a code, never a status, never the server's own text (that goes
// to the console). `src/app/errors.ts` picks one: the code if it is one of `byCode`
// (or of RUN.errors / CONNECT.errors), else the status, else `generic`.
export const ERRORS = {
  generic: "That did not go through. Try again in a moment.",
  offline: "We can’t reach HQ. Check your connection and try again.",
  signedOut: "You were signed out. Sign in again to carry on.",
  noAccess: "You don’t have access to that. Ask a teammate who does.",
  notFound:
    "We can’t find that. It may have been removed. Go back and look again.",
  changed:
    "Someone changed this while you were working. Look again, then try once more.",
  tooBig: "That file is too big. Send a smaller one, or a link to it.",
  tooMany: "That is too many tries in a row. Wait a moment and try again.",
  rejected:
    "Something in what you wrote was not accepted. Check it, then try again.",
  down: "Something went wrong on our side. Try again in a moment.",
  claimLost: "This task is no longer yours. Open it to see who has it.",
  taken: "Someone else took that task first. Choose another one.",
  notYourTask:
    "You can’t say no to this task. Ask whoever turned on the release checks.",
  haveIt: "Your team has this one already. Open You, then Connectors.",
  finished: "That task is already finished. There is nothing left to do.",
  lockout:
    "That would lock you out of the channel. Keep yourself among its people.",
  needsToken:
    "That address takes only a key, and has no sign-in. Ask one of your agents to make a connector for it.",
  unusableServer:
    "No sign-in answered at that address. Check the address, then try again.",
  badName: "Use only letters, numbers, spaces, - and _.",
  tooManyApps: "This channel has no room for another one. Remove one first.",
  // by the code the answer carries (what gateway and the boards say)
  byCode: {
    unauthorized: "signedOut",
    person_only: "noAccess",
    forbidden: "noAccess",
    not_allowed: "noAccess",
    access_required: "noAccess",
    no_repo_access: "noAccess",
    not_found: "notFound",
    message_not_found: "notFound",
    channel_not_found: "notFound",
    board_not_found: "notFound",
    conflict: "changed",
    version_conflict: "changed",
    too_large: "tooBig",
    payload_too_large: "tooBig",
    rate_limited: "tooMany",
    invalid_cursor: "rejected",
    invalid_input: "rejected",
    unreachable: "offline",
    offline: "offline",
    claim_lost: "claimLost",
    task_claimed: "taken",
    task_finished: "finished",
    grant_lockout: "lockout",
    bad_name: "badName",
    needs_token: "needsToken",
    unusable_server: "unusableServer",
    changed_meanwhile: "changed",
    too_many: "tooManyApps",
    already_on: "haveIt",
    task_not_owned: "notYourTask",
  },
};
