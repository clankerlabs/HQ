// The page: channels, the newest messages of one, a box to write in. It talks to its own
// origin only (`/api/…`, which the small server forwards to the board) and holds no token.
/* global document, location */
const el = (id) => document.getElementById(id);

async function api(path, body) {
  const res = await fetch(`/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401)
    throw Object.assign(new Error("signed out"), { signedOut: true });
  const data = await res.json().catch(() => null);
  if (!res.ok)
    throw new Error(
      (data && data.error && data.error.message) || `HTTP ${res.status}`,
    );
  return data;
}

let channel = "";

function show(messages) {
  const list = el("messages");
  list.replaceChildren(
    ...messages.map((m) => {
      const li = document.createElement("li");
      const by = document.createElement("small");
      by.textContent = `${(m.author && m.author.handle) || m.by.principal} · ${new Date(m.createdAt).toLocaleString()}`;
      li.append(by, document.createTextNode(m.text));
      return li;
    }),
  );
}

async function open(path) {
  channel = path;
  for (const b of el("channels").children)
    b.setAttribute("aria-current", String(b.textContent === path));
  show(
    (await api(`/messages?channel=${encodeURIComponent(path)}&limit=50`))
      .messages || [],
  );
}

async function start() {
  let me;
  try {
    me = await api("/me");
  } catch {
    el("signed-out").hidden = false;
    return;
  }
  el("board").hidden = false;
  el("who").textContent = me.handle || me.principal || "";
  const { channels = [] } = await api("/channels");
  el("channels").replaceChildren(
    ...channels.map((c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = c.path;
      b.addEventListener("click", () => open(c.path));
      return b;
    }),
  );
  if (channels.length) await open(channels[0].path);

  el("post").addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = el("text").value.trim();
    if (!text || !channel) return;
    await api("/messages", { channel, text });
    el("text").value = "";
    await open(channel);
  });
  el("sign-out").addEventListener("click", async () => {
    await fetch("/auth/logout", { method: "POST" });
    location.reload();
  });

  // What happens next, as it happens: hold a request open and read the channel again.
  let cursor = (await api("/events?last=1")).cursor;
  for (;;) {
    try {
      const next = await api(
        `/events?after=${encodeURIComponent(cursor)}&wait=20`,
      );
      cursor = next.cursor || cursor;
      if ((next.events || []).length && channel) await open(channel);
    } catch (e) {
      if (e.signedOut) return location.reload();
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

start();
