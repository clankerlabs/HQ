// src/chat/voice.js -- the browser's own microphone, two ways:
//
//   recordNote()  a voice note: MediaRecorder captures the audio (webm/opus,
//                 or mp4 where that is all there is -- iOS Safari) and, where
//                 the browser has speech recognition, the words as they are
//                 said: the transcript is what an agent reads of a note.
//   dictate()     speech to text straight into the composer.
//
// Speech recognition is the browser's (Chrome sends audio to Google, Safari
// to Apple); nothing here sends audio anywhere but the workspace. Neither
// needs a key, and both are absent where the browser lacks them.

const NOTE_MAX_MS = 5 * 60 * 1000;

function recognitionClass(w = globalThis) {
  return (w && (w.SpeechRecognition || w.webkitSpeechRecognition)) || null;
}
export const canRecord = (w = globalThis) => !!(w && w.navigator && w.navigator.mediaDevices && w.navigator.mediaDevices.getUserMedia && w.MediaRecorder);
export const canDictate = (w = globalThis) => !!recognitionClass(w);

const lang = (w = globalThis) => (w.navigator && w.navigator.language) || 'en-US';

// What the recognition says when the microphone itself is refused or missing:
// starting over cannot help, so it ends.
const FATAL_RECOGNITION = new Set(['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported']);
// A recognition that ends sooner than this after it began did nothing; this many
// in a row and the browser is not going to listen (a loop, not a pause).
const QUICK_END_MS = 1000;
const QUICK_ENDS = 3;

// Continuous recognition that survives the browser's own pauses (it ends a
// session on silence): restarted until stopped. onText(final, interim).
// `onEnd(why)` is told once when it ends by itself rather than by stop():
// 'not-allowed' and the like (the microphone is refused), or 'stalled' (it keeps
// ending at once).
function listen(onText, w = globalThis, onEnd = () => {}) {
  const R = recognitionClass(w);
  if (!R) return null;
  let finals = '';
  let stopped = false;
  let rec = null;
  let began = 0;
  let quick = 0;
  let lastError = '';
  const giveUp = (why) => {
    if (stopped) return;
    stopped = true;
    try {
      rec && rec.stop();
    } catch {
      /* already stopped */
    }
    onEnd(why);
  };
  const start = () => {
    rec = new R();
    began = Date.now();
    lastError = '';
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = lang(w);
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finals = `${finals} ${r[0].transcript}`.trim();
        else interim += r[0].transcript;
      }
      onText(finals, interim.trim());
    };
    rec.onerror = (e) => {
      lastError = (e && e.error) || 'error';
      if (FATAL_RECOGNITION.has(lastError)) giveUp(lastError);
    };
    rec.onend = () => {
      if (stopped) return;
      quick = Date.now() - began < QUICK_END_MS ? quick + 1 : 0;
      if (quick >= QUICK_ENDS) return giveUp('stalled');
      try {
        start();
      } catch {
        /* the browser will not restart: what was heard stands */
      }
      return undefined;
    };
    rec.start();
  };
  try {
    start();
  } catch {
    return null;
  }
  return {
    stop() {
      stopped = true;
      try {
        rec && rec.stop();
      } catch {
        /* already stopped */
      }
      return finals;
    },
  };
}

/**
 * Start a voice note. -> { stop(): Promise<{blob, type, duration_ms, transcript}>, cancel() }
 * onTick(ms, transcript) while it records. Throws when the microphone is refused.
 */
export async function recordNote({ onTick = () => {}, onEnd = () => {}, w = globalThis } = {}) {
  const stream = await w.navigator.mediaDevices.getUserMedia({ audio: true });
  // From here the microphone is open: every way out lets it go.
  let tick = null;
  let words = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(tick);
    for (const t of stream.getTracks()) t.stop();
  };
  let rec;
  let type = '';
  const parts = [];
  const started = Date.now();
  let transcript = '';
  let interim = '';
  try {
    type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((t) => w.MediaRecorder.isTypeSupported && w.MediaRecorder.isTypeSupported(t)) || '';
    rec = new w.MediaRecorder(stream, type ? { mimeType: type } : undefined);
    rec.ondataavailable = (e) => e.data && e.data.size && parts.push(e.data);
    words = listen((f, i) => {
      transcript = f;
      interim = i;
      onTick(Date.now() - started, `${f} ${i}`.trim());
    }, w);
    tick = setInterval(() => {
      onTick(Date.now() - started, `${transcript} ${interim}`.trim());
      if (Date.now() - started >= NOTE_MAX_MS && rec.state === 'recording') rec.stop();
    }, 250);
    rec.start(250);
  } catch (e) {
    if (words) words.stop();
    release();
    throw e;
  }
  // The recorder failing under a note (the device went away) ends it: let go, say so once.
  let lost = false;
  rec.onerror = () => {
    if (lost || released) return;
    lost = true;
    if (words) words.stop();
    release();
    onEnd('error');
  };
  return {
    stop() {
      return new Promise((resolve) => {
        const finish = () => {
          release();
          const heard = words ? words.stop() : '';
          const mime = (rec.mimeType || type || 'audio/webm').split(';')[0];
          // A last partial phrase still counts.
          const said = `${heard || transcript} ${heard ? '' : interim}`.trim();
          resolve({ blob: new Blob(parts, { type: mime }), type: mime, duration_ms: Date.now() - started, transcript: said });
        };
        if (rec.state === 'inactive') finish();
        else {
          rec.onstop = finish;
          rec.stop();
        }
      });
    },
    cancel() {
      try {
        if (rec.state !== 'inactive') rec.stop();
      } catch {
        /* already stopped */
      }
      if (words) words.stop();
      release();
    },
  };
}

/**
 * Dictation: onText(final, interim) as it is heard. -> { stop() } or null.
 * `onEnd(why)` when it ends by itself (the microphone refused, or it keeps stalling).
 */
export function dictate(onText, w = globalThis, onEnd = () => {}) {
  return listen(onText, w, onEnd);
}

export const extensionOf = (type) => (String(type).includes('mp4') ? 'm4a' : String(type).includes('ogg') ? 'ogg' : 'webm');
