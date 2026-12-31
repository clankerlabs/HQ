// One run: a turn as the board shows it, and whether it is being stopped.
import { move } from "../board/move.ts";
import { runLifecycle } from "./run-lifecycle.ts";
import type { AgentSession } from "./session.ts";
import type { SignInCard } from "./sign-in-card.ts";
import type { TransitionResult } from "../../../common/src/core/lifecycle.ts";

export type RunState = (typeof runLifecycle)["initial"];
export type RunEvent = (typeof runLifecycle)["events"][number];
export type RunResult = "done" | "failed" | "cancelled";
/** How a run's label spells its result: the way the board's own task states do. */
export type RunLabel = "done" | "failed" | "canceled";

/** Why a run ends before its agent is done: its owner stopped it, or the runner did and says why. */
export type Stopping = { by: "owner" } | { by: "runner"; why: string };

export class Run {
  /** Its message's id. */
  readonly id: string;
  state: RunState = runLifecycle.initial;
  stopping: Stopping | null = null;
  /** Ends what the run waits for before its prompt goes out: its turn to sign in, and the sign-in itself. */
  readonly halt = new AbortController();
  /** The session its prompt went to. */
  session: AgentSession | null = null;
  /** The session was told to cancel. */
  cancelSent = false;
  /** How many of its questions are open. */
  asks = 0;
  signInCard: SignInCard | null = null;
  private readonly changed: (run: Run) => void;

  constructor(id: string, changed: (run: Run) => void) {
    this.id = id;
    this.changed = changed;
  }

  step(
    event: RunEvent,
    ctx?: { result?: RunLabel },
  ): TransitionResult<RunState> {
    const r = move(runLifecycle, this, event, ctx);
    this.tell();
    return r;
  }

  /** Something of the run changed: whoever shows it is told. */
  tell(): void {
    this.changed(this);
  }

  /** Tells the session to stop, once. ACP: `cancelled` is only ever answered in a session that was told. */
  cancelSession(): void {
    if (this.cancelSent) return;
    this.cancelSent = true;
    this.session?.cancel();
  }

  /** How it ends now that it was stopped. */
  get stoppedAs(): { result: RunResult; why?: string } | null {
    if (!this.stopping) return null;
    return this.stopping.by === "owner"
      ? { result: "cancelled" }
      : { result: "failed", why: this.stopping.why };
  }
}
