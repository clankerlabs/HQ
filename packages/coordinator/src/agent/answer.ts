// The answer of a run on the board: the run's own message, and one more reply for each further part of an answer
// longer than a message holds. Only what changed is written, and a part is posted by an idempotent key, so a write
// whose answer was lost is not written twice.
import { redactCredentials, settledText } from "../board/diff-safety.ts";
import { WRITE_TRIES, sleep, type BoardPosts } from "./board-posts.ts";
import { WORKING, splitParts } from "./text.ts";

const TRUNCATED = "the answer is cut short: its last part could not be posted";

export class Answer {
  /** What the agent has said so far. */
  private text = "";
  /** The agent's message the text ends in. */
  private messageId: string | null = null;
  /** The step the run is on: shown under the answer while it grows. */
  doing = "";
  /** The messages it is in, and what each says on the board. */
  private readonly parts: { id: string; sent: string }[];
  private writing: Promise<unknown> = Promise.resolve();
  private readonly runId: string;
  private readonly posts: BoardPosts;
  private readonly timer: NodeJS.Timeout;

  constructor(runId: string, posts: BoardPosts, flushMs: number) {
    this.runId = runId;
    this.posts = posts;
    this.parts = [{ id: runId, sent: WORKING }];
    this.timer = setInterval(() => void this.flush(), flushMs);
  }

  /** More of the answer. A new message id is a new message of the agent: it starts on its own paragraph. */
  add(text: string, messageId: string | undefined): void {
    if (messageId && messageId !== this.messageId) {
      if (this.messageId !== null && this.text && !this.text.endsWith("\n\n"))
        this.text += this.text.endsWith("\n") ? "\n" : "\n\n";
      this.messageId = messageId;
    }
    this.text += text;
  }

  /** Writes the answer as it stands. */
  flush(): Promise<boolean> {
    return this.write(() => {
      // A credential that is still being written waits until it is whole: the board keeps every edit.
      const said = redactCredentials(settledText(this.text)) || WORKING;
      return `${said}${this.doing ? `\n\n_${this.doing}…_` : ""}`;
    });
  }

  /** Writes it out a final time, with what went wrong under it. -> why it is not whole on the board, or null */
  async finish(problem: string | undefined): Promise<string | null> {
    clearInterval(this.timer);
    this.doing = "";
    const note = problem ? `${this.text ? "\n\n" : ""}_${problem}_` : "";
    const body = `${redactCredentials(this.text)}${note}` || "_(no answer)_";
    for (let i = 0; i < WRITE_TRIES; i++) {
      if (i) await sleep(this.posts.retryMs * i);
      if (await this.write(() => body)) return null;
    }
    const last = this.parts.at(-1)!;
    await this.posts
      .edit(last.id, `${last.sent}\n\n_${TRUNCATED}_`)
      .catch(() => {});
    return TRUNCATED;
  }

  /** One write at a time. -> every part is on the board as it should be */
  private write(body: () => string): Promise<boolean> {
    const done = this.writing.then(() => this.writeParts(splitParts(body())));
    this.writing = done;
    return done;
  }

  private async writeParts(chunks: string[]): Promise<boolean> {
    let whole = true;
    for (const [i, text] of chunks.entries()) {
      const part = this.parts[i];
      if (part?.sent === text) continue;
      try {
        if (part) {
          await this.posts.edit(part.id, text);
          part.sent = text;
        } else {
          const id = await this.posts.post({
            re: this.runId,
            text,
            labels: { "run.part": String(i + 1) },
            id: this.posts.key("part", this.runId, i + 1),
          });
          this.parts.push({ id, sent: text });
        }
      } catch {
        whole = false;
        if (!part) break; // the parts after it wait for it
      }
    }
    return whole;
  }
}
