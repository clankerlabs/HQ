// What a login, an agent's label and an agent's id are.

/** A GitHub login. */
export const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** What an agent's label may be: letters, digits, `_` and `-`, at most 64. */
export const AGENT_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A pod agent's identity: the owner's login, then `.<label>` for a named agent. */
export const agentIdFor = (login: string, label?: string): string =>
  label ? `${login}.${label}` : login;

/** A GitHub login as a list of managers holds it: lower case. */
const MANAGER_LOGIN = /^[a-z0-9][a-z0-9-]{0,38}$/;

/**
 * The logins of a comma (or space) separated list (`GATEWAY_DEFAULT_MANAGERS`), lower case, each once. What is not a
 * GitHub login is left out and named in `problems`, so a typo is seen in the log and never makes someone a manager.
 */
export function parseManagers(text: string | undefined): {
  logins: string[];
  problems: string[];
} {
  const logins: string[] = [];
  const problems: string[] = [];
  for (const part of (text ?? "").split(/[,\s]+/)) {
    const login = part.toLowerCase();
    if (!login) continue;
    if (!MANAGER_LOGIN.test(login)) problems.push(login);
    else if (!logins.includes(login)) logins.push(login);
  }
  return { logins, problems };
}

/** A board's channel: lower-case segments joined by `/`, at most 200 characters. */
export const CHANNEL_NAME =
  /^(?=.{1,200}$)[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;

/** A workspace, an agent or a repository, as a path names it. */
export const WORKSPACE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
