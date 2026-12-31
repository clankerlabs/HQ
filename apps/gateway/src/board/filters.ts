// The filters of a read, resolved against the board: a handle to everyone it covers, a mention to the terms it matches.
import type { Identity, ParsedFilters } from "@vercel/board";
import type { Access, Permission } from "@vercel/board/access";
import { indexOf, meTerms, mentionTerm, mentionTerms } from "./model.ts";
import type { People } from "./people.ts";
import type { Tables } from "./tables.ts";
import type {
  ChannelScope,
  MentionFilter,
  Message,
  MessageFilter,
} from "./types.ts";

export type Filters = ParsedFilters;
/** Who asks: `me` is what the word means in their filters, and null for one with no self (a watcher). */
export interface Asker {
  readonly me: { readonly id: string; readonly handle: string } | null;
  readonly access: Access;
}
export const askerOf = ({ actor, principal }: Identity): Asker => ({
  me: { id: actor.id, handle: actor.handle },
  access: principal.access,
});

/** `dev/` is the channel and everything under it; `dev` is the channel. */
export const scopeOf = (channel: string): ChannelScope =>
  channel.endsWith("/")
    ? { path: channel.slice(0, -1), subtree: true }
    : { path: channel, subtree: false };
const covers = ({ path, subtree }: ChannelScope, channel: string): boolean =>
  channel === path || (subtree && channel.startsWith(`${path}/`));

/** Whether a filter asks for anything at all. */
export const hasCriteria = ({
  channel,
  re,
  by,
  mentions,
  from,
  text,
  label,
}: Filters): boolean =>
  [channel, re, by, mentions, from, text].some(
    (value) => value !== undefined,
  ) || !!label?.length;

const wears = (
  labels: Readonly<Record<string, string>>,
  [key, values]: NonNullable<Filters["label"]>[number],
): boolean => {
  const value = Object.hasOwn(labels, key) ? labels[key] : undefined;
  return value !== undefined && (values === null || values.includes(value));
};

export function createFilters({
  tables,
  people,
}: {
  readonly tables: Tables;
  readonly people: People;
}) {
  /** Who a handle or an id covers. A person covers what their agents write too. */
  function authors(
    value: string,
    { me }: Asker,
  ): { readonly actors: string[]; readonly principals: string[] } {
    if (value === "me" && me) return { actors: [me.id], principals: [] };
    const found = people.named(value);
    return {
      actors: found.map(({ id }) => id),
      principals: found
        .filter(({ kind }) => kind === "person")
        .map(({ id }) => id),
    };
  }
  function mentions(value: string, { me, access }: Asker): MentionFilter {
    if (value === "me") return { terms: me ? meTerms(me) : [], prefixes: [] };
    const under = (name: string): string =>
      name.includes(":") ? `${name}+` : `${mentionTerm(name)}/`;
    // Who has a handle is something only a reader of the whole board is told.
    const names = [
      value,
      ...(access.readsAll
        ? people.named(value).flatMap(({ id, handle }) => [id, handle])
        : []),
    ];
    return {
      terms: [...new Set(names.map(mentionTerm))],
      prefixes: [...new Set(names.map(under))],
    };
  }
  const named = (re: string): number => indexOf(re) ?? -1;

  return {
    /** The ids `value` stands for as an owner or an assignee: itself too, for one the board has yet to see write. */
    idsOf: (value: string): ReadonlySet<string> =>
      new Set([value, ...people.named(value).map(({ id }) => id)]),
    /** The filters as the tables take them. */
    toMessageFilter: (filters: Filters, asker: Asker): MessageFilter => ({
      ...(filters.channel !== undefined
        ? { channel: scopeOf(filters.channel) }
        : {}),
      ...(filters.re !== undefined ? { re: named(filters.re) } : {}),
      ...(filters.by !== undefined ? { by: authors(filters.by, asker) } : {}),
      ...(filters.mentions !== undefined
        ? { mentions: mentions(filters.mentions, asker) }
        : {}),
      ...(filters.from !== undefined ? { from: filters.from } : {}),
      ...(filters.text !== undefined ? { text: filters.text } : {}),
      ...(filters.label?.length
        ? { labels: filters.label.map(([key, values]) => ({ key, values })) }
        : {}),
    }),
    /** `filter`, narrowed to the channels where `access` gives `permission` among those the board has. */
    within(
      { channel, ...filter }: MessageFilter,
      access: Access,
      permission: Permission,
    ): MessageFilter {
      if (access.everywhere(permission))
        return { ...filter, ...(channel ? { channel } : {}) };
      const allowed = tables
        .channels()
        .filter(
          ({ path }) =>
            (!channel || covers(channel, path)) && access.can(permission, path),
        );
      return { ...filter, channels: allowed.map(({ path }) => path) };
    },
    /** The filters as a test of one message, as the board was at place `index` of its log. A label matches on the message or on its root. */
    matcher(
      filters: Filters,
      asker: Asker,
      index: number,
    ): (message: Message | undefined) => boolean {
      const channel =
        filters.channel === undefined ? null : scopeOf(filters.channel);
      const re = filters.re === undefined ? null : named(filters.re);
      const by = filters.by === undefined ? null : authors(filters.by, asker);
      const mentioned =
        filters.mentions === undefined
          ? null
          : mentions(filters.mentions, asker);
      const text = filters.text?.toLowerCase();
      const labels = filters.label ?? [];
      return (message) => {
        if (!message || !asker.access.readable(message.channel)) return false;
        if (channel && !covers(channel, message.channel)) return false;
        if (re !== null && message.id !== re && message.re !== re) return false;
        if (
          by &&
          !by.actors.includes(message.by.actor) &&
          !by.principals.includes(message.by.principal)
        )
          return false;
        if (
          mentioned &&
          !mentionTerms(message.text).some(
            (term) =>
              mentioned.terms.includes(term) ||
              mentioned.prefixes.some((prefix) => term.startsWith(prefix)),
          )
        )
          return false;
        if (
          filters.from !== undefined &&
          (message.from ?? "board") !== filters.from
        )
          return false;
        if (text !== undefined && !message.text.toLowerCase().includes(text))
          return false;
        if (labels.length === 0) return true;
        const root =
          message.re === null
            ? undefined
            : tables.messagesAt([message.re], index).get(message.re);
        return labels.every(
          (label) =>
            wears(message.labels, label) ||
            (!!root && wears(root.labels, label)),
        );
      };
    },
  };
}
export type FilterReader = ReturnType<typeof createFilters>;
