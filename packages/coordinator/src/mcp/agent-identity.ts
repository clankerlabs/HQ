// Who the tools act as, and that agent's presence.
//
// An MCP server is an agent's tool: what it posts and claims is the agent's, so under a person's token no tool
// runs, because the agent would write as its owner and could answer for them. The server still starts and answers
// the protocol, and each tool call says why it did nothing: a server that is absent tells the agent nothing.
import type { Client } from "../client/client.ts";
import { messageOf } from "../client/errors.ts";
import { PersonRefused } from "../client/identity.ts";
import { move } from "../board/move.ts";
import { identityLifecycle } from "./identity-lifecycle.ts";

export class AgentIdentity {
  private readonly client: Client;
  private readonly heartbeatMs: number;
  private readonly log: (line: string) => void;
  /** Decides which answer is kept and when presence starts. */
  private readonly at: { state: (typeof identityLifecycle)["initial"] } = {
    state: identityLifecycle.initial,
  };
  private asked: Promise<string> | null = null;
  private presence: NodeJS.Timeout | undefined;

  constructor(
    client: Client,
    heartbeatMs: number,
    log: (line: string) => void,
  ) {
    this.client = client;
    this.heartbeatMs = heartbeatMs;
    this.log = log;
  }

  /** The agent this server acts as. Rejects under a person's token, or when it cannot be asked just now. */
  readonly require = (): Promise<string> => {
    if (this.asked) return this.asked;
    const asked = this.client.requireAgent();
    this.asked = asked;
    if (this.causes("ask", "ask"))
      asked.then(
        () => {
          if (this.causes("agent", "start-presence")) this.startPresence();
        },
        (e) => {
          const event = e instanceof PersonRefused ? "person" : "failed";
          if (this.causes(event, "forget")) this.asked = null;
        },
      );
    return asked;
  };

  close(): void {
    if (this.causes("close", "stop-presence")) clearInterval(this.presence);
  }

  /** Moves by `event`; whether that asks for `effect`. */
  private causes(
    event: (typeof identityLifecycle)["events"][number],
    effect: string,
  ): boolean {
    const r = move(identityLifecycle, this.at, event);
    return r.ok && r.effects.includes(effect);
  }

  /** A server lives as long as its agent's session, so it heartbeats and the agent shows online to its peers. */
  private startPresence(): void {
    const beat = async () => {
      try {
        const r = await this.client.heartbeat(undefined, "gateway-mcp");
        if (!r.ok) this.log(`heartbeat failed: ${r.status}`);
      } catch (e) {
        this.log(`heartbeat failed: ${messageOf(e)}`);
      }
    };
    void beat();
    this.presence = setInterval(beat, this.heartbeatMs);
    this.presence.unref();
  }
}
