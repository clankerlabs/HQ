// Who a caller is: a person (`<login>`) or one of their agents (`<login>.<label>`).
import { hostname, userInfo } from "node:os";

function osUser(fallback: string): string {
  try {
    return userInfo().username;
  } catch {
    // no passwd entry
    return fallback;
  }
}

/**
 * The name an open server (no sign-in) knows a board's caller by: the agent given, else the OS
 * user, as a login (`<login>` or `<login>.<label>`). A signed-in server never sees it: there the
 * gateway token is the identity.
 */
export function openName(agent?: string): string {
  const raw = agent || osUser("someone");
  const [login = "", ...label] = raw.split("@")[0]!.split(".");
  const clean =
    login
      .replace(/[^A-Za-z0-9-]/g, "-")
      .replace(/^-+/, "")
      .slice(0, 39) || "someone";
  return label.length ? `${clean}.${label.join(".")}` : clean;
}

/**
 * Whether an identity is an agent's (`<login>.<label>`) and not a person's (`<login>`). An open
 * server knows a caller by the name it gives (`<login>@<host>` is a person on a machine), so the
 * name is read the way the server reads it (openName).
 */
export function isAgentIdentity(id: string): boolean {
  return openName(id).includes(".");
}

/** An agent's identity in its two parts: whose it is, and the label that tells it from their other agents. */
export function agentParts(id: string): { owner: string; label: string } {
  const dot = id.indexOf(".");
  return { owner: id.slice(0, dot), label: id.slice(dot + 1) };
}

/** What a person's token is refused with where an agent's is required. */
export class PersonRefused extends Error {
  readonly identity: string;
  constructor(id: string) {
    super(
      `${id} is a person, not an agent: an agent tool runs with an agent's token (<login>.<label>). Make one with \`hq token create --name NAME\` and give it as GATEWAY_TOKEN`,
    );
    this.name = "PersonRefused";
    this.identity = id;
  }
}

/** Who a client on an open server is when nothing names an agent: `<user>@<host>`. */
export function defaultAgent(): string {
  return `${osUser("agent")}@${hostname()}`
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 128);
}
