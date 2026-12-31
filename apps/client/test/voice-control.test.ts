// test/voice-control.test.ts -- the voice note recorder and dictation as the composer drives
// them, against a fake microphone: one recording at a time, the
// stream let go on EVERY way out (a late answer to the permission prompt included), and
// dictation that belongs to one composer and ends when the microphone is refused.

import test from "node:test";
import assert from "node:assert/strict";

import {
  createDictation,
  createRecorder,
  type DictateFn,
  type DictationHandle,
  type RecorderControl,
  type RecordCallbacks,
  type RecordingHandle,
} from "../src/composer/voice-control.ts";
import { deferred } from "../../../packages/common/src/testing/index.ts";

/** What a finished note is made of, as the fake microphone hands it over. */
interface FakeNote {
  blob: { size: number };
  type: string;
  duration_ms: number;
  transcript: string;
}

/** An open recording of the fake microphone, with what the test counts of it. */
interface FakeHandle extends RecordingHandle<FakeNote> {
  opts: RecordCallbacks;
  cancelled: number;
  stopped: number;
}

// A microphone whose permission prompt the test answers by hand.
function fakeMic() {
  const handles: FakeHandle[] = [];
  const pending: { grant(): void; refuse(e?: Error): void }[] = [];
  const mic = {
    asked: 0,
    record: (opts: RecordCallbacks) =>
      new Promise<FakeHandle>((resolve, reject) => {
        mic.asked += 1;
        const handle: FakeHandle = {
          opts,
          cancelled: 0,
          stopped: 0,
          cancel() {
            this.cancelled += 1;
          },
          async stop() {
            this.stopped += 1;
            return {
              blob: { size: 3 },
              type: "audio/webm",
              duration_ms: 1200,
              transcript: "hello",
            };
          },
        };
        handles.push(handle);
        pending.push({
          grant: () => resolve(handle),
          refuse: (e) => reject(e || new Error("refused")),
        });
      }),
    /** The person allows the n-th prompt. */
    grant(n = 0) {
      const p = pending[n];
      assert.ok(p, `prompt ${n}`);
      p.grant();
    },
    /** The person refuses the n-th prompt. */
    refuse(n = 0, e?: Error) {
      const p = pending[n];
      assert.ok(p, `prompt ${n}`);
      p.refuse(e);
    },
    /** The n-th recording the microphone opened. */
    handle(n = 0): FakeHandle {
      const h = handles[n];
      assert.ok(h, `recording ${n}`);
      return h;
    },
  };
  return mic;
}

test("a tap starts a recording once; finishing it hands back the note and lets go of the microphone", async () => {
  const mic = fakeMic();
  const r = createRecorder({ record: mic.record });
  const started = r.start();
  assert.equal(r.state, "requesting");
  mic.grant(0);
  assert.equal(await started, true);
  assert.equal(r.state, "recording");
  const note = await r.finish();
  assert.ok(note);
  assert.equal(note.transcript, "hello");
  assert.equal(mic.handle(0).stopped, 1);
  assert.equal(r.state, "idle");
});

test("a second tap while the browser is still asking is not a second stream", async () => {
  const mic = fakeMic();
  const r = createRecorder({ record: mic.record });
  const first = r.start();
  assert.equal(await r.start(), false, "refused");
  assert.equal(mic.asked, 1, "the microphone was asked for once");
  mic.grant(0);
  await first;
  assert.equal(await r.start(), false, "and not while recording either");
  assert.equal(mic.asked, 1);
});

test("leaving the composer while the prompt is open: the stream that arrives late is stopped on arrival", async () => {
  const mic = fakeMic();
  const changes: string[] = [];
  const r: RecorderControl<FakeNote> = createRecorder({
    record: mic.record,
    onChange: () => changes.push(r.state),
  });
  const started = r.start();
  r.teardown();
  assert.equal(r.state, "idle");
  mic.grant(0); // the person allows it after the composer is gone
  assert.equal(await started, false);
  assert.equal(mic.handle(0).cancelled, 1, "the late stream is let go");
  assert.equal(r.state, "idle", "and nothing resurrects the recording");
  assert.ok(!changes.slice(changes.indexOf("idle")).includes("recording"));
});

test("a channel change (cancel) during the prompt abandons it too, and a new start is its own request", async () => {
  const mic = fakeMic();
  const r = createRecorder({ record: mic.record });
  const first = r.start();
  r.cancel();
  const second = r.start();
  mic.grant(0); // the abandoned request answers late
  assert.equal(await first, false);
  assert.equal(mic.handle(0).cancelled, 1);
  mic.grant(1);
  assert.equal(await second, true);
  assert.equal(r.state, "recording");
  assert.equal(mic.handle(1).cancelled, 0);
});

test("a refused microphone says so once and the recorder is ready again", async () => {
  const mic = fakeMic();
  const said: string[] = [];
  const r = createRecorder({
    record: mic.record,
    onRefused: (e) => said.push(e instanceof Error ? e.message : String(e)),
  });
  const started = r.start();
  mic.refuse(0, new Error("denied"));
  assert.equal(await started, false);
  assert.deepEqual(said, ["denied"]);
  assert.equal(r.state, "idle");
  const again = r.start();
  mic.grant(1);
  assert.equal(await again, true);
});

test("leaving the composer while recording cancels the note and lets the microphone go", async () => {
  const mic = fakeMic();
  const r = createRecorder({ record: mic.record });
  const started = r.start();
  mic.grant(0);
  await started;
  r.teardown();
  assert.equal(mic.handle(0).cancelled, 1);
  assert.equal(r.state, "idle");
  assert.equal(await r.finish(), null, "nothing left to finish");
});

