// The sign-in codes an owner hands their agents (src/workspace/agent-login.ts).
//
// A code is a secret and lives in memory only: never stored, never in the log. It is kept for the ONE agent it was handed
// to, so a sibling agent of the same owner reads nothing, however many of them are mid sign-in at once. The ask is the id
// of one message on the board, so it names one sign-in.
//
// Reading is not burning: an answer lost on the way would otherwise lose the code, and the owner would have to sign in
// again. A code is readable for a short window after its first read, and the agent says when it is done (`consume`).

/** How long a code waits to be read. */
export const LOGIN_SECRET_TTL_MS = 10 * 60 * 1000;
/** Codes held at once; past it the oldest goes. */
export const LOGIN_MAX_HELD = 256;
/** How long a code can be read again after the first read. */
export const LOGIN_READ_WINDOW_MS = 30 * 1000;

interface HeldCode {
  readonly secret: string;
  /** When it is forgotten (ms): its first read brings this nearer. */
  expiresAt: number;
  isRead: boolean;
}

export class LoginSecrets {
  readonly #now: () => number;
  /** In the order they were put, so the first is the oldest. */
  readonly #held = new Map<string, HeldCode>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** How many codes are held. */
  get size(): number {
    return this.#held.size;
  }

  #key(owner: string, label: string, ask: string): string {
    if (!owner || !label)
      throw new Error(
        "a sign-in code is kept for one agent: an owner and a label",
      );
    return JSON.stringify([owner, label, ask]); // a delimiter in a label or an ask cannot make two keys one
  }

  #forgetExpired(): void {
    const now = this.#now();
    for (const [key, { expiresAt }] of this.#held)
      if (expiresAt <= now) this.#held.delete(key);
  }

  put(owner: string, label: string, ask: string, secret: string): void {
    this.#forgetExpired();
    const key = this.#key(owner, label, ask);
    this.#held.delete(key);
    for (const oldest of this.#held.keys()) {
      if (this.#held.size < LOGIN_MAX_HELD) break;
      this.#held.delete(oldest);
    }
    this.#held.set(key, {
      secret,
      expiresAt: this.#now() + LOGIN_SECRET_TTL_MS,
      isRead: false,
    });
  }

  /** The code, or null. The first read starts the window in which it can be read again. */
  read(owner: string, label: string, ask: string): string | null {
    this.#forgetExpired();
    const held = this.#held.get(this.#key(owner, label, ask));
    if (!held) return null;
    if (!held.isRead) {
      held.isRead = true;
      held.expiresAt = this.#now() + LOGIN_READ_WINDOW_MS;
    }
    return held.secret;
  }

  /** The agent is done with it. True when there was one. */
  consume(owner: string, label: string, ask: string): boolean {
    this.#forgetExpired();
    return this.#held.delete(this.#key(owner, label, ask));
  }
}
