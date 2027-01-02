// What an agent writes on the board, and reads of it: every write is tried again when its answer is lost, and has a
// key that makes trying again safe.
import type { BoardCall } from "../client/client.ts";
import { messageOf, statusOf } from "../client/errors.ts";
import type { OutgoingFile } from "./answer-files.ts";
import type {
  Attachment,
  BoardMessage,
  Labels,
  Thread,
  Threads,
} from "../client/wire.ts";

/** A write a run depends on (its start, its end, a question) is tried this many times. */
export const WRITE_TRIES = 3;

export interface NewMessage {
  re: string;
  text: string;
  labels?: Labels;
  /** Its idempotency key: the board answers a retry with the message that landed. */
  id: string;
  /** The ids of the files it carries. */
  attachments?: string[];
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The board's own no: trying again asks the same thing. A timeout or a limit may pass. */
function isRefusal(e: unknown): boolean {
  const s = statusOf(e);
  return s !== undefined && s >= 400 && s < 500 && s !== 408 && s !== 429;
}

const messagePath = (id: string) => `/messages/${encodeURIComponent(id)}`;

/** The messages of a thread, the first one first. */
export const messagesOf = (thread: Thread | null | undefined): BoardMessage[] =>
  [thread?.message, ...(thread?.replies ?? [])].filter((m) => !!m);

export class BoardPosts {
  /** The agent that writes: part of every key. */
  me = "";
  readonly call: BoardCall;
  readonly retryMs: number;
  private readonly send: (file: OutgoingFile) => Promise<Attachment>;
  private readonly log: (line: string) => void;

  constructor(
    call: BoardCall,
    {
      send,
      retryMs,
      log,
    }: {
      send: (file: OutgoingFile) => Promise<Attachment>;
      retryMs: number;
      log: (line: string) => void;
    },
  ) {
    this.call = call;
    this.send = send;
    this.retryMs = retryMs;
    this.log = log;
  }

  /** A write, tried again when the board is down or its answer was lost. */
  private async tried<T>(write: () => Promise<T>): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await write();
      } catch (e) {
        if (isRefusal(e) || i === WRITE_TRIES) throw e;
        await sleep(this.retryMs * i);
      }
    }
  }

  /** A write that may fail without ending anything: tried, then said in the runner's log (and false). */
  async wrote(what: string, write: () => Promise<unknown>): Promise<boolean> {
    try {
      await this.tried(write);
      return true;
    } catch (e) {
      this.log(`could not ${what}: ${messageOf(e)}`);
      return false;
    }
  }

  /** The idempotency key of a message this agent writes for one event of the board. */
  key(kind: string, ...of: (string | number)[]): string {
    return `gw.${kind}.${this.me}.${of.join(".")}`;
  }

  /** A message under `re`. -> its id */
  async post(body: NewMessage): Promise<string> {
    const { message } = await this.tried(() =>
      this.call<{ message: BoardMessage }>("POST", "/messages", body),
    );
    return message.id;
  }

  /** A file, for a message to carry. -> its id */
  async upload(file: OutgoingFile): Promise<string> {
    return (await this.tried(() => this.send(file))).id;
  }

  label(id: string, set: Labels): Promise<unknown> {
    return this.call("POST", `${messagePath(id)}/labels`, { set });
  }

  edit(id: string, text: string): Promise<unknown> {
    return this.call("POST", `${messagePath(id)}/edit`, { text });
  }

  /** The thread a message is in, as the board answers for its id. */
  thread(id: string): Promise<Thread> {
    return this.call<Thread>("GET", messagePath(id));
  }

  /** The thread of a message, or null when it is gone. A read that failed is thrown: it says nothing. */
  async threadIfThere(id: string): Promise<Thread | null> {
    try {
      return await this.thread(id);
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw e;
    }
  }

  /** The message a key landed as, or null when nothing was posted with it. */
  async posted(key: string): Promise<BoardMessage | null> {
    try {
      const r = await this.call<{ message: BoardMessage }>(
        "GET",
        `/posts/${encodeURIComponent(key)}`,
      );
      return r.message;
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw e;
    }
  }

  /** The threads that hold a message of `by` with a label, the newest first; `before`: where the last page ended. */
  threadsWith(
    label: string,
    by: string,
    limit: number,
    before = "",
  ): Promise<Threads> {
    const query = new URLSearchParams({ label, by, limit: String(limit) });
    if (before) query.set("before", before);
    return this.call<Threads>("GET", `/threads?${query}`);
  }
}

/** A label the board refused, owed to a run or a question that has ended. */
interface OwedLabel {
  what: string;
  write: () => Promise<unknown>;
  /** What is done once it lands. */
  landed: () => void | Promise<void>;
}

/** The labels the board refused when a run or a question ended: tried again until each lands. */
export class OwedLabels {
  private readonly owed = new Map<string, OwedLabel>();
  private readonly posts: BoardPosts;
  private readonly log: (line: string) => void;
  /** The round under way: a tick that comes meanwhile joins it. */
  private round: Promise<void> | null = null;

  constructor(posts: BoardPosts, log: (line: string) => void) {
    this.posts = posts;
    this.log = log;
  }

  owe(id: string, label: OwedLabel): void {
    this.owed.set(id, label);
  }

  /** Tries every label again (the heartbeat tick, and a stop). */
  settle(): Promise<void> {
    return (this.round ??= this.tryAll().finally(() => (this.round = null)));
  }

  private async tryAll(): Promise<void> {
    for (const [id, { what, write, landed }] of [...this.owed]) {
      if (!(await this.posts.wrote(what, write))) continue;
      this.owed.delete(id);
      try {
        await landed();
      } catch (e) {
        this.log(`could not finish ${id}: ${messageOf(e)}`);
      }
    }
  }
}