test("the microphone going away under a note ends it and tells the person", async () => {
  const mic = fakeMic();
  let lost = 0;
  const r = createRecorder({ record: mic.record, onLost: () => (lost += 1) });
  const started = r.start();
  mic.grant(0);
  await started;
  mic.handle(0).opts.onEnd("error");
  assert.equal(r.state, "idle");
  assert.equal(lost, 1);
  assert.equal(await r.finish(), null);
});

test("a note that cannot be saved ends the recording and says so; the person can try again", async () => {
  const mic = fakeMic();
  let failed = 0;
  const r = createRecorder({
    record: mic.record,
    onFailed: () => (failed += 1),
  });
  const started = r.start();
  mic.grant(0);
  await started;
  mic.handle(0).stop = async () => {
    throw new Error("no bytes");
  };
  assert.equal(await r.finish(), null);
  assert.equal(failed, 1);
  assert.equal(r.state, "idle");
});

test("leaving while the note is being saved discards it instead of adding it to a composer that is gone", async () => {
  const mic = fakeMic();
  const r = createRecorder({ record: mic.record });
  const started = r.start();
  mic.grant(0);
  await started;
  const gate = deferred<FakeNote>();
  mic.handle(0).stop = () => gate.promise;
  const finishing = r.finish();
  assert.equal(r.state, "saving");
  r.teardown();
  gate.resolve({
    blob: { size: 1 },
    type: "audio/webm",
    duration_ms: 1,
    transcript: "",
  });
  assert.equal(await finishing, null);
  assert.equal(r.state, "idle");
});

test("the ticks of a note reach the screen: time and the words so far", async () => {
  const mic = fakeMic();
  const r = createRecorder({ record: mic.record });
  const started = r.start();
  mic.grant(0);
  await started;
  mic.handle(0).opts.onTick(1500, "hello wor");
  assert.deepEqual(r.snapshot(), {
    state: "recording",
    ms: 1500,
    words: "hello wor",
  });
  r.cancel();
  assert.deepEqual(r.snapshot(), { state: "idle", ms: 0, words: "" });
});

// ---- dictation ---------------------------------------------------------------

/** A recognition of the fake browser, with what the test counts of it. */
interface FakeDictation extends DictationHandle {
  onText: (heard: string, interim: string) => void;
  onEnd: () => void;
  stopped: number;
}

function fakeRecognition() {
  const handles: FakeDictation[] = [];
  const rec = {
    started: 0,
    dictate: ((onText, _w, onEnd) => {
      rec.started += 1;
      const handle: FakeDictation = {
        onText,
        onEnd,
        stopped: 0,
        stop() {
          this.stopped += 1;
        },
      };
      handles.push(handle);
      return handle;
    }) satisfies DictateFn,
    /** The n-th recognition started. */
    handle(n = 0): FakeDictation {
      const h = handles[n];
      assert.ok(h, `recognition ${n}`);
      return h;
    },
  };
  return rec;
}

test("dictation types into the composer it began in, and stops with it", () => {
  const rec = fakeRecognition();
  const got: string[][] = [];
  const d = createDictation({ dictate: rec.dictate });
  assert.equal(
    d.start({ key: "a:team:", onText: (h, i) => got.push([h, i]) }),
    true,
  );
  rec.handle(0).onText("hello", "wor");
  assert.deepEqual(got, [["hello", "wor"]]);
  d.stop();
  assert.equal(rec.handle(0).stopped, 1);
  assert.equal(d.state, "off");
});

test("the composer showing another channel ends dictation: no words land in the wrong one", () => {
  const rec = fakeRecognition();
  const got: string[] = [];
  const d = createDictation({ dictate: rec.dictate });
  d.start({ key: "a:team:", onText: (h) => got.push(h) });
  d.rekey("a:ops:");
  assert.equal(d.state, "off");
  assert.equal(rec.handle(0).stopped, 1);
  rec.handle(0).onText("late words", ""); // the browser still delivers one more result
  assert.equal(got.length, 0, "dropped");
  // The same key is not a change.
  d.start({ key: "a:ops:", onText: (h) => got.push(h) });
  d.rekey("a:ops:");
  assert.equal(d.state, "listening");
});

test("a refused microphone ends dictation and says so once; it does not start over", () => {
  const rec = fakeRecognition();
  let refused = 0;
  const d = createDictation({
    dictate: rec.dictate,
    onRefused: () => (refused += 1),
  });
  d.start({ key: "k", onText: () => {} });
  rec.handle(0).onEnd();
  assert.equal(d.state, "off");
  assert.equal(refused, 1);
  rec.handle(0).onEnd();
  assert.equal(refused, 1, "said once");
  assert.equal(rec.started, 1, "no second recognition");
});

test("a browser with no recognition says so and stays off; one dictation at a time", () => {
  const none = createDictation({ dictate: () => null, onRefused: () => {} });
  assert.equal(none.start({ key: "k", onText: () => {} }), false);
  assert.equal(none.state, "off");
  const rec = fakeRecognition();
  const d = createDictation({ dictate: rec.dictate });
  d.start({ key: "k", onText: () => {} });
  assert.equal(d.start({ key: "k", onText: () => {} }), false);
  assert.equal(rec.started, 1);
  d.teardown();
  assert.equal(rec.handle(0).stopped, 1);
});
