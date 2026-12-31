// The places of a runner: how many turns work at once, and who is next in line.
import { move } from "../board/move.ts";
import { placeLifecycle } from "./place-lifecycle.ts";

type PlaceState = (typeof placeLifecycle)["initial"];
type PlaceEvent = (typeof placeLifecycle)["events"][number];

/** One turn's place (agent/place-lifecycle.ts). */
export class Place {
  state: PlaceState = placeLifecycle.initial;
  private readonly places: Places;
  /** Ends the wait of whoever called `resume`. */
  private leaveLine: () => void = () => {};

  constructor(places: Places) {
    this.places = places;
  }

  private step(event: PlaceEvent): readonly string[] {
    const r = move(placeLifecycle, this, event);
    return r.ok ? r.effects : [];
  }

  /** The turn waits for an answer: others work meanwhile. */
  wait(): void {
    this.perform(this.step("wait"));
  }

  /** The answer has come. Ends when the turn has a place again, or needs none: it asked something else, or is over. */
  resume(): Promise<void> {
    if (!this.step("resume").includes("join-line")) return Promise.resolve();
    return new Promise((resolve) => {
      this.leaveLine = resolve;
      this.places.join(this);
    });
  }

  /** The turn is over. */
  end(): void {
    this.perform(this.step("end"));
  }

  /** Its turn in line has come. */
  grant(): void {
    this.step("granted");
    this.leaveLine();
  }

  private perform(effects: readonly string[]): void {
    if (effects.includes("free-place")) this.places.free();
    if (effects.includes("leave-line")) {
      this.places.leave(this);
      this.leaveLine();
    }
  }
}

export class Places {
  /** How many are taken. */
  taken = 0;
  private line: Place[] = [];
  private readonly max: number;
  private readonly onFree: () => void;

  /** `onFree` is called when a place is free and nobody stands in line for it. */
  constructor(max: number, onFree: () => void) {
    this.max = max;
    this.onFree = onFree;
  }

  /** A place for a new turn, or null when every one is taken. */
  take(): Place | null {
    if (this.taken >= this.max) return null;
    this.taken += 1;
    return new Place(this);
  }

  join(place: Place): void {
    this.line.push(place);
    this.serve();
  }

  leave(place: Place): void {
    this.line = this.line.filter((p) => p !== place);
  }

  free(): void {
    this.taken -= 1;
    this.serve();
    if (this.taken < this.max) this.onFree();
  }

  private serve(): void {
    while (this.line.length && this.taken < this.max) {
      this.taken += 1;
      this.line.shift()!.grant();
    }
  }
}
