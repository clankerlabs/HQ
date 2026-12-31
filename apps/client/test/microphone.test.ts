// test/microphone.test.ts -- the browser's microphone as src/composer/microphone.ts drives it, against a
// fake window: a voice note's stream is let go on every way out (a recorder that will not
// start, one that fails mid-note), and dictation ends when the microphone is refused
// instead of starting over and over.

import test from "node:test";
import assert from "node:assert/strict";

import {
  dictate,
  recordNote,
  type VoiceWindow,
} from "../src/composer/microphone.ts";

interface FakeOptions {
  recorder?: { throwOnNew?: boolean; throwOnStart?: boolean };
  recognition?: { throwOnStart?: boolean };
}

/** A recognition result as the browser hands it over: alternatives, and whether it is final. */
interface FakeResult {
  isFinal: boolean;
  [index: number]: { transcript: string } | undefined;
}

/** What the recognition and recorder handlers of the fakes take. */
interface RecognitionEventFake {
  resultIndex: number;
  results: ArrayLike<FakeResult | undefined>;
}

/** A window with a microphone that the test drives: the fakes stand in for the browser's own classes. */
function fakeWindow({ recorder = {}, recognition = {} }: FakeOptions = {}) {
  const tracks = [
    {
      stopped: 0,
      stop() {
        this.stopped += 1;
      },
    },
  ];
  const recorders: FakeRecorder[] = [];
  const recognitions: FakeRecognition[] = [];

  class FakeRecorder {
    static isTypeSupported() {
      return true;
    }
    state = "inactive";
    mimeType = "audio/webm";
    onstop: (() => void) | null = null;
    onerror: ((e: { error: Error }) => void) | null = null;
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    constructor() {
      if (recorder.throwOnNew) throw new Error("recorder refused");
      recorders.push(this);
    }
    start() {
      if (recorder.throwOnStart) throw new Error("cannot start");
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      if (this.onstop) this.onstop();
    }
    /** The device fails under the note. */
    fail(error: Error) {
      assert.ok(this.onerror, "the recorder has an error handler");
      this.onerror({ error });
    }
  }

  class FakeRecognition {
    continuous = false;
    interimResults = false;
    lang = "";
    running = false;
    onresult: ((e: RecognitionEventFake) => void) | null = null;
    onerror: ((e: { error?: string } | null | undefined) => void) | null = null;
    onend: (() => void) | null = null;
    constructor() {
      recognitions.push(this);
    }
    start() {
      if (recognition.throwOnStart) throw new Error("already started");
      this.running = true;
    }
    stop() {
      this.running = false;
      if (this.onend) this.onend();
    }
    /** The browser reports an error. */
    fail(error: string) {
      assert.ok(this.onerror, "the recognition has an error handler");
      this.onerror({ error });
    }
    /** The browser ends the session. */
    end() {
      assert.ok(this.onend, "the recognition has an end handler");
      this.onend();
    }
    /** The browser hears something. */
    hear(e: RecognitionEventFake) {
      assert.ok(this.onresult, "the recognition has a result handler");
      this.onresult(e);
    }
  }

  // The one place the fakes are taken for the browser's own types (a fixture boundary).
  const mediaStream = { getTracks: () => tracks } as unknown as MediaStream;
  const w: VoiceWindow & {
    tracks: typeof tracks;
    recorders: FakeRecorder[];
    recognitions: FakeRecognition[];
  } = {
    tracks,
    recorders,
    recognitions,
    navigator: {
      language: "en-US",
      mediaDevices: {
        async getUserMedia() {
          return mediaStream;
        },
      },
    },
    MediaRecorder: FakeRecorder as unknown as typeof MediaRecorder,
    SpeechRecognition: FakeRecognition,
  };
  return w;
}

test("a recorder that will not be made lets the microphone go, and says why", async () => {
  const w = fakeWindow({ recorder: { throwOnNew: true } });
  await assert.rejects(() => recordNote({ w }), /recorder refused/);
  assert.equal(w.tracks[0]?.stopped, 1, "the stream is stopped");
});

test("a recorder that will not start lets the microphone go too", async () => {
  const w = fakeWindow({ recorder: { throwOnStart: true } });
  await assert.rejects(() => recordNote({ w }), /cannot start/);
  assert.equal(w.tracks[0]?.stopped, 1);
});

test("a recorder that fails mid-note lets the microphone go and tells the caller once", async () => {
  const w = fakeWindow();
  const ended: string[] = [];
  const handle = await recordNote({ w, onEnd: (why) => ended.push(why) });
  w.recorders[0]?.fail(new Error("lost the device"));
  w.recorders[0]?.fail(new Error("again"));
  assert.deepEqual(ended, ["error"]);
  assert.equal(w.tracks[0]?.stopped, 1);
  handle.cancel();
  assert.equal(w.tracks[0]?.stopped, 1, "letting go again changes nothing");
});

test("a refused microphone ends dictation: it is not started over", () => {
  const w = fakeWindow();
  const ended: string[] = [];
  const handle = dictate(
    () => {},
    w,
    (why) => ended.push(why),
  );
  assert.ok(handle);
  assert.equal(w.recognitions.length, 1);
  w.recognitions[0]?.fail("not-allowed");
  w.recognitions[0]?.end();
  assert.equal(w.recognitions.length, 1, "no second recognition was made");
  assert.deepEqual(ended, ["not-allowed"]);
});

test("the browser ending a session on silence is carried on from", () => {
  const w = fakeWindow();
  const ended: string[] = [];
  dictate(
    () => {},
    w,
    (why) => ended.push(why),
  );
  w.recognitions[0]?.fail("no-speech");
  w.recognitions[0]?.end();
  assert.equal(w.recognitions.length, 2, "started again");
  assert.deepEqual(ended, []);
});

test("a recognition that ends at once, again and again, is given up on", () => {
  const w = fakeWindow();
  const ended: string[] = [];
  dictate(
    () => {},
    w,
    (why) => ended.push(why),
  );
  for (let i = 0; i < 10 && w.recognitions.at(-1)?.onend; i += 1) {
    const last = w.recognitions.at(-1);
    last?.end();
  }
  assert.ok(
    w.recognitions.length <= 5,
    `gave up after a few tries, not ${w.recognitions.length}`,
  );
  assert.deepEqual(ended, ["stalled"]);
});

test("stopping dictation stops it for good, and what was heard comes back", () => {
  const w = fakeWindow();
  const heard: string[][] = [];
  const handle = dictate((f, i) => heard.push([f, i]), w);
  w.recognitions[0]?.hear({
    resultIndex: 0,
    results: [Object.assign([{ transcript: "hello" }], { isFinal: true })],
  });
  assert.ok(handle);
  assert.equal(handle.stop(), "hello");
  assert.equal(w.recognitions.length, 1, "stopping does not start another");
  assert.deepEqual(heard, [["hello", ""]]);
});
