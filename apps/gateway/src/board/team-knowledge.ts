// What an agent is told of its team: who is doing what, the team's notes, and a search over what was said.
//
//   GET /b/<board>/x/team-knowledge                 {conversations: [Going], notes: [Note]}: for a conversation that begins
//   GET /b/<board>/x/team-knowledge?text=<words>    {messages: [Found]}: the newest messages that hold every word
//
// Only from channels that EVERY member may read, whoever asks: an agent's answers are read by the whole team, so what
// is in a private channel is never handed to one here, not even to an agent of somebody who reads it.
//
// Going  {id, who, agent, asked, began, last}: a teammate's conversation with their own agent, written in lately
// Note   {id, from, text, at}: what a person wrote in the channel `team-notes`; what an agent or an app posts there is no note
// Found  {id, thread, channel, from, text, at}: `text` is the part of the message around the first word
import type { Access } from "@vercel/board/access";
import { badRequest } from "./support.ts";
import { personWriting } from "./caller.ts";
import { ref } from "./model.ts";
import type { People } from "./people.ts";
import type { Tables } from "./tables.ts";
import type { Message } from "./types.ts";

/** The ordinary channel whose notes every agent starts with (`TEAM_NOTES` in apps/client/src/team/team.ts). */
const NOTES_CHANNEL = "team-notes";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Each line costs every agent of the team some of its owner's plan. */
const GOING = { most: 10, threads: 60, chars: 160 };
const NOTES = { most: 20, threads: 50, chars: 300 };
const FOUND = { most: 20, chars: 400, wordsMax: 8, textMax: 200 };
/** On what the app has an agent do from another screen: its own line there, and no conversation (apps/client/src/chat/board-reads.ts). */
const ERRANDS = ["reply.to", "review.check", "review.try"];
const AGENT_CHANNEL = /^agents\/([^/]+)\/([^/]+)$/;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const clipped = (text: string, most: number): string =>
  text.length > most ? `${text.slice(0, most - 1)}…` : text;
/** The part of `text` around its first `word`. */
function around(text: string, word: string, most: number): string {
  const start = Math.max(0, text.toLowerCase().indexOf(word) - most / 4);
  return `${start ? "…" : ""}${clipped(text.slice(start), most)}`;
}

export function createTeamKnowledge({
  tables,
  people,
  now,
}: {
  readonly tables: Tables;
  readonly people: People;
  readonly now: () => number;
}) {
  /** The channels both may read: the one who asks, and any member at all. */
  const open = (asker: Access | null, member: Access | null): string[] =>
    tables
      .channels()
      .map(({ path }) => path)
      .filter((path) => asker?.readable(path) && member?.readable(path));
  const handleOf = (message: Message): string =>
    people.find(message.by.actor)?.handle ?? message.by.actor;

  return {
    open,
    /** What a conversation of `login`'s agent begins with. */
    brief(login: string, channels: readonly string[]) {
      const going = channels.filter((path) => {
        const owner = AGENT_CHANNEL.exec(path)?.[1];
        return owner && owner.toLowerCase() !== login.toLowerCase();
      });
      const conversations = tables
        .threads({ channels: going }, { limit: GOING.threads })
        .threads.reverse()
        .flatMap(({ root, last }) => {
          const [, who = "", agent = ""] =
            AGENT_CHANNEL.exec(root.channel) ?? [];
          const latest = (last ?? root).createdAt;
          const asked = oneLine(root.text);
          return root.deleted ||
            !asked ||
            asked.startsWith("/") ||
            ERRANDS.some((label) => root.labels[label]) ||
            personWriting(root.by)?.toLowerCase() !== who.toLowerCase() ||
            now() - Date.parse(latest) > DAY_MS
            ? []
            : [
                {
                  id: ref(root.id),
                  who,
                  agent,
                  asked: clipped(asked, GOING.chars),
                  began: root.createdAt,
                  last: latest,
                },
              ];
        })
        .slice(0, GOING.most);
      const notes = (
        channels.includes(NOTES_CHANNEL)
          ? tables.threads(
              { channel: { path: NOTES_CHANNEL, subtree: false } },
              { limit: NOTES.threads },
            ).threads
          : []
      )
        .map(({ root }) => root)
        .filter((m) => !m.deleted && m.text.trim() && personWriting(m.by))
        .sort((a, b) => b.id - a.id)
        .slice(0, NOTES.most)
        .map((m) => ({
          id: ref(m.id),
          from: handleOf(m),
          text: clipped(oneLine(m.text), NOTES.chars),
          at: m.createdAt,
        }));
      return { conversations, notes };
    },
    /** The newest messages that hold every word of `text`. */
    search(text: string, channels: readonly string[]) {
      const words = [...new Set(text.toLowerCase().split(/\s+/))].filter(
        Boolean,
      );
      const [first] = words;
      if (
        !first ||
        words.length > FOUND.wordsMax ||
        text.length > FOUND.textMax
      )
        throw badRequest(
          `text is 1 to ${FOUND.wordsMax} words, at most ${FOUND.textMax} characters`,
        );
      const messages = tables
        .messages({ channels, words }, { limit: FOUND.most * 2 })
        .reverse()
        // What an agent asked its owner is no answer to anybody else.
        .filter(({ labels }) => labels.ask === undefined)
        .slice(0, FOUND.most)
        .map((m) => ({
          id: ref(m.id),
          thread: ref(m.re ?? m.id),
          channel: m.channel,
          from: handleOf(m),
          text: around(oneLine(m.text), first, FOUND.chars),
          at: m.createdAt,
        }));
      return { messages };
    },
  };
}
