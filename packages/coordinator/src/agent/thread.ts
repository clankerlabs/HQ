// One thread of the board, as this agent works on it: the messages that wait, one turn at a time, and the
// conversation with the coding agent.
import type { BoardMessage } from "../client/wire.ts";
import { AgentSession, type SessionHost } from "./session.ts";
import type { Place } from "./workspace.ts";

const IDLE_MS = 15 * 60 * 1000;

/** A message that waits for its turn, and who waits for it to be handled. */
export interface QueuedMessage {
  message: BoardMessage;
  handled: () => void;
  failed: (e: unknown) => void;
}

export class Thread {
  readonly key: string;
  readonly session: AgentSession;
  readonly queue: QueuedMessage[] = [];
  /** A turn is under way. */
  isBusy = false;
  /** Where it works, once its first turn has settled that. */
  workPlace: Place | null = null;
  private readonly host: SessionHost;
  private readonly onIdle: (thread: Thread) => void;
  private idleTimer: NodeJS.Timeout | undefined;

  /** `onIdle`: nobody wrote for a while. */
  constructor(
    key: string,
    host: SessionHost,
    onIdle: (thread: Thread) => void,
  ) {
    this.key = key;
    this.host = host;
    this.onIdle = onIdle;
    this.session = new AgentSession(key, host);
  }

  /** `/new`: what was said before is not in the agent's context any more. */
  async startOver(): Promise<void> {
    await this.session.close();
    this.session.forget();
    this.host.saveState();
  }

  stayAwake(): void {
    clearTimeout(this.idleTimer);
  }

  sleepWhenIdle(): void {
    this.stayAwake();
    this.idleTimer = setTimeout(() => {
      if (!this.isBusy && !this.queue.length) this.onIdle(this);
    }, IDLE_MS);
    this.idleTimer.unref();
  }

  /** Ends the agent's process. */
  async close(): Promise<void> {
    this.stayAwake();
    await this.session.close();
  }
}
