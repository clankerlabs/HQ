// The sign-in card on the board (agent/run-lifecycle.ts loginAskLifecycle): what its owner says to it, and the code
// it waits for.
import { move } from "../board/move.ts";
import type { TransitionResult } from "../../../common/src/core/lifecycle.ts";
import { loginAskLifecycle } from "./run-lifecycle.ts";
import type { OwnerQuestion } from "./questions.ts";
import type { Run } from "./run.ts";

type CardState = (typeof loginAskLifecycle)["initial"];
type CardEvent = (typeof loginAskLifecycle)["events"][number];

export class SignInCard implements OwnerQuestion {
  readonly kind = "login";
  readonly run: Run;
  state: CardState = loginAskLifecycle.initial;
  /** Its message's id, once it is on the board. */
  id: string | null = null;
  text = "";
  /** The owner said `sent` before the login CLI waited for the code. */
  private sentEarly = false;
  private giveCode: ((code: string | null) => void) | null = null;
  private readonly readCode: (card: SignInCard) => Promise<string | null>;
  private readonly log: (line: string) => void;

  /** `readCode` fetches what the owner handed the gateway for this card; null when nothing arrived. */
  constructor(
    run: Run,
    readCode: (card: SignInCard) => Promise<string | null>,
    log: (line: string) => void,
  ) {
    this.run = run;
    this.readCode = readCode;
    this.log = log;
  }

  private get name(): string {
    return `sign-in ${this.id ?? this.run.id}`;
  }

  /** One event of the card, and what it asks for. A refusal changes nothing. */
  private take(event: CardEvent): TransitionResult<CardState> {
    const r = move(loginAskLifecycle, this, event);
    if (r.ok) this.perform(r.effects);
    this.run.tell();
    return r;
  }

  /** An event of the sign-in itself: one the card refuses is said. */
  step(event: CardEvent): void {
    const r = this.take(event);
    if (!r.ok)
      this.log(
        `${this.name}: "${event}" refused in ${this.state} (${r.reason})`,
      );
  }

  answer(said: string): TransitionResult {
    return this.take(said as CardEvent);
  }

  end(): void {
    this.take("timeout");
  }

  /** The login CLI waits for the code its page shows. -> the code, or null when it is called off */
  waitForCode(): Promise<string | null> {
    return new Promise((resolve) => {
      this.giveCode = resolve;
      this.step("cli_waiting");
      if (this.sentEarly) this.step("sent");
    });
  }

  private perform(effects: readonly string[]): void {
    if (effects.includes("buffer-sent")) this.sentEarly = true;
    if (effects.includes("read-secret")) void this.passCodeOn();
    if (effects.includes("abort-login")) {
      this.giveCode?.(null);
      this.run.halt.abort();
    }
  }

  private async passCodeOn(): Promise<void> {
    const code = await this.readCode(this);
    if (!code)
      this.log(`${this.name}: the code was said to be sent, but none arrived`);
    this.step(code ? "secret_read" : "cli_failed");
    this.giveCode?.(code);
  }
}
