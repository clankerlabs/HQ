/**
 * The stage's STATE LOCK as a named machine (`state_lock`), and what a reader
 * is told about it.
 *
 * A deploy, a removal or a refresh takes the stage's lock for the length of the
 * run and releases it at the end. A run that is killed (a cancelled job, a lost
 * runner) leaves the lock behind, and every later run then fails on it. The
 * error has always said to run `orchestrator infra unlock`; this module is why
 * that verb exists and what makes the message exact:
 *
 *   FREE   no lock stands in the way
 *   HELD   a command failed on a lock younger than the longest a run may take
 *   STALE  the lock is older than that: its run cannot still be going
 *
 * The table is DATA in the shape every machine of this repository has
 * (`{ name, initial, states, events, transitions }`), so the guard test can
 * enumerate every (state, event) pair, and a pair absent from it is a REFUSAL
 * with a reason, never a silent no-op.
 */

export const STATE_LOCK = {
  name: "state_lock",
  initial: "FREE",
  states: ["FREE", "HELD", "STALE"],
  events: ["locked", "aged", "unlock", "released"],
  transitions: {
    FREE: {
      locked: { to: "HELD" },
      aged: { to: "STALE" },
      unlock: { to: "FREE" },
    },
    HELD: {
      locked: { to: "HELD" },
      aged: { to: "STALE" },
      unlock: { to: "FREE" },
      released: { to: "FREE" },
    },
    STALE: {
      locked: { to: "STALE" },
      aged: { to: "STALE" },
      unlock: { to: "FREE" },
      released: { to: "FREE" },
    },
  },
} as const;

export type LockState = (typeof STATE_LOCK.states)[number];
export type LockEvent = (typeof STATE_LOCK.events)[number];

export type LockStep =
  | { ok: true; to: LockState }
  | { ok: false; reason: string };

/** The one way to move the machine: a transition, or a refusal that says which pair. */
export function lockStep(state: LockState, event: LockEvent): LockStep {
  const row = STATE_LOCK.transitions[state] as Partial<
    Record<LockEvent, { to: LockState }>
  >;
  const t = row[event];
  return t
    ? { ok: true, to: t.to }
    : { ok: false, reason: `a ${state} lock cannot be ${event}` };
}

/**
 * The longest a run may take: the reusable workflow's `timeout-minutes`
 * (orchestrator-deploy.yml; a workflow test holds the two
 * numbers equal). A lock older than this belongs to a run that is gone.
 */
export const LOCK_TIMEOUT_MS = 90 * 60_000;

export interface LockReading {
  state: LockState;
  /** How long the oldest lock named in the error has stood, when the error says. */
  ageMs?: number;
}

/** A line of the binary's lock error, or of its reworded form (`orchestrator infra unlock`). */
const LOCK_ERROR =
  /\b(?:currently |is )?locked by\b|\b(?:stack|state|app|stage) is (?:currently )?locked\b|\block\(s\)|\binfra unlock\b|\block file\b/i;

const TIMESTAMP =
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?: ?(?:Z|[+-]\d{2}:?\d{2}))?/g;

/** An ISO-8601 or Go-style time as an instant; no zone means UTC. */
function parseTime(raw: string): number | undefined {
  const m =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?: ?(Z|[+-]\d{2}:?\d{2}))?$/.exec(
      raw,
    );
  if (!m) return undefined;
  let zone = m[3] ?? "Z";
  if (zone !== "Z" && !zone.includes(":"))
    zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const t = Date.parse(`${m[1]}T${m[2]}${zone}`);
  return Number.isNaN(t) ? undefined : t;
}

/**
 * What a failed command's text says about the stage's lock. An error that is
 * not a lock is FREE (nothing here to act on). A lock error that names a time
 * is judged by it; one that names none is HELD, because only a person can say
 * no run is active.
 */
export function classifyLock(
  text: string,
  now: Date,
  timeoutMs: number = LOCK_TIMEOUT_MS,
): LockReading {
  if (!LOCK_ERROR.test(text)) return { state: "FREE" };
  const times = (text.match(TIMESTAMP) ?? [])
    .map(parseTime)
    .filter((t): t is number => t !== undefined);
  const first = lockStep("FREE", "locked");
  if (!times.length) return { state: first.ok ? first.to : "HELD" };
  const ageMs = Math.max(0, now.getTime() - Math.min(...times));
  const next = lockStep("FREE", ageMs > timeoutMs ? "aged" : "locked");
  return { state: next.ok ? next.to : "HELD", ageMs };
}

function humanAge(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h}h ${min % 60}m` : `${h}h`;
}

/**
 * The lines that end a lock failure: what state the lock is in and the exact
 * command that clears it. Nothing for a stage that is not locked.
 */
export function lockAdvice(
  reading: LockReading,
  at: { config?: string; stage: string },
): string[] {
  if (reading.state === "FREE") return [];
  const config = at.config ?? "<orchestrator.config.ts>";
  const command = `orchestrator infra unlock --config ${config} --stage ${at.stage} --yes`;
  if (reading.state === "STALE")
    return [
      `the stage's state lock is STALE (held ${reading.ageMs !== undefined ? humanAge(reading.ageMs) : "too long"}, longer than the ${humanAge(LOCK_TIMEOUT_MS)} a run may take): the run that took it is gone.`,
      `clear it with: ${command}`,
    ];
  return [
    "the stage's state lock is HELD: another run may still be using the stage.",
    `wait for it to end; if no run is active, clear it with: ${command}`,
  ];
}
