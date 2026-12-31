// The board's feed, as an agent takes it in. An event is read long before it is handled to a recorded state (its run,
// its skipped reply, its closed reply), and the place saved is the one BEFORE the oldest event not yet handled, so a
// restart reads it again; every write made for an event is idempotent, so reading it again does it once. An event the
// board refuses for good is parked, and holds nothing back. Its lifecycle: agent/event-lifecycle.ts.
import { messageOf } from "../client/errors.ts";
import { move } from "../board/move.ts";
import type { BoardEvent } from "../client/wire.ts";
import { eventLifecycle, refusedForGood } from "./event-lifecycle.ts";

/** How often an event is tried again after it could not be handled; then the next start does. */
const EVENT_TRIES = 5;

interface HeldEvent {
  state: (typeof eventLifecycle)["initial"];
  attempt: number;
  event: BoardEvent;
  /** The feed's place before it. */
  before: string | null;
}

export class Feed {
  /** Where it was read to. */
  cursor: string | null = null;
  /** The events not handled yet, the oldest first. */
  private readonly held = new Set<HeldEvent>();
  /** Reads an event, and answers the work it asks for, if any. */
  private readonly handle: (event: BoardEvent) => Promise<void> | null;
  private readonly host: {
    readonly retryMs: number;
    readonly stopped: boolean;
    saveState(): void;
    log(line: string): void;
  };

  constructor(handle: Feed["handle"], host: Feed["host"]) {
    this.handle = handle;
    this.host = host;
  }

  /** Where a restart reads the feed from: before the oldest event not handled. */
  get safeCursor(): string | null {
    const [oldest] = this.held;
    return oldest ? oldest.before : this.cursor;
  }

  /** Takes the events read after `cursor` in. */
  take(events: readonly BoardEvent[], cursor: string | undefined): void {
    for (const event of events) {
      const held: HeldEvent = {
        state: eventLifecycle.initial,
        attempt: 0,
        event,
        before: this.cursor,
      };
      this.held.add(held);
      void this.work(held);
      this.cursor = event.cursor ?? this.cursor;
    }
    this.cursor = cursor ?? this.cursor;
  }

  private async work(held: HeldEvent): Promise<void> {
    move(eventLifecycle, held, held.attempt ? "retry" : "handle");
    let work: Promise<void> | null;
    try {
      work = this.handle(held.event);
    } catch (e) {
      this.failed(held, e, { unreadable: true });
      return;
    }
    if (!work) {
      move(eventLifecycle, held, "handled");
      this.held.delete(held);
      return;
    }
    try {
      await work;
      move(eventLifecycle, held, "handled");
      this.release(held);
    } catch (e) {
      this.failed(held, e);
    }
  }

  private failed(
    held: HeldEvent,
    e: unknown,
    { unreadable = false } = {},
  ): void {
    const at = held.event.cursor ?? "?";
    const { attempt } = held;
    this.host.log(
      `event ${at} not handled${attempt ? ` (try ${attempt + 1})` : ""}: ${messageOf(e)}`,
    );
    const last = this.host.stopped || attempt + 1 >= EVENT_TRIES;
    if (refusedForGood(e) || (unreadable && last)) {
      move(eventLifecycle, held, "refused");
      this.host.log(`event ${at} parked: ${messageOf(e)}`);
      this.release(held);
      return;
    }
    // The place stays before it, so the next start tries it again; meanwhile this runner does, a few times and a
    // little later each time, so one refused read is not a message that waits for a restart.
    const r = move(eventLifecycle, held, "failed", { last });
    if (!r.ok || !r.effects.includes("retry-later")) return;
    held.attempt += 1;
    setTimeout(
      () => void this.work(held),
      this.host.retryMs * 2 ** attempt,
    ).unref();
  }

  private release(held: HeldEvent): void {
    this.held.delete(held);
    try {
      this.host.saveState();
    } catch (e) {
      this.host.log(`could not save the feed's place: ${messageOf(e)}`);
    }
  }
}
