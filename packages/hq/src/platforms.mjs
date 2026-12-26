// What differs between the cloud sandboxes an HQ is used in, declared once. The brief and the doctor read
// these fields and never a platform's name or variable, so a new platform is one entry here and nothing else
// changes. A sandbox no entry describes gets the same checks, with the general words.

/** Claude Code on the web. */
const CLAUDE_CODE_CLOUD = {
  id: "claude-code-cloud",
  /** The variable the platform sets in its sandboxes. */
  marker: "CLAUDE_CODE_REMOTE",
  /** A setup script that takes longer is not kept in the environment's snapshot. */
  setupWindowSeconds: 300,
  /** A session's git reaches the repositories that were added to it, and the agent can add one. */
  limitsGit: true,
  beforeClone: (repos) =>
    `first: add ${repos} to this session (the platform's add-repository tool; neither a setup script nor hq can widen git access)`,
};

/** A sandbox the setup script has run in, of a platform with no entry. */
const ANY_SANDBOX = {
  id: "sandbox",
  beforeClone: () =>
    "if the clone is refused: make every repository of the fleet available to this sandbox (select or add it in the platform)",
};

export const PLATFORMS = [CLAUDE_CODE_CLOUD];

/** The platform this session is in: the one whose variable is set, any sandbox where the script has run, else null. */
export const platformOf = (env, scriptHasRun) =>
  PLATFORMS.find((p) => env[p.marker]) ?? (scriptHasRun ? ANY_SANDBOX : null);
