// The first administrator of the tools server this host runs: the one account there that is no person's. It is made by
// `gateway-server tools-setup`, run by the host's converge over the containers' own network BEFORE the server has a public
// address, and used afterwards to see out a person who lost their access here (src/tools/members.ts). Its password is
// derived from GATEWAY_TOOLS_SECRET, so the host's store holds one secret for the pair, and nobody is ever shown it.
//
// This file runs in the Worker and in Node alike.
import { hmacHex } from "../shared/encoding.ts";
import { at, readJson } from "../shared/json.ts";

/** A fetch that reaches the tools server: the Worker's binding, or Node's own over the containers' network. */
export type Send = (url: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 20_000;

/** The account's address: a name on this gateway's own host, which no person's address can be (theirs is a number). */
export const toolsAdminEmail = (publicOrigin: string): string =>
  `admin@${new URL(publicOrigin).hostname}`;

/** The account's password: an HMAC of the shared secret under its own domain, never the secret itself. */
export const toolsAdminPassword = (secret: string): Promise<string> =>
  hmacHex(secret, "tools-admin");

export interface ToolsCall {
  readonly body?: unknown;
  readonly cookie?: string;
  readonly headers?: Record<string, string>;
  /** POST with a body and GET without one, unless it says otherwise. */
  readonly method?: string;
}
export interface ToolsAnswer {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly cookie: string;
}

/** One JSON call to the tools server at `address`; `origin` is its public address, which it holds a browser's write to. */
export async function toolsCall(
  send: Send,
  address: string,
  origin: string,
  path: string,
  {
    body,
    cookie,
    headers = {},
    method = body === undefined ? "GET" : "POST",
  }: ToolsCall = {},
): Promise<ToolsAnswer> {
  const response = await send(`${address}${path}`, {
    method,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin,
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const cookies = response.headers
    .getSetCookie()
    .map((c) => c.split(";", 1)[0]);
  return {
    status: response.status,
    ok: response.ok,
    data: await readJson(response),
    cookie: cookies.join("; "),
  };
}

export interface ToolsSetup {
  readonly address: string;
  readonly origin: string;
  readonly publicOrigin: string;
  readonly secret: string;
  readonly organization: string;
}

/** Makes the administrator and the organization, once. "ready" when that was done before. */
export async function setupTools(
  send: Send,
  { address, origin, publicOrigin, secret, organization }: ToolsSetup,
): Promise<"created" | "ready"> {
  const state = await toolsCall(
    send,
    address,
    origin,
    "/api/auth/self-host/config",
  );
  const wanted = at(state.data, "setup");
  if (!state.ok || typeof wanted !== "boolean")
    throw new Error(
      `the tools server answered ${state.status} when asked for its state`,
    );
  // A server that could not read this gateway's sign-in says so only in its log; what it was given is checked here.
  if (at(state.data, "sso") !== true)
    throw new Error(
      "the tools server was started without this gateway as its sign-in",
    );
  if (!wanted) return "ready";
  const account = {
    name: "HQ",
    email: toolsAdminEmail(publicOrigin),
    password: await toolsAdminPassword(secret),
    organizationName: organization,
  };
  const made = await toolsCall(
    send,
    address,
    origin,
    "/api/auth/self-host/setup",
    { body: account },
  );
  if (!made.ok)
    throw new Error(
      `the tools server refused its first administrator (${made.status})`,
    );
  return "created";
}
