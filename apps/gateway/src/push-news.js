// What on a board is worth an alert on a person's phone, and for whom. Pure: a message (or a change of its
// labels) in, `{login, kind, channel, root, title, body}` out, or nothing.
//
//   ask, login   my agent stopped and waits for me
//   failed       my agent's run failed
//   done         my agent's run finished, when it took long enough that I had put the phone away
//   mention      somebody, or somebody's agent, wrote my name
//
// The words about an agent are general and never quote it: a lock screen is read by whoever is near. A
// mention says who, where and the first line, as the app's own notification does.
import { extractMentions } from "./board/model.js";

/** A run shorter than this was watched: its end is not news. */
export const LONG_RUN_MS = 60_000;
const PERSON = /^gateway:user:([A-Za-z0-9][A-Za-z0-9-]{0,38})$/;
const HANDLE = /^[a-z0-9][a-z0-9-]{0,38}$/;

const TEXT = {
  ask: ["Your agent needs your OK", "Tap to allow or deny."],
  login: ["Your agent needs signing in", "Tap to finish its sign-in."],
  failed: ["Your agent's run failed", "Tap to see what happened."],
  done: ["Your agent finished", "Tap to see what it did."],
};

const personOf = (by) => PERSON.exec(String(by?.principal ?? ""))?.[1].toLowerCase() ?? null;
/** The person themself: no profile, or a page of the board they are signed in to. */
const isPerson = (by) => typeof by?.profile !== "string" || by.profile.startsWith("web-");
const news = (login, kind, m) => ({ login, kind, channel: m.channel, root: m.root, title: TEXT[kind][0], body: TEXT[kind][1] });

/** What a new message is news of. `m`: {channel, root, text, labels, by, name}; `name` is how its author is called. */
export function postedNews(m) {
  const author = personOf(m.by);
  const own = author !== null && !isPerson(m.by) ? author : null;
  const { ask, run, answer } = m.labels ?? {};
  if (ask !== undefined) return own && answer === undefined ? [news(own, ask === "login" ? "login" : "ask", m)] : [];
  if (run !== undefined) return own && run === "failed" ? [news(own, "failed", m)] : [];
  const line = String(m.text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const named = new Set();
  for (const t of extractMentions(String(m.text ?? ""))) {
    const login = t.kind === "actor" ? PERSON.exec(t.actor)?.[1].toLowerCase() : HANDLE.test(t.handle) ? t.handle : null;
    // What I wrote myself is not news to me; what my agent wrote to me is.
    if (login && !(login === author && isPerson(m.by))) named.add(login);
  }
  return [...named].map((login) => ({ login, kind: "mention", channel: m.channel, root: m.root, title: `${m.name} in #${m.channel}`, body: line.replace(/@\[gateway:user:([^\]+]+)(?:\+([^\]]+))?\]/g, (_, l, p) => (p ? `@${l}/${p}` : `@${l}`)) }));
}

/** What a change of labels is news of: a run of mine that ended. `m` as above, with `startedAt` (ms). */
export function labelledNews(m, set, now) {
  const own = personOf(m.by);
  if (!own || isPerson(m.by) || m.labels?.run === undefined) return [];
  if (set?.run === "failed") return [news(own, "failed", m)];
  if (set?.run === "done" && now - m.startedAt >= LONG_RUN_MS) return [news(own, "done", m)];
  return [];
}

/** The address of a piece of news inside the app. */
export const newsPath = (board, { channel, root }) => `/boards/${encodeURIComponent(board)}/c/${channel.split("/").map(encodeURIComponent).join("/")}?thread=${encodeURIComponent(root)}`;
