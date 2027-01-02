// What a runner keeps across restarts, in one file for each identity (and space): where the board's feed was read to, and the
// coding agent's session of each thread.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// A session (one per board thread, so a reply continues its conversation) is kept for a month of not being used,
// and at most this many of the newest.
const SESSION_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_MAX = 500;

/** The file, as it is written. */
interface StateFile {
  cursor: string | null;
  /** thread key -> the session its conversation is */
  sessions: Record<string, string>;
  /** thread key -> when it was last used (ms) */
  sessionsAt: Record<string, number>;
}

function readState(file: string): StateFile {
  let saved: Partial<StateFile> | null = null;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    /* a first start */
  }
  return { cursor: null, sessions: {}, sessionsAt: {}, ...saved };
}

export class SavedState {
  /** Where a first start of this file would read the feed from. */
  readonly cursor: string | null;
  private readonly file: string;
  private readonly sessions = new Map<string, { id: string; at: number }>();

  constructor(me: string, dir?: string) {
    const folder =
      dir ??
      path.join(
        process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
        "gateway-agent",
      );
    this.file = path.join(
      folder,
      `${me.replace(/[^A-Za-z0-9._~-]/g, "_")}.json`,
    );
    const { cursor, sessions, sessionsAt } = readState(this.file);
    this.cursor = cursor;
    for (const [key, id] of Object.entries(sessions))
      this.sessions.set(key, { id, at: sessionsAt[key] ?? 0 });
  }

  session(key: string): string | null {
    return this.sessions.get(key)?.id ?? null;
  }

  keepSession(key: string, id: string, at = Date.now()): void {
    this.sessions.set(key, { id, at });
  }

  touchSession(key: string): void {
    const session = this.sessions.get(key);
    if (session) session.at = Date.now();
  }

  dropSession(key: string): void {
    this.sessions.delete(key);
  }

  /** Drops the sessions nobody used for a month, and the oldest beyond the cap. One of an open thread always stays. */
  private prune(isOpen: (key: string) => boolean): void {
    const closed = [...this.sessions]
      .filter(([key]) => !isOpen(key))
      .sort(([, a], [, b]) => b.at - a.at);
    const room = Math.max(
      0,
      SESSION_MAX - (this.sessions.size - closed.length),
    );
    const oldest = Date.now() - SESSION_KEEP_MS;
    closed.forEach(([key, { at }], i) => {
      if (i >= room || at < oldest) this.sessions.delete(key);
    });
  }

  save(cursor: string | null, isOpen: (key: string) => boolean): void {
    this.prune(isOpen);
    const state: StateFile = { cursor, sessions: {}, sessionsAt: {} };
    for (const [key, { id, at }] of this.sessions) {
      state.sessions[key] = id;
      state.sessionsAt[key] = at;
    }
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const part = `${this.file}.tmp`;
    writeFileSync(part, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(part, this.file);
  }
}
