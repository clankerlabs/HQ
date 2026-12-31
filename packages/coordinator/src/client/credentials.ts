// The sign-ins of this machine. `hq login` saves one token per server in
// $GATEWAY_CONFIG_DIR/credentials.json (default ~/.config/gateway), mode 0600.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { messageOf } from "./errors.ts";
import { cleartextProblem, sameServer } from "./gateways.ts";

type Environment = NodeJS.ProcessEnv;

export interface Credential {
  token: string;
  token_id?: string;
  login?: string;
  agent?: string;
  expires_at?: string | number | null;
}
type Servers = Record<string, Credential>;

const configDir = (env: Environment): string =>
  env.GATEWAY_CONFIG_DIR ||
  path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "gateway");
const credentialsFile = (env: Environment) =>
  path.join(configDir(env), "credentials.json");
export const serverKey = (server: string) => server.replace(/\/+$/, "");

/** The saved sign-ins as they are kept, by server. */
export function readSavedServers(env: Environment = process.env): Servers {
  try {
    const { servers } = JSON.parse(readFileSync(credentialsFile(env), "utf8"));
    return servers ?? {};
  } catch {
    // missing or unreadable: no saved login
    return {};
  }
}

/** A server as the key that compares: scheme and host in lower case, no trailing slash. */
function comparable(server: string): string {
  try {
    const u = new URL(server);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return serverKey(server);
  }
}

export function savedCredential(
  server: string,
  env: Environment = process.env,
): Credential | null {
  const servers = readSavedServers(env);
  const want = comparable(server);
  return (
    servers[serverKey(server)] ??
    Object.entries(servers).find(
      ([saved]) => comparable(saved) === want,
    )?.[1] ??
    null
  );
}

/** Saves a server's sign-in; `null` removes it. */
export function saveCredential(
  server: string,
  credential: Credential | null,
  env: Environment = process.env,
): void {
  const servers = readSavedServers(env);
  if (credential) servers[serverKey(server)] = credential;
  else delete servers[serverKey(server)];
  mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  // One rename, so a crash never leaves a half-written file holding every saved sign-in.
  const tmp = `${credentialsFile(env)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ servers }, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(tmp, credentialsFile(env));
}

/**
 * The token to send to `server`. The home gateway's token (`home.token`: --token-stdin, GATEWAY_TOKEN, or the
 * saved login of the default server) goes to the home gateway only. Any other origin gets the login
 * `hq login --server <it>` saved for it, or none: a token is never sent to a gateway that did
 * not mint it.
 */
export function tokenFor(
  server: string,
  {
    home,
    env = process.env,
  }: { home?: { server: string; token: string }; env?: Environment } = {},
): string {
  if (home?.token && sameServer(server, home.server)) return home.token;
  return savedCredential(server, env)?.token ?? "";
}

function hasEnded(value: Credential["expires_at"], now: number): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (typeof value === "string") return Date.parse(value) <= now;
  const inSeconds = value < 1e12;
  return (inSeconds ? value * 1000 : value) <= now;
}

/** Every gateway this machine holds a sign-in for (never the token). */
export function signedInServers(
  env: Environment = process.env,
  now = Date.now(),
) {
  return Object.entries(readSavedServers(env)).map(([server, c]) => ({
    server,
    login: c.login ?? null,
    agent: c.agent ?? null,
    expires_at: c.expires_at ?? null,
    expired: hasEnded(c.expires_at, now),
  }));
}

interface SignIn {
  server: string;
  login: string | null;
  /** null: the gateway could not be asked (a network failure is not a sign-out). */
  signed_in: boolean | null;
  error?: string;
}

/** Asks each saved gateway whether it still knows this machine. */
export async function listSignIns({
  env = process.env,
  fetch: f = globalThis.fetch,
  timeoutMs = 5000,
}: {
  env?: Environment;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
} = {}): Promise<SignIn[]> {
  const out: SignIn[] = [];
  for (const { server, login } of signedInServers(env)) {
    let signed_in: boolean | null = null;
    let error = cleartextProblem(server) ?? undefined;
    if (!error)
      try {
        const res = await f(`${serverKey(server)}/auth/whoami`, {
          headers: {
            accept: "application/json",
            authorization: `Bearer ${savedCredential(server, env)?.token ?? ""}`,
          },
          // A redirect is the gateway's answer, not a place to take the token to.
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 200) signed_in = true;
        else if (res.status === 401) signed_in = false;
        else error = `the server answered ${res.status}`;
      } catch (e) {
        error = messageOf(e);
      }
    out.push({ server, login, signed_in, ...(error ? { error } : {}) });
  }
  return out;
}
