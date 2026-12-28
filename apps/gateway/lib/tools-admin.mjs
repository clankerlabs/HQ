// The first administrator of the tools server this host runs (src/tools.js): the one account that is
// not a person's. It is made by `gateway-server tools-setup`, run by the host's converge over the
// containers' own network BEFORE the server has a public address, and used afterwards for one thing: to
// remove a person who lost their access here. Its password is derived from GATEWAY_TOOLS_SECRET, so the
// host's store holds one secret for the pair, and nobody is ever shown it.

/** The account's address: a name on this gateway's own host, which no person's address can be (theirs is a number). */
export const toolsAdminEmail = (publicOrigin) => `admin@${new URL(publicOrigin).hostname}`;

/** The account's password: an HMAC of the shared secret under its own domain, never the secret itself. */
export async function toolsAdminPassword(secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode("tools-admin"));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One JSON call to the tools server. `send` is a fetch that reaches it (the worker's binding, or Node's
 * own over the containers' network); `origin` is its public address, which it holds a browser's write to.
 * A call with a body is a POST and one without a GET, unless `method` says otherwise.
 */
export async function toolsCall(send, address, origin, path, { body, cookie, headers = {}, method = body === undefined ? "GET" : "POST" } = {}) {
  const res = await send(`${address}${path}`, {
    method,
    headers: { accept: "application/json", "content-type": "application/json", origin, ...(cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data, cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

/** Makes the administrator and the organization, once. "created", or "ready" when that was done before. */
export async function setupTools(send, { address, origin, publicOrigin, secret, organization }) {
  const state = await toolsCall(send, address, origin, "/api/auth/self-host/config");
  if (!state.ok || typeof state.data?.setup !== "boolean") throw new Error(`the tools server answered ${state.status} when asked for its state`);
  // A server that could not read this gateway's sign-in says so only in its log; what it was given is checked here.
  if (state.data.sso !== true) throw new Error("the tools server was started without this gateway as its sign-in");
  if (!state.data.setup) return "ready";
  const made = await toolsCall(send, address, origin, "/api/auth/self-host/setup", { body: { name: "HQ", email: toolsAdminEmail(publicOrigin), password: await toolsAdminPassword(secret), organizationName: organization } });
  if (!made.ok) throw new Error(`the tools server refused its first administrator (${made.status})`);
  return "created";
}
