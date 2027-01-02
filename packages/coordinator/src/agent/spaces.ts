// The spaces an agent answers in: its workspace's own board, which its runner follows first, and every other board its
// owner may use, each followed by a runner of its own that shares the first one's places, sign-in and heartbeat.
import { createClient } from "../client/client.ts";
import { messageOf } from "../client/errors.ts";
import { AgentRunner, type RunnerOptions } from "./runner.ts";

/** How often the boards are asked for: a space made a moment ago is answered in within this. */
const REFRESH_MS = 5000;

export class Spaces {
  private readonly lead: AgentRunner;
  private readonly options: RunnerOptions;
  private readonly since = Date.now();
  private timer: NodeJS.Timeout | undefined;

  /** `options`: what the lead was made with. */
  constructor(lead: AgentRunner, options: RunnerOptions) {
    this.lead = lead;
    this.options = options;
  }

  /** From now until the lead stops. */
  async start(): Promise<void> {
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS).unref();
    await this.refresh();
  }

  /** Follows the boards its owner may use now, and no other: a new one too, and one just opened to them. */
  async refresh(): Promise<void> {
    const { lead } = this;
    if (lead.stopped) return clearInterval(this.timer);
    let boards: Awaited<ReturnType<AgentRunner["client"]["boards"]>>;
    try {
      boards = await lead.client.boards();
    } catch (e) {
      lead.log(`spaces: ${messageOf(e)}`);
      return;
    }
    const open = new Map(boards.map((b) => [b.name, b]));
    open.delete(lead.client.boardName());
    // Another company's channel, where no agent writes.
    for (const { name, from } of boards) if (from) open.delete(name);
    for (const [name, runner] of lead.others)
      if (!open.has(name)) {
        lead.others.delete(name);
        void runner.stop();
      }
    for (const [name, board] of open)
      if (!lead.others.has(name) && !lead.stopped)
        this.follow(name, board.createdAt);
  }

  private follow(name: string, createdAt: string): void {
    const { lead } = this;
    const runner = new AgentRunner({
      ...this.options,
      client: createClient(
        { ...lead.client.options, board: name },
        { log: lead.log },
      ),
      lead,
      // One made while this process runs is read from its first message: what was asked there was asked of this agent.
      fromStart: Date.parse(createdAt) > this.since,
    });
    lead.others.set(name, runner);
    runner
      .start()
      .then(() => runner.loop())
      .catch((e) => lead.log(`the space ${name}: ${messageOf(e)}`))
      .finally(() => {
        // The next refresh follows it again, when it is still its owner's to use.
        if (lead.others.get(name) === runner) lead.others.delete(name);
      });
  }
}
