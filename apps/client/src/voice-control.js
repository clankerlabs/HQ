// src/voice-control.js -- the composer's microphone, driven by two machines
// (recorder.machine.js, dictation.machine.js). Plain JavaScript: the microphone itself is
// injected (src/chat/voice.js `recordNote` and `dictate`), so `node --test` drives it
// (voice-control.test.js) with a fake one.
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

import { step } from '@clankerlabs/common/core/machine';
import { recorder } from './recorder.machine.js';
import { dictation } from './dictation.machine.js';

/**
 * `record({onTick, onEnd})` -> Promise<{stop(): Promise<note>, cancel()}> (chat/voice.js `recordNote`).
 * `onChange()` after any change of what the screen shows; `onRefused(error)` when the
 * browser would not give the microphone; `onLost()` when it went away under a note;
 * `onFailed(error)` when a finished note could not be collected.
 */
export function createRecorder({ record, onChange = () => {}, onRefused = () => {}, onLost = () => {}, onFailed = () => {} }) {
  let state = recorder.initial;
  let handle = null;
  let ms = 0;
  let words = '';
  // Counts the recordings begun and abandoned: an answer that belongs to an earlier one is let go.
  let epoch = 0;

  const move = (event) => {
    const r = step(recorder, state, event);
    if (!r.ok) return null;
    state = r.state;
    return r;
  };
  const reset = () => {
    handle = null;
    ms = 0;
    words = '';
  };

  const api = {
    get state() {
      return state;
    },
    snapshot: () => ({ state, ms, words }),

    /** Ask for the microphone and begin. -> true when a note is being recorded, false when refused, abandoned or not allowed now. */
    async start() {
      if (!move('start')) return false;
      epoch += 1;
      const mine = epoch;
      onChange();
      let h;
      try {
        h = await record({
          onTick: (t, said) => {
            if (mine !== epoch || state !== 'recording') return;
            ms = t;
            words = said;
            onChange();
          },
          onEnd: () => {
            if (mine !== epoch || state !== 'recording') return;
            move('lost');
            epoch += 1;
            reset();
            onChange();
            onLost();
          },
        });
      } catch (e) {
        if (mine === epoch && state === 'requesting') {
          move('refused');
          onChange();
          onRefused(e);
        }
        return false;
      }
      if (mine !== epoch || state !== 'requesting') {
        // The composer left (or the person gave up) before the browser answered: let it go.
        try {
          h.cancel();
        } catch {
          /* already let go */
        }
        return false;
      }
      move('granted');
      handle = h;
      onChange();
      return true;
    },

    /** End the note and collect it. -> the note, or null (nothing recording, the composer left, or it failed). */
    async finish() {
      if (!move('finish')) return null;
      const mine = epoch;
      const h = handle;
      onChange();
      let note;
      try {
        note = await h.stop();
      } catch (e) {
        if (mine === epoch && state === 'saving') {
          move('failed');
          reset();
          onChange();
          onFailed(e);
        }
        return null;
      }
      if (mine !== epoch || state !== 'saving') return null; // torn down while saving: discarded
      move('saved');
      reset();
      onChange();
      return note;
    },

    /** Throw the note away (the person's own cancel). */
    cancel() {
      const open = handle;
      const r = move('cancel');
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
      const r = move('teardown');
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

/**
 * `dictate(onText, window, onEnd)` -> {stop()} or null (chat/voice.js `dictate`).
 * `onRefused()` once when the microphone is refused or the recognition keeps stalling.
 */
export function createDictation({ dictate, onChange = () => {}, onRefused = () => {} }) {
  let state = dictation.initial;
  let key = null;
  let handle = null;
  let epoch = 0;

  const move = (event) => {
    const r = step(dictation, state, event);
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
    start({ key: k, onText }) {
      if (state !== 'off') return false;
      epoch += 1;
      const mine = epoch;
      const h = dictate(
        (heard, interim) => {
          if (mine !== epoch || state !== 'listening') return;
          onText(heard, interim);
        },
        undefined,
        () => {
          if (mine !== epoch || state !== 'listening') return;
          move('denied');
          stopHandle();
          onChange();
          onRefused();
        },
      );
      if (!h) {
        onRefused();
        return false;
      }
      move('start');
      handle = h;
      key = k;
      onChange();
      return true;
    },

    stop() {
      if (!move('stop')) return false;
      stopHandle();
      onChange();
      return true;
    },

    /** The composer now shows `k`: a different one ends dictation. */
    rekey(k) {
      if (state !== 'listening' || k === key) return false;
      move('rekey');
      stopHandle();
      onChange();
      return true;
    },

    teardown() {
      const r = move('teardown');
      if (!r) return;
      if (r.effects.length) {
        stopHandle();
        onChange();
      }
    },
  };
}
