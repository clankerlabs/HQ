// The heartbeat: it says that the runner is alive and what it does, and counts the ones that did not land. A runner
// whose heartbeat never lands shows offline, and one that is refused holds a token that is no good.
import type { Answer, Refusal } from "../client/wire.ts";
import type { RunnerLog } from "./log.ts";

export class Heartbeat {
  /** That did not land, in a row. */
  failures = 0;
  /** That the gateway refused (401, 403), in a row. */
  refusals = 0;
  private readonly send: (body: object) => Promise<Answer>;
  private readonly lines: RunnerLog;
  private readonly log: (line: string) => void;

  constructor(
    send: (body: object) => Promise<Answer>,
    lines: RunnerLog,
    log: (line: string) => void,
  ) {
    this.send = send;
    this.lines = lines;
    this.log = log;
  }

  async beat(body: { info: object; repos: object }): Promise<void> {
    const log = this.lines.next();
    const { ok, status, data } = await this.send({ ...body, log });
    if (ok) {
      if (this.failures)
        this.log(`heartbeat is back after ${this.failures} that failed`);
      this.failures = 0;
      this.refusals = 0;
      return;
    }
    this.failures += 1;
    this.refusals = status === 401 || status === 403 ? this.refusals + 1 : 0;
    // Said once, then every tenth.
    if (this.failures === 1 || this.failures % 10 === 0) {
      const detail = (data as Refusal | null)?.detail;
      this.log(
        `heartbeat failed (${status || "offline"}${detail ? `: ${detail}` : ""}), ${this.failures} in a row`,
      );
    }
    this.lines.giveBack(log);
  }
}
