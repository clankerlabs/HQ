// src/connectors/automation.ts -- what my agent does for me again and again, "every weekday at 9": how an agent proposes one in its
// answer, and how its times are said. The agent writes a block (packages/coordinator/src/agent/runner.ts says so to it); the app
// shows a card in its place, and only my own tap there turns it on. Plain TypeScript (automation.test.ts).

import type { Automation } from "../api/answers.ts";

export type Proposal = Pick<Automation, "text" | "days" | "time">;

const BLOCK =
  /(?:^|\n)```automation[ \t]*(?:\n([\s\S]*?)(?:\n?```[ \t]*(?=\n|$)|$)|$)/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function read(json: string): Proposal | null {
  let v: Partial<Proposal> | null;
  try {
    v = JSON.parse(json) as Partial<Proposal> | null;
  } catch {
    return null;
  }
  const text = typeof v?.text === "string" ? v.text.trim() : "";
  const days = Array.isArray(v?.days) ? [...new Set(v.days)].sort() : [];
  if (
    !text ||
    !days.length ||
    !days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7) ||
    !TIME.test(v?.time ?? "")
  )
    return null;
  return { text, days, time: v?.time ?? "" };
}

/** An answer without the block, and what it proposes. While it is written (`going`) the block is only left out; one that says nothing usable stays as it is written. */
export function proposedIn(
  answer: string,
  going = false,
): { said: string; proposal: Proposal | null } {
  const m = BLOCK.exec(answer);
  if (!m) return { said: answer, proposal: null };
  const proposal = read(m[1] ?? "");
  if (!proposal && !going) return { said: answer, proposal: null };
  return {
    said: `${answer.slice(0, m.index)}${answer.slice(m.index + m[0].length)}`.trim(),
    proposal: going ? null : proposal,
  };
}

const DAYS = [
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
  "Sundays",
];
const NAMED: Readonly<Record<string, string>> = {
  "1,2,3,4,5,6,7": "Every day",
  "1,2,3,4,5": "Weekdays",
  "6,7": "Weekends",
};

/** "Weekdays at 09:00", on the clock of its zone, which is named when it is not the reader's (`here`). */
export function whenOf(
  { days, time, zone }: Pick<Automation, "days" | "time"> & { zone?: string },
  here: string,
): string {
  const names = days.map((d) => DAYS[d - 1] ?? "");
  const on =
    NAMED[days.join()] ??
    (names.length > 1
      ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
      : (names[0] ?? ""));
  return `${on} at ${time}${zone && zone !== here ? ` (${zone.split("/").at(-1)?.replaceAll("_", " ")} time)` : ""}`;
}

/** The time zone of this device, by name. */
export const zoneHere = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The one in my list that a card is about, if I turned it on before. */
export const sameIn = (
  list: readonly Automation[],
  channel: string,
  p: Proposal,
): Automation | null =>
  list.find(
    (a) =>
      a.channel === channel &&
      a.text === p.text &&
      a.time === p.time &&
      a.days.join() === p.days.join(),
  ) ?? null;
