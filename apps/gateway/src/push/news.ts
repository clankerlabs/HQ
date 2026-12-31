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
import { extractMentions } from "../board/model.ts";

/** A run shorter than this was watched: its end is not news. */
export const LONG_RUN_MS = 60_000;
const PERSON = /^gateway:user:([A-Za-z0-9][A-Za-z0-9-]{0,38})$/;
const HANDLE = /^[a-z0-9][a-z0-9-]{0,38}$/;

const TEXT = {
  ask: ["Your agent needs your OK", "Tap to allow or deny."],
  login: ["Your agent needs signing in", "Tap to finish its sign-in."],
  failed: ["Your agent's run failed", "Tap to see what happened."],
  done: ["Your agent finished", "Tap to see what it did."],
} as const;

/** What a message says of itself; `name` is how its author is called. */
export interface Told {
  readonly channel: string;
  /** The first message of its thread, or itself. */
  readonly root: string;
  readonly text: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly by: { readonly principal: string; readonly profile: string | null };
  readonly name: string;
}
export interface News {
  readonly login: string;
  readonly kind: keyof typeof TEXT | "mention";
  readonly channel: string;
  readonly root: string;
  readonly title: string;
  readonly body: string;
}

const loginOf = (actor: string): string | null =>
  PERSON.exec(actor)?.[1]?.toLowerCase() ?? null;
/** The person themself: no profile, or a page of the board they are signed in to. */
const isPerson = ({ profile }: Told["by"]): boolean =>
  profile === null || profile.startsWith("web-");
const news = (
  login: string,
  kind: keyof typeof TEXT,
  { channel, root }: Told,
): News => ({
  login,
  kind,
  channel,
  root,
  title: TEXT[kind][0],
  body: TEXT[kind][1],
});

/** What a new message is news of. */
export function postedNews(told: Told): News[] {
  const author = loginOf(told.by.principal);
  const owner = isPerson(told.by) ? null : author;
  const { ask, run, answer } = told.labels;
  if (ask !== undefined)
    return owner && answer === undefined
      ? [news(owner, ask === "login" ? "login" : "ask", told)]
      : [];
  if (run !== undefined)
    return owner && run === "failed" ? [news(owner, "failed", told)] : [];
  const line =
    told.text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const named = new Set<string>();
  for (const mention of extractMentions(told.text)) {
    const login =
      mention.kind === "actor"
        ? loginOf(mention.actor)
        : HANDLE.test(mention.handle)
          ? mention.handle
          : null;
    // What I wrote myself is not news to me; what my agent wrote to me is.
    if (login && !(login === author && isPerson(told.by))) named.add(login);
  }
  const body = line.replace(
    /@\[gateway:user:([^\]+]+)(?:\+([^\]]+))?\]/g,
    (_, login: string, profile?: string) =>
      profile ? `@${login}/${profile}` : `@${login}`,
  );
  return [...named].map((login) => ({
    login,
    kind: "mention",
    channel: told.channel,
    root: told.root,
    title: `${told.name} in #${told.channel}`,
    body,
  }));
}

/** What a change of labels is news of: a run of mine that ended. `startedAt` and `now` are in ms. */
export function labelledNews(
  told: Told & { readonly startedAt: number },
  set: Readonly<Record<string, string | null>>,
  now: number,
): News[] {
  const owner = isPerson(told.by) ? null : loginOf(told.by.principal);
  if (!owner || told.labels.run === undefined) return [];
  if (set.run === "failed") return [news(owner, "failed", told)];
  return set.run === "done" && now - told.startedAt >= LONG_RUN_MS
    ? [news(owner, "done", told)]
    : [];
}

/** The address of a piece of news inside the app. */
export const newsPath = (
  board: string,
  { channel, root }: Pick<News, "channel" | "root">,
): string =>
  `/boards/${encodeURIComponent(board)}/c/${channel.split("/").map(encodeURIComponent).join("/")}?thread=${encodeURIComponent(root)}`;
