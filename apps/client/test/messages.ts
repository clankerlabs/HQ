import * as S from "../src/chat/chat-store.ts";
import type { Message } from "../src/api/answers.ts";

/** A message of the channel `team`, written by this handle at this time. */
export function message(
  at: string,
  id: string | number,
  by: string,
  over: Partial<Message> = {},
): Message {
  const handle = S.handleOf(by);
  return Object.assign(
    {
      id: String(id),
      channel: "team",
      text: `text ${id}`,
      re: null,
      replyTo: null,
      labels: {},
      reactions: {},
      by: {
        actor: S.actorOf(by),
        principal: S.principalOf(S.ownerOf(by)),
        profile: S.isAgent(by) ? handle.split("/")[1] : null,
      },
      author: { handle },
      createdAt: at,
      editedAt: null,
      deleted: false,
      version: Number(id),
    },
    over,
  );
}

const T0 = Date.parse("2027-01-02T10:00:00.000Z");
/** When message `n` of an agent's channel was written. */
export const momentOf = (n: number): number => T0 + n * 1000;
/** Message `n` of ada's agent's channel, an empty one but for what `over` says. */
export const posted = (
  n: number,
  by: string,
  over: Partial<Message>,
): Message =>
  message(new Date(momentOf(n)).toISOString(), n, by, {
    channel: "agents/ada/pod",
    text: "",
    ...over,
  });
