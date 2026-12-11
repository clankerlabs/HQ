// A board's own page: the small server in front of it.
//
// It does three things and holds one secret, the person's token for ONE board:
//
//   GET  /auth/login?next=<path>   sends the browser to the app, which asks the person
//   GET  /auth/callback?ticket=…   spends the ticket at the gateway for that token and
//                                  keeps it in a cookie no script can read
//   POST /auth/logout              ends it, here and at the gateway
//   *    /api/<rest>               the board: forwarded to <gateway>/b/<board>/<rest>
//                                  with the token as the bearer
//   anything else                  the page's own files
//
// The page's scripts never see the token. A write is taken from this page only.
// Web platform APIs only (Request, Response, URL, fetch, crypto).

// The three values of a deployment. Edit them, or set bindings of the same names.
const DEFAULTS = {
  BOARD: "ops",
  GATEWAY_ORIGIN: "https://api.example.com",
  APP_ORIGIN: "https://app.example.com",
};

const SESSION = "__Host-board_session";
const STATE = "__Host-board_state";
const TOKEN_SHAPE = /^cbf_[A-Za-z0-9_-]{20,200}$/;
const TICKET_SHAPE = /^cft_[A-Za-z0-9_-]{20,200}$/;
const STATE_SHAPE = /^[a-f0-9]{32}$/;
/** What the browser may send on to the board; a credential or a header that names a caller never is. */
const FORWARDED = [
  "accept",
  "content-type",
  "last-event-id",
  "x-board-filename",
];

const settings = (env) => ({
  board: String((env && env.BOARD) || DEFAULTS.BOARD),
  gateway: String(
    (env && env.GATEWAY_ORIGIN) || DEFAULTS.GATEWAY_ORIGIN,
  ).replace(/\/+$/, ""),
  app: String((env && env.APP_ORIGIN) || DEFAULTS.APP_ORIGIN).replace(
    /\/+$/,
    "",
  ),
});

const json = (status, body, headers) =>
  new Response(JSON.stringify(body) + "\n", {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
const refuse = (status, code, message, headers) =>
  json(status, { error: { code, message } }, headers);
const redirect = (location, cookies = []) => {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
};

function cookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name)
      return part.slice(at + 1).trim();
  }
  return "";
}
const setCookie = (name, value, maxAge) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
const clearCookie = (name) => setCookie(name, "", 0);

/** A path of this page to land on, or "/": never another site. */
function safePath(next) {
  const s = typeof next === "string" ? next : "";
  if (
    !s.startsWith("/") ||
    s.startsWith("//") ||
    s.includes("\\") ||
    [...s].some((c) => c.charCodeAt(0) < 32) ||
    s.startsWith("/auth/")
  )
    return "/";
  return s;
}

function login(url, cfg) {
  // The sign-in must come back to the browser that started it: the state rides in the
  // path the app hands back and in a cookie, and the callback wants both.
  const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const to = new URL("/auth/board", cfg.app);
  to.searchParams.set("board", cfg.board);
  to.searchParams.set("origin", url.origin);
  to.searchParams.set(
    "next",
    `/~${state}${safePath(url.searchParams.get("next") || "/")}`,
  );
  return redirect(to.toString(), [setCookie(STATE, state, 600)]);
}

async function callback(request, url, cfg) {
  const ticket = url.searchParams.get("ticket") || "";
  const next = url.searchParams.get("next") || "";
  const state = cookie(request, STATE);
  if (!STATE_SHAPE.test(state) || !next.startsWith(`/~${state}/`))
    return refuse(
      400,
      "bad_state",
      "This sign-in was not started in this browser. Start again.",
      { "set-cookie": clearCookie(STATE) },
    );
  if (url.searchParams.get("board") !== cfg.board || !TICKET_SHAPE.test(ticket))
    return refuse(
      400,
      "bad_ticket",
      "The sign-in came back without a usable ticket.",
    );
  const res = await fetch(`${cfg.gateway}/b/${cfg.board}/x/frontends/session`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ ticket }),
    redirect: "manual",
  });
  const body = res.status === 201 ? await res.json().catch(() => null) : null;
  if (!body || !TOKEN_SHAPE.test(String(body.token || "")))
    return refuse(
      res.status === 401 ? 401 : 502,
      "sign_in_failed",
      "The ticket was refused. Start again.",
      { "set-cookie": clearCookie(STATE) },
    );
  const left = Math.floor((Number(body.expiresAt) - Date.now()) / 1000);
  return redirect(safePath(next.slice(state.length + 2)), [
    setCookie(SESSION, body.token, left > 0 ? left : 3600),
    clearCookie(STATE),
  ]);
}

const sameOrigin = (request, url) =>
  request.headers.get("origin") === url.origin;

async function logout(request, url, cfg) {
  if (request.method !== "POST" || !sameOrigin(request, url))
    return refuse(403, "foreign_origin", "Sign out from this page.");
  const token = cookie(request, SESSION);
  if (TOKEN_SHAPE.test(token)) {
    await fetch(`${cfg.gateway}/b/${cfg.board}/x/frontends/session`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
      redirect: "manual",
    }).catch(() => null);
  }
  return new Response(null, {
    status: 204,
    headers: {
      "set-cookie": clearCookie(SESSION),
      "cache-control": "no-store",
    },
  });
}

async function api(request, url, cfg) {
  const token = cookie(request, SESSION);
  if (!TOKEN_SHAPE.test(token))
    return refuse(401, "unauthorized", "Not signed in.");
  const write = request.method !== "GET" && request.method !== "HEAD";
  if (write && !sameOrigin(request, url))
    return refuse(403, "foreign_origin", "Writes come from this page only.");
  const headers = new Headers({ authorization: `Bearer ${token}` });
  for (const name of FORWARDED) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const upstream = await fetch(
    `${cfg.gateway}/b/${cfg.board}${url.pathname.slice("/api".length)}${url.search}`,
    {
      method: request.method,
      headers,
      body: write ? request.body : undefined,
      ...(write ? { duplex: "half" } : {}),
      redirect: "manual",
    },
  );
  const out = new Headers({ "cache-control": "no-store" });
  for (const name of ["content-type", "content-disposition"]) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  // A sign-in that ended at the gateway ends here too.
  if (upstream.status === 401) out.set("set-cookie", clearCookie(SESSION));
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cfg = settings(env);
    if (url.pathname === "/auth/login" && request.method === "GET")
      return login(url, cfg);
    if (url.pathname === "/auth/callback" && request.method === "GET")
      return callback(request, url, cfg);
    if (url.pathname === "/auth/logout") return logout(request, url, cfg);
    if (url.pathname.startsWith("/auth/"))
      return refuse(404, "not_found", "Not a route of this page.");
    if (url.pathname === "/api" || url.pathname.startsWith("/api/"))
      return api(request, url, cfg);
    return env.ASSETS.fetch(request);
  },
};
