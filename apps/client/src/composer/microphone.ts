// src/composer/microphone.ts -- the browser's own microphone, two ways:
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

// The browser's speech recognition (not in the DOM typings): only what is used here.
interface RecognitionAlternative {
  transcript: string;
}
interface RecognitionResult {
  isFinal: boolean;
  [index: number]: RecognitionAlternative | undefined;
}
interface RecognitionEvent {
  resultIndex: number;
  results: ArrayLike<RecognitionResult | undefined>;
}
interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error?: string } | null | undefined) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}
type RecognitionClass = new () => Recognition;

/** The parts of a window the microphone reads: a fake one stands in for it under test. */
export interface VoiceWindow {
  SpeechRecognition?: RecognitionClass;
  webkitSpeechRecognition?: RecognitionClass;
  navigator?: {
    language?: string;
    mediaDevices?: {
      getUserMedia?: (constraints: { audio: boolean }) => Promise<MediaStream>;
    };
  };
  MediaRecorder?: typeof MediaRecorder;
}

function recognitionClass(
  w: VoiceWindow = globalThis,
): RecognitionClass | null {
  return (w && (w.SpeechRecognition || w.webkitSpeechRecognition)) || null;
}
export const canRecord = (w: VoiceWindow = globalThis): boolean =>
  !!(
    w &&
    w.navigator &&
    w.navigator.mediaDevices &&
    w.navigator.mediaDevices.getUserMedia &&
    w.MediaRecorder
  );
export const canDictate = (w: VoiceWindow = globalThis): boolean =>
  !!recognitionClass(w);

const lang = (w: VoiceWindow = globalThis): string =>
  (w.navigator && w.navigator.language) || "en-US";

// What the recognition says when the microphone itself is refused or missing:
// starting over cannot help, so it ends.
const FATAL_RECOGNITION = new Set([
  "not-allowed",
  "service-not-allowed",
  "audio-capture",
  "language-not-supported",
]);
// A recognition that ends sooner than this after it began did nothing; this many
// in a row and the browser is not going to listen (a loop, not a pause).
const QUICK_END_MS = 1000;
const QUICK_ENDS = 3;

// Continuous recognition that survives the browser's own pauses (it ends a
// session on silence): restarted until stopped. onText(final, interim).
// `onEnd(why)` is told once when it ends by itself rather than by stop():
// 'not-allowed' and the like (the microphone is refused), or 'stalled' (it keeps
// ending at once).
function listen(
  onText: (finals: string, interim: string) => void,
  w: VoiceWindow = globalThis,
  onEnd: (why: string) => void = () => {},
): { stop(): string } | null {
  const R = recognitionClass(w);
  if (!R) return null;
  let finals = "";
  let stopped = false;
  let rec: Recognition | null = null;
  let began = 0;
  let quick = 0;
  let lastError = "";
  const giveUp = (why: string) => {
    if (stopped) return;
    stopped = true;
    try {
      rec?.stop();
    } catch {
      /* already stopped */
    }
    onEnd(why);
  };
  const start = () => {
    rec = new R();
    began = Date.now();
    lastError = "";
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = lang(w);
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const heard = (r && r[0] && r[0].transcript) || "";
        if (r && r.isFinal) finals = `${finals} ${heard}`.trim();
        else interim += heard;
      }
      onText(finals, interim.trim());
    };
    rec.onerror = (e) => {
      lastError = (e && e.error) || "error";
      if (FATAL_RECOGNITION.has(lastError)) giveUp(lastError);
    };
    rec.onend = () => {
      if (stopped) return;
      quick = Date.now() - began < QUICK_END_MS ? quick + 1 : 0;
      if (quick >= QUICK_ENDS) return giveUp("stalled");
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
        rec?.stop();
      } catch {
        /* already stopped */
      }
      return finals;
    },
  };
}

/** A finished voice note: the audio and what was said (where the browser can tell). */
export interface VoiceNote {
  blob: Blob;
  type: string;
  duration_ms: number;
  transcript: string;
}

/** What `recordNote` takes: `w` is the window it reads (a fake one under test). */
export interface RecordOptions {
  onTick?: (ms: number, transcript: string) => void;
  onEnd?: (why: string) => void;
  w?: VoiceWindow;
}

/** A voice note being recorded. */
export interface NoteRecording {
  stop(): Promise<VoiceNote>;
  cancel(): void;
}

/**
 * Start a voice note. -> { stop(): Promise<{blob, type, duration_ms, transcript}>, cancel() }
 * onTick(ms, transcript) while it records. Throws when the microphone is refused.
 */
export async function recordNote({
  onTick = () => {},
  onEnd = () => {},
  w = globalThis,
}: RecordOptions = {}): Promise<NoteRecording> {
  const devices = w.navigator && w.navigator.mediaDevices;
  if (!devices || !devices.getUserMedia) throw new Error("no microphone");
  const stream = await devices.getUserMedia({ audio: true });
  // From here the microphone is open: every way out lets it go.
  let tick: ReturnType<typeof setInterval> | undefined;
  let words: { stop(): string } | null = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(tick);
    for (const t of stream.getTracks()) t.stop();
  };
  let rec: MediaRecorder;
  let type = "";
  const parts: Blob[] = [];
  const started = Date.now();
  let transcript = "";
  let interim = "";
  try {
    const Recorder = w.MediaRecorder;
    if (!Recorder) throw new Error("no recorder");
    type =
      ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find(
        (t) => Recorder.isTypeSupported && Recorder.isTypeSupported(t),
      ) || "";
    rec = new Recorder(stream, type ? { mimeType: type } : undefined);
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) parts.push(e.data);
    };
    words = listen((f, i) => {
      transcript = f;
      interim = i;
      onTick(Date.now() - started, `${f} ${i}`.trim());
    }, w);
    tick = setInterval(() => {
      onTick(Date.now() - started, `${transcript} ${interim}`.trim());
      if (Date.now() - started >= NOTE_MAX_MS && rec.state === "recording")
        rec.stop();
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
    onEnd("error");
  };
  return {
    stop() {
      return new Promise<VoiceNote>((resolve) => {
        const finish = () => {
          release();
          const heard = words ? words.stop() : "";
          const mime =
            (rec.mimeType || type || "audio/webm").split(";")[0] ?? "";
          // A last partial phrase still counts.
          const said = `${heard || transcript} ${heard ? "" : interim}`.trim();
          resolve({
            blob: new Blob(parts, { type: mime }),
            type: mime,
            duration_ms: Date.now() - started,
            transcript: said,
          });
        };
        if (rec.state === "inactive") finish();
        else {
          rec.onstop = finish;
          rec.stop();
        }
      });
    },
    cancel() {
      try {
        if (rec.state !== "inactive") rec.stop();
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
export function dictate(
  onText: (finals: string, interim: string) => void,
  w: VoiceWindow = globalThis,
  onEnd: (why: string) => void = () => {},
): { stop(): string } | null {
  return listen(onText, w, onEnd);
}

export const extensionOf = (type: string): string =>
  String(type).includes("mp4")
    ? "m4a"
    : String(type).includes("ogg")
      ? "ogg"
      : "webm";
