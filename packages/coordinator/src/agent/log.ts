// The runner's own log, kept for its owner (GET /agents/:id/log): the last lines, redacted, the new ones sent with
// each heartbeat.
import { redactLine } from "./text.ts";

const KEEP = 200;
const PER_BEAT = 50;

export interface LogLine {
  at: number;
  line: string;
}

export class RunnerLog {
  readonly lines: LogLine[] = [];
  private unsent: LogLine[] = [];

  add(text: string): void {
    const line = { at: Date.now(), line: redactLine(text) };
    for (const list of [this.lines, this.unsent]) {
      list.push(line);
      if (list.length > KEEP) list.shift();
    }
  }

  /** The lines one heartbeat carries. */
  next(): LogLine[] {
    return this.unsent.splice(0, PER_BEAT);
  }

  /** A heartbeat that did not land gives its lines back. */
  giveBack(lines: LogLine[]): void {
    this.unsent = [...lines, ...this.unsent].slice(-KEEP);
  }
}
