// What differs between the cloud sandboxes an HQ is used in, declared once. The brief and the doctor read these fields and
// never a platform's name or variable, so a new platform is one entry here and nothing else changes. A sandbox no entry
// describes gets the same checks, with the general words.
import { scriptHasRun } from "../launch/sandbox-run.ts";
import type { Env } from "../launch/programs.ts";

export interface Platform {
  id: string;
  /** A setup script that takes longer is not kept in the environment's snapshot. */
  setupWindowSeconds?: number;
  /** A session's git reaches the repositories that were added to it, and the agent can add one. */
  limitsGit?: boolean;
  /** What to do before a repository can be cloned: when to do it, and the step. */
  beforeClone: { when: string; step: (repos: string) => string };
}

/** By the variable that the platform sets in its sandboxes. */
const PLATFORMS: Readonly<Record<string, Platform>> = {
  CLAUDE_CODE_REMOTE: {
    id: "claude-code-cloud",
    setupWindowSeconds: 300,
    limitsGit: true,
    beforeClone: {
      when: "first",
      step: (repos) =>
        `add ${repos} to this session (the platform's add-repository tool; neither a setup script nor hq can widen git access)`,
    },
  },
};

/** A sandbox the setup script has run in, of a platform with no entry. */
const ANY_SANDBOX: Platform = {
  id: "sandbox",
  beforeClone: {
    when: "if the clone is refused",
    step: () =>
      "make every repository of the fleet available to this sandbox (select or add it in the platform)",
  },
};

/** What a sandbox says of itself in its environment (the engine's `where` reads the same names). */
const SANDBOX_MARKERS = [...Object.keys(PLATFORMS), "GITHUB_ACTIONS", "CI"];
export const saysSandbox = (env: Env) => SANDBOX_MARKERS.some((m) => env[m]);

/** The platform this session is in: the one whose variable is set, any sandbox where the script has run, else null. */
export function platformOf(
  env: Env,
  isSandbox = scriptHasRun(env),
): Platform | null {
  const marker = Object.keys(PLATFORMS).find((m) => env[m]);
  return (marker && PLATFORMS[marker]) || (isSandbox ? ANY_SANDBOX : null);
}
