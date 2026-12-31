// src/team/team.ts -- the other people of the team, with their agents: whoever has written on the board, or has an agent the
// workspace lists. Plain TypeScript (team.test.ts).

import * as store from "../chat/chat-store.ts";
import type { AgentRow, ChatState } from "../chat/chat-store.ts";

export interface Person {
  login: string;
  /** Theirs, the one that works first. */
  agents: AgentRow[];
}

const RANK: Record<string, number> = { working: 0, active: 1, offline: 2 };

export function peopleOf(state: ChatState): Person[] {
  const me = state.me ? state.me.login.toLowerCase() : "";
  const people = new Map<string, Person>();
  const add = (login: string): Person | null => {
    const key = login.toLowerCase();
    if (!key || key === me) return null;
    const p = people.get(key) ?? { login, agents: [] };
    people.set(key, p);
    return p;
  };
  for (const g of Object.values(state.agents)) {
    const p = add(store.ownerOf(g.id));
    if (p && store.isAgent(g.id)) p.agents.push(g);
  }
  for (const x of Object.values(state.actors))
    if (x.kind === "person" && x.handle && !store.isAgent(x.handle))
      add(x.handle);
  const rank = (p: Person): number => RANK[p.agents[0]?.state ?? ""] ?? 3;
  for (const p of people.values())
    p.agents.sort(
      (a, b) =>
        (RANK[a.state] ?? 3) - (RANK[b.state] ?? 3) || store.byHarness(a, b),
    );
  return [...people.values()].sort(
    (a, b) => rank(a) - rank(b) || a.login.localeCompare(b.login),
  );
}
