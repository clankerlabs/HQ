// src/composer/voice-control.ts -- the composer's microphone, driven by two lifecycles
// (recorder-lifecycle.ts, dictation-lifecycle.ts). Plain TypeScript: the microphone itself is
// injected (src/composer/microphone.ts `recordNote` and `dictate`), so `node --test` drives it
// (voice-control.test.ts) with a fake one.
//
// What it guarantees, so the composer need not:
//  - one recording at a time; a tap while the browser asks, records or saves is refused;
//  - the stream is let go on EVERY way out: finishing, cancelling, the composer
//    leaving (`teardown`), the channel changing, the device going away, a recorder
//    that fails, and the person answering the permission prompt AFTER the composer
//    was gone (the stream that arrives late is stopped on arrival);
//  - dictation belongs to one composer (its key: person, board, channel, thread): a
//    change of key ends it, words that arrive after are dropped, and a refused
//    microphone ends it once instead of starting over.

import { transition } from "@clankerlabs/common/core/lifecycle";
import { recorder, type RecorderState } from "./recorder-lifecycle.ts";
import { dictation } from "./dictation-lifecycle.ts";

type DictationState = (typeof dictation.stateNames)[number];

/** An open microphone recording: `stop` collects the note, `cancel` lets the stream go. */
export interface RecordingHandle<Note> {
  stop(): Promise<Note>;
  cancel(): void;
}

/** What the recorder is told while a note is made. */
export interface RecordCallbacks {
  /** The time recorded so far (milliseconds) and the words heard so far. */
  onTick(ms: number, words: string): void;
  /** The device went away under the note (`why` says how, when the microphone knows). */
  onEnd(why?: string): void;
}

/** Asks for the microphone (the person may take any time to answer). */
type RecordFn<Note> = (
  callbacks: RecordCallbacks,
) => Promise<RecordingHandle<Note>>;

/** What `createRecorder` takes. */
export interface RecorderOptions<Note> {
  record: RecordFn<Note>;
  onChange?: () => void;
  onRefused?: (error: unknown) => void;
  onLost?: () => void;
  onFailed?: (error: unknown) => void;
}

/** What the screen reads of the recorder. */
interface RecorderSnapshot {
  state: RecorderState;
  ms: number;
  words: string;
}

/** The composer's voice note recorder. */
export interface RecorderControl<Note> {
  readonly state: RecorderState;
  snapshot(): RecorderSnapshot;
  start(): Promise<boolean>;
  finish(): Promise<Note | null>;
  cancel(): boolean;
  teardown(): void;
}

/**
 * `record({onTick, onEnd})` -> Promise<{stop(): Promise<note>, cancel()}> (chat/voice.ts `recordNote`).
 * `onChange()` after any change of what the screen shows; `onRefused(error)` when the
 * browser would not give the microphone; `onLost()` when it went away under a note;
 * `onFailed(error)` when a finished note could not be collected.
 */
export function createRecorder<Note = unknown>({
  record,
  onChange = () => {},
  onRefused = () => {},
  onLost = () => {},
  onFailed = () => {},
}: RecorderOptions<Note>): RecorderControl<Note> {
  let state: RecorderState = recorder.initial;
  let handle: RecordingHandle<Note> | null = null;
  let ms = 0;
  let words = "";
  // Counts the recordings begun and abandoned: an answer that belongs to an earlier one is let go.
  let epoch = 0;

  const move = (event: string) => {
    const r = transition(recorder, state, event);
    if (!r.ok) return null;
    state = r.state;
    return r;
  };
  const reset = () => {
    handle = null;
    ms = 0;
    words = "";
  };

  const api: RecorderControl<Note> = {
    get state() {
      return state;
    },
    snapshot: () => ({ state, ms, words }),

    /** Ask for the microphone and begin. -> true when a note is being recorded, false when refused, abandoned or not allowed now. */
    async start() {
      if (!move("start")) return false;
      epoch += 1;
      const mine = epoch;
      onChange();
      let h: RecordingHandle<Note>;
      try {
        h = await record({
          onTick: (t: number, said: string) => {
            if (mine !== epoch || state !== "recording") return;
            ms = t;
            words = said;
            onChange();
          },
          onEnd: () => {
            if (mine !== epoch || state !== "recording") return;
            move("lost");
            epoch += 1;
            reset();
            onChange();
            onLost();
          },
        });
      } catch (e) {
        if (mine === epoch && state === "requesting") {
          move("refused");
          onChange();
          onRefused(e);
        }
        return false;
      }
      if (mine !== epoch || state !== "requesting") {
        // The composer left (or the person gave up) before the browser answered: let it go.
        try {
          h.cancel();
        } catch {
          /* already let go */
        }
        return false;
      }
      move("granted");
      handle = h;
      onChange();
      return true;
    },

    /** End the note and collect it. -> the note, or null (nothing recording, the composer left, or it failed). */
    async finish() {
      if (!move("finish")) return null;
      const mine = epoch;
      const h = handle;
      onChange();
      let note: Note;
      try {
        // A note in `saving` always has its handle; a missing one is a failed save, as it always was.
        if (!h) throw new TypeError("no recording is open");
        note = await h.stop();
      } catch (e) {
        if (mine === epoch && state === "saving") {
          move("failed");
          reset();
          onChange();
          onFailed(e);
        }
        return null;
      }
      if (mine !== epoch || state !== "saving") return null; // torn down while saving: discarded
      move("saved");
      reset();
      onChange();
      return note;
    },

    /** Throw the note away (the person's own cancel). */
    cancel() {
      const open = handle;
      const r = move("cancel");
      if (!r) return false;
      epoch += 1;
      reset();
      if (open) {
        try {
          open.cancel();
        } catch {
          /* already let go */
        }
      }
      onChange();
      return true;
    },

    /** The composer is leaving or showing another place: let everything go, whatever the state. */
    teardown() {
      const open = handle;
      const r = move("teardown");
      if (!r) return;
      if (r.effects.length) epoch += 1;
      reset();
      if (open) {
        try {
          open.cancel();
        } catch {
          /* already let go */
        }
      }
      if (r.effects.length) onChange();
    },
  };
  return api;
}

