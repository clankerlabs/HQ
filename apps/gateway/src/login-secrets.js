// The sign-in codes an owner hands their agents (src/index.js submitAgentLogin / readAgentLogin).
//
// A code is a secret and lives in memory only: never stored, never in the log. It is kept for the
// ONE agent it was handed to -- the key is `<owner>:<agent>:<ask>` -- so a sibling agent of the same
// owner reads nothing, however many agents the owner has (a pod can run Claude Code, Codex and the
// Antigravity CLI side by side, each its own agent, and two of them can be mid sign-in at once). There
// is no owner-wide key: the app hands a code to the owner's name, and the server
// (src/index.js submitAgentLogin) then files it under each of the owner's agents that wrote the asking
// message, never under the owner. The ask is the id of one message on the board, so it names one sign-in.
//
// Reading is not burning: an answer lost on the way would otherwise lose the code, and the owner
// would have to sign in again. A code is readable for a short window after its first read, and the
// agent says when it is done with it (`consume`).

export const LOGIN_SECRET_TTL_MS = 10 * 60 * 1000; // waiting to be read
export const LOGIN_MAX_HELD = 256; // codes held at once; past it the oldest goes
export const LOGIN_READ_WINDOW_MS = 30 * 1000; // readable again after the first read

export class LoginSecrets {
  constructor(now = Date.now) {
    this.now = now;
    this.held = new Map(); // key -> {secret, expires, readAt}
  }

  key(owner, label, ask) {
    if (!owner || !label) throw new Error("a sign-in code is kept for one agent: an owner and a label");
    return JSON.stringify([owner, label, String(ask)]); // a delimiter in a label or an ask cannot make two keys one
  }

  sweep() {
    const now = this.now();
    for (const [k, v] of this.held) if (v.expires <= now || (v.readAt && now - v.readAt > LOGIN_READ_WINDOW_MS)) this.held.delete(k);
  }

  put(owner, label, ask, secret) {
    this.sweep();
    const k = this.key(owner, label, ask);
    this.held.delete(k); // a re-put is the newest, so insertion order is age
    while (this.held.size >= LOGIN_MAX_HELD) this.held.delete(this.held.keys().next().value);
    this.held.set(k, { secret, expires: this.now() + LOGIN_SECRET_TTL_MS, readAt: 0 });
  }

  /** The key the code of `<owner>.<label>` for that ask is held under, or null. */
  find(owner, label, ask) {
    this.sweep();
    const k = this.key(owner, label, ask);
    return this.held.has(k) ? k : null;
  }

  /** The code, or null. The first read starts the window in which it can be read again. */
  read(owner, label, ask) {
    const k = this.find(owner, label, ask);
    if (!k) return null;
    const v = this.held.get(k);
    if (!v.readAt) v.readAt = this.now();
    return v.secret;
  }

  /** The agent is done with it. True when there was one. */
  consume(owner, label, ask) {
    const k = this.find(owner, label, ask);
    return k ? this.held.delete(k) : false;
  }
}
