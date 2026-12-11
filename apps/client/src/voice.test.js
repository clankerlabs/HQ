// src/voice.test.js -- the browser's microphone as src/chat/voice.js drives it, against a
// fake window: a voice note's stream is let go on every way out (a recorder that will not
// start, one that fails mid-note), and dictation ends when the microphone is refused
// instead of starting over and over.

import test from 'node:test';
import assert from 'node:assert/strict';

import { dictate, recordNote } from './chat/voice.js';

function fakeWindow({ recorder = {}, recognition = {} } = {}) {
  const tracks = [{ stopped: 0, stop() { this.stopped += 1; } }];
  const w = {
    tracks,
    recorders: [],
    recognitions: [],
    navigator: { language: 'en-US', mediaDevices: { async getUserMedia() { return { getTracks: () => tracks }; } } },
  };
  w.MediaRecorder = class {
    static isTypeSupported() { return true; }
    constructor() {
      if (recorder.throwOnNew) throw new Error('recorder refused');
      this.state = 'inactive';
      this.mimeType = 'audio/webm';
      w.recorders.push(this);
    }
    start() {
      if (recorder.throwOnStart) throw new Error('cannot start');
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      if (this.onstop) this.onstop();
    }
  };
  w.SpeechRecognition = class {
    constructor() {
      w.recognitions.push(this);
    }
    start() {
      if (recognition.throwOnStart) throw new Error('already started');
      this.running = true;
    }
    stop() {
      this.running = false;
      if (this.onend) this.onend();
    }
  };
  return w;
}

test('a recorder that will not be made lets the microphone go, and says why', async () => {
  const w = fakeWindow({ recorder: { throwOnNew: true } });
  await assert.rejects(() => recordNote({ w }), /recorder refused/);
  assert.equal(w.tracks[0].stopped, 1, 'the stream is stopped');
});

test('a recorder that will not start lets the microphone go too', async () => {
  const w = fakeWindow({ recorder: { throwOnStart: true } });
  await assert.rejects(() => recordNote({ w }), /cannot start/);
  assert.equal(w.tracks[0].stopped, 1);
});

test('a recorder that fails mid-note lets the microphone go and tells the caller once', async () => {
  const w = fakeWindow();
  const ended = [];
  const handle = await recordNote({ w, onEnd: (why) => ended.push(why) });
  w.recorders[0].onerror({ error: new Error('lost the device') });
  w.recorders[0].onerror({ error: new Error('again') });
  assert.deepEqual(ended, ['error']);
  assert.equal(w.tracks[0].stopped, 1);
  handle.cancel();
  assert.equal(w.tracks[0].stopped, 1, 'letting go again changes nothing');
});

test('a refused microphone ends dictation: it is not started over', () => {
  const w = fakeWindow();
  const ended = [];
  const handle = dictate(() => {}, w, (why) => ended.push(why));
  assert.ok(handle);
  assert.equal(w.recognitions.length, 1);
  w.recognitions[0].onerror({ error: 'not-allowed' });
  w.recognitions[0].onend();
  assert.equal(w.recognitions.length, 1, 'no second recognition was made');
  assert.deepEqual(ended, ['not-allowed']);
});

test('the browser ending a session on silence is carried on from', () => {
  const w = fakeWindow();
  const ended = [];
  dictate(() => {}, w, (why) => ended.push(why));
  w.recognitions[0].onerror({ error: 'no-speech' });
  w.recognitions[0].onend();
  assert.equal(w.recognitions.length, 2, 'started again');
  assert.deepEqual(ended, []);
});

test('a recognition that ends at once, again and again, is given up on', () => {
  const w = fakeWindow();
  const ended = [];
  dictate(() => {}, w, (why) => ended.push(why));
  for (let i = 0; i < 10 && w.recognitions.at(-1).onend; i += 1) {
    const last = w.recognitions.at(-1);
    last.onend();
  }
  assert.ok(w.recognitions.length <= 5, `gave up after a few tries, not ${w.recognitions.length}`);
  assert.deepEqual(ended, ['stalled']);
});

test('stopping dictation stops it for good, and what was heard comes back', () => {
  const w = fakeWindow();
  const heard = [];
  const handle = dictate((f, i) => heard.push([f, i]), w);
  w.recognitions[0].onresult({ resultIndex: 0, results: [Object.assign([{ transcript: 'hello' }], { isFinal: true })] });
  assert.equal(handle.stop(), 'hello');
  assert.equal(w.recognitions.length, 1, 'stopping does not start another');
  assert.deepEqual(heard, [['hello', '']]);
});