/** A running dictation: `stop` ends the recognition. */
export interface DictationHandle {
  stop(): void;
}

/** Starts the browser's recognition, or answers null when there is none (chat/voice.ts `dictate`). */
export type DictateFn = (
  onText: (heard: string, interim: string) => void,
  w: undefined,
  onEnd: () => void,
) => DictationHandle | null;

/** What `createDictation` takes. */
export interface DictationOptions {
  dictate: DictateFn;
  onChange?: () => void;
  onRefused?: () => void;
}

/** The composer's dictation. */
export interface DictationControl {
  readonly state: DictationState;
  readonly key: string | null;
  start(opts: {
    key: string;
    onText: (heard: string, interim: string) => void;
  }): boolean;
  stop(): boolean;
  rekey(k: string): boolean;
  teardown(): void;
}

/**
 * `dictate(onText, window, onEnd)` -> {stop()} or null (chat/voice.ts `dictate`).
 * `onRefused()` once when the microphone is refused or the recognition keeps stalling.
 */
export function createDictation({
  dictate,
  onChange = () => {},
  onRefused = () => {},
}: DictationOptions): DictationControl {
  let state: DictationState = dictation.initial;
  let key: string | null = null;
  let handle: DictationHandle | null = null;
  let epoch = 0;

  const move = (event: string) => {
    const r = transition(dictation, state, event);
    if (!r.ok) return null;
    state = r.state;
    return r;
  };
  const stopHandle = () => {
    const h = handle;
    handle = null;
    key = null;
    epoch += 1;
    if (h) {
      try {
        h.stop();
      } catch {
        /* already stopped */
      }
    }
  };

  return {
    get state() {
      return state;
    },
    get key() {
      return key;
    },

    /** Start typing what is heard into the composer `key`. `onText(heard, interim)` is called only while it still is. -> false when it could not start. */
    start({
      key: k,
      onText,
    }: {
      key: string;
      onText: (heard: string, interim: string) => void;
    }): boolean {
      if (state !== "off") return false;
      epoch += 1;
      const mine = epoch;
      const h = dictate(
        (heard: string, interim: string) => {
          if (mine !== epoch || state !== "listening") return;
          onText(heard, interim);
        },
        undefined,
        () => {
          if (mine !== epoch || state !== "listening") return;
          move("denied");
          stopHandle();
          onChange();
          onRefused();
        },
      );
      if (!h) {
        onRefused();
        return false;
      }
      move("start");
      handle = h;
      key = k;
      onChange();
      return true;
    },

    stop(): boolean {
      if (!move("stop")) return false;
      stopHandle();
      onChange();
      return true;
    },

    /** The composer now shows `k`: a different one ends dictation. */
    rekey(k: string): boolean {
      if (state !== "listening" || k === key) return false;
      move("rekey");
      stopHandle();
      onChange();
      return true;
    },

    teardown(): void {
      const r = move("teardown");
      if (!r) return;
      if (r.effects.length) {
        stopHandle();
        onChange();
      }
    },
  };
}
