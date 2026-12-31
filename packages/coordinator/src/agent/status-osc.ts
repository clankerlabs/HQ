// What a chat agent is doing, told to the terminal it runs in: the Program Status Protocol
// (OSC 7501, revision 0.4). One report is one escape sequence,
//
//   ESC ] 7501 ; state=working:id=<label>/<thread>:app=claude-code:msg=<base64> ESC \
//
// and a terminal that reads it keeps one record per id. This file is the whole of it: the grammar
// and its limits, which state of a run is which state of the protocol (STATUS, data), the emitter
// that keeps the current records, and how the bytes reach a terminal through tmux.
//
// The rules it keeps:
//   - Every report carries `state`, `id` and `app`. A report replaces its record completely, so a
//     key left out would be gone from the record.
//   - The id is the agent's label, then one segment for the thread. Several agents of one pod
//     write into one terminal when tmux passes their reports on, so no report goes without an id
//     and a clear always names the agent's own label: it removes that agent's records and no other's.
//   - `msg` is one of the fixed sentences below. Nothing a model wrote, no sign-in code, no
//     permission's content and no file content can be in it. It is still cleaned and cut like any
//     text, so the function is safe for whatever it is handed.
//   - A value that does not fit the grammar is never written: a label or a thread key outside it
//     becomes a short hash, and a report that would break a limit is not sent at all.
//
// The grammar and the limits are restated in tests/standards/osc7501/, and a strict parser written
// from them reads everything this file can write (packages/coordinator/test/status-osc.test.ts).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as FS,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { ReadStream } from "node:tty";
import { fieldOf } from "../client/errors.ts";

const ESC = "\x1b";
const OSC = `${ESC}]7501;`;
const ST = `${ESC}\\`;

/** The specification's hard caps, in bytes. A report past one is discarded whole by a terminal. */
export const LIMITS = Object.freeze({
  sequence: 4096,
  key: 16,
  msg: 2048,
  msgEncoded: 2732,
  title: 192,
  titleEncoded: 256,
  app: 32,
  id: 128,
  segment: 32,
  depth: 8,
});
/** What a thread's record says: the state, its kind while `blocked`, and one fixed sentence. */
export interface StatusEntry {
  readonly state: ReportState;
  readonly kind?: "permission" | "question" | "auth";
  readonly msg?: string;
}
type ReportState = "idle" | "working" | "done" | "blocked" | "error";
export const STATES: readonly ReportState[] = Object.freeze([
  "idle",
  "working",
  "done",
  "blocked",
  "error",
]);
export const KINDS: readonly NonNullable<StatusEntry["kind"]>[] = Object.freeze(
  ["permission", "question", "auth"],
);
const SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;

/** The `app` of each coding agent: a stable name for the program, not a label. */
export const APPS = Object.freeze({
  claude: "claude-code",
  codex: "codex",
  antigravity: "antigravity",
});
const APP_FALLBACK = "coordinator";

// ---- text ------------------------------------------------------------------------------------

// C0, DEL and C1: the characters a report's text must not hold, and the ones an escape sequence is
// made of. A line break or a tab between words becomes a space, so the words do not run together.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
// Characters that show nothing and change what a reader sees: direction marks and overrides,
// zero-width characters, the byte order mark and the tag block.
const HIDDEN: readonly (readonly [from: number, to?: number])[] = [
  [0xad],
  [0x61c],
  [0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff],
  [0xe0000, 0xe007f],
];
const INVISIBLE = new RegExp(
  `[${HIDDEN.map(([a, b]) => String.fromCodePoint(a) + (b ? `-${String.fromCodePoint(b)}` : "")).join("")}]`,
  "gu",
);

/**
 * Text with no control character in it, so it cannot write an escape sequence to a terminal.
 * `lines: true` keeps line breaks (a log of several lines); otherwise the text is one line.
 */
export function stripControls(
  text: unknown,
  { lines = false }: { lines?: boolean } = {},
): string {
  const s = String(text ?? "").toWellFormed();
  if (lines)
    return (
      s
        .replace(/\r\n?/g, "\n")
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, (c) =>
          c === "\t" ? " " : "",
        )
    );
  return s.replace(/[\t\n\r]+/g, " ").replace(CONTROLS, "");
}

/** Text with its hidden and direction-changing characters removed: what is shown is what is there. */
export function stripInvisible(text: unknown): string {
  return String(text ?? "")
    .toWellFormed()
    .replace(INVISIBLE, "");
}

/** `text` cut to at most `maxBytes` of UTF-8, never inside a character. */
export function cutUtf8(text: unknown, maxBytes: number): string {
  let out = "";
  let used = 0;
  for (const ch of String(text ?? "").toWellFormed()) {
    const n = Buffer.byteLength(ch, "utf8");
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}

/** One line of free text as a report carries it: cleaned, cut, standard base64 of its UTF-8. */
function freeText(text: unknown, maxBytes: number): string {
  const line = cutUtf8(stripInvisible(stripControls(text)).trim(), maxBytes);
  return line ? Buffer.from(line, "utf8").toString("base64") : "";
}

// ---- ids -------------------------------------------------------------------------------------

/**
 * One segment of an id, `[A-Za-z0-9_.+-]{1,32}`: the name itself when it fits, else a hash of it
 * (so two names that differ never share a segment, and `:` or `/` in a name is never written).
 */
export function segment(name: unknown): string {
  const s = String(name ?? "");
  return SEGMENT.test(s)
    ? s
    : `x${createHash("sha256").update(s, "utf8").digest("hex").slice(0, 24)}`;
}

/** The id of a thread's record: the agent's label, then the thread. */
export function recordId(label: string, thread: string): string {
  return `${segment(label)}/${segment(thread)}`;
}

// ---- the bytes -------------------------------------------------------------------------------

/**
 * One report as the bytes a terminal reads, or "" when it cannot be written inside the grammar
 * (an unknown state, an id that does not parse). `kind` goes with `blocked` only.
 */
export function report({
  state,
  id,
  app,
  kind,
  msg,
}: StatusEntry & { id: string; app: string }): string {
  if (!STATES.includes(state)) return "";
  const segments = String(id ?? "").split("/");
  if (
    !id ||
    segments.length > LIMITS.depth ||
    Buffer.byteLength(id) > LIMITS.id ||
    !segments.every((s) => SEGMENT.test(s))
  )
    return "";
  const pairs = [`state=${state}`];
  if (state === "blocked" && kind && KINDS.includes(kind))
    pairs.push(`kind=${kind}`);
  pairs.push(
    `id=${id}`,
    `app=${SEGMENT.test(String(app ?? "")) ? app : APP_FALLBACK}`,
  );
  const text = freeText(msg, LIMITS.msg);
  if (text) pairs.push(`msg=${text}`);
  const seq = `${OSC}${pairs.join(":")}${ST}`;
  return Buffer.byteLength(seq) <= LIMITS.sequence ? seq : "";
}

/** Removes the record `id` and every record beneath it. An id is always given: never the whole terminal. */
export function clear(id: string): string {
  const segments = String(id ?? "").split("/");
  if (
    !id ||
    segments.length > LIMITS.depth ||
    !segments.every((s) => SEGMENT.test(s))
  )
    return "";
  return `${OSC}state=clear:id=${id}${ST}`;
}

/** The specification's question to the terminal, followed by the one every terminal answers. */
export const QUERY = `${OSC}?${ST}${ESC}[c`;

/**
 * A sequence inside tmux's passthrough (`ESC P tmux; ... ESC \`, every ESC of the sequence
 * doubled): tmux hands it to the terminal the developer is attached with, for a window whose
 * `allow-passthrough` is on and which is on screen. tmux drops the plain sequence.
 */
export function wrapForTmux(seq: string): string {
  return seq ? `${ESC}Ptmux;${seq.replaceAll(ESC, ESC + ESC)}${ST}` : "";
}

/**
 * What the terminal said to QUERY, from the bytes read so far: true (it answered the question, so
 * it reads reports), false (it answered only the second request: it does not), null (not yet).
 */
export function readAnswer(bytes: string): boolean | null {
  // eslint-disable-next-line no-control-regex
  const yes = /\x1b\]7501;\s*\?[^\x07\x1b]*(?:\x07|\x1b\\)/.exec(bytes);
  // eslint-disable-next-line no-control-regex
  const da = /\x1b\[\?[0-9;]*c/.exec(bytes);
  if (yes && (!da || yes.index < da.index)) return true;
  if (da) return false;
  return null;
}

/**
 * Asks a terminal whether it reads reports. `input` is its raw byte stream, `write` sends to it.
 * No answer in `timeoutMs` is a no.
 */
export function detect({
  input,
  write,
  timeoutMs = 700,
}: {
  input: Pick<NodeJS.EventEmitter, "on" | "off">;
  write: (bytes: string) => void;
  timeoutMs?: number;
}): Promise<boolean> {
  return new Promise((resolve) => {
    let seen = "";
    const timer = setTimeout(() => end(false), timeoutMs);
    timer.unref();
    const end = (answer: boolean) => {
      clearTimeout(timer);
      input.off("data", onData);
      resolve(answer);
    };
    const onData = (d: Buffer) => {
      seen += d.toString("latin1");
      const answer = readAnswer(seen);
      if (answer !== null) end(answer);
    };
    input.on("data", onData);
    try {
      write(QUERY);
    } catch {
      end(false);
    }
  });
}

/**
 * How a report reaches the reader: "plain" when the terminal answered the question (it is the
 * reader); inside tmux otherwise "tmux" (wrapped, for the terminal behind tmux); else "plain"
 * (a terminal that does not know the sequence ignores it).
 */
type Form = "plain" | "tmux";
export function formFor({
  answered,
  env = process.env,
}: {
  answered: boolean;
  env?: NodeJS.ProcessEnv;
}): Form {
  return !answered && env.TMUX ? "tmux" : "plain";
}

// ---- which state is which ---------------------------------------------------------------------

/** An ask or a sign-in card in this state says nothing of its own: the run's state is the report. */
export const RUN_SAYS = "run says";

/**
 * Every state of the three lifecycles of agent/run-lifecycle.ts, as the report its thread's record
 * carries. A canceled run is `idle` (the specification: "when the user interrupts or cancels a
 * program, report idle"); a run that failed or died with its runner is `error`, which a terminal
 * keeps until it is replaced or cleared. A test fails when a state has no entry here.
 */
type Says = Readonly<Record<string, StatusEntry | typeof RUN_SAYS>>;
export const STATUS: {
  readonly run: Readonly<Record<string, StatusEntry>>;
  readonly ask: Says;
  readonly login_ask: Says;
} = Object.freeze({
  run: {
    queued: { state: "working", msg: "waiting for its turn" },
    starting: { state: "working", msg: "starting" },
    running: { state: "working", msg: "working" },
    asking: {
      state: "blocked",
      kind: "permission",
      msg: "waiting for its owner to allow a step",
    },
    ending: { state: "working", msg: "writing its answer" },
    unsettled: { state: "working", msg: "writing its answer" },
    done: { state: "done", msg: "answered" },
    failed: { state: "error", msg: "failed" },
    canceled: { state: "idle", msg: "stopped" },
    interrupted: { state: "error", msg: "interrupted: the agent restarted" },
  },
  ask: {
    raised: {
      state: "blocked",
      kind: "permission",
      msg: "waiting for its owner to allow a step",
    },
    answered: RUN_SAYS,
    denied: RUN_SAYS,
    orphaned: RUN_SAYS,
    unsettled: RUN_SAYS,
    closed: RUN_SAYS,
  },
  login_ask: {
    needed: {
      state: "blocked",
      kind: "auth",
      msg: "waiting for its owner to sign it in",
    },
    prompted: {
      state: "blocked",
      kind: "auth",
      msg: "waiting for its owner to sign it in",
    },
    waiting_secret: {
      state: "blocked",
      kind: "auth",
      msg: "waiting for its owner to sign it in",
    },
    secret_sent: { state: "working", msg: "signing in" },
    secret_read: { state: "working", msg: "signing in" },
    done: RUN_SAYS,
    failed: RUN_SAYS,
    cancelled: RUN_SAYS,
    expired: RUN_SAYS,
  },
});

/**
 * The report of a thread: its sign-in card's while one is open, else its open question's, else the
 * run's own. Each argument is a state name of its lifecycle (or null when there is none).
 */
export function statusOf({
  run,
  ask = null,
  login = null,
}: {
  run: string;
  ask?: string | null;
  login?: string | null;
}): StatusEntry | null {
  // A run that has ended says so, whatever an ask or a card is still open for: `blocked` on a finished
  // run would tell a reader that someone is being waited for.
  if (
    run === "done" ||
    run === "failed" ||
    run === "canceled" ||
    run === "interrupted"
  )
    return STATUS.run[run] ?? null;
  for (const [lifecycle, state] of [
    ["login_ask", login],
    ["ask", ask],
  ] as const) {
    const entry = state == null ? null : STATUS[lifecycle][state];
    if (entry && entry !== RUN_SAYS) return entry;
  }
  return STATUS.run[run] ?? null;
}

// ---- the emitter -------------------------------------------------------------------------------

/**
 * The records of one agent in one terminal. `write` takes the bytes; `form` is how they travel
 * ("plain" or "tmux"). A record is written when it changes, never on a timer: the protocol has no
 * heartbeat. Ended threads are kept (a `done` or `error` record is there to be found) up to `keep`,
 * then the oldest is cleared, so the records of one agent stay far below a terminal's cap.
 */
type Write = (bytes: string, options?: { final?: boolean }) => void;
export class StatusEmitter {
  private readonly write: Write;
  private readonly label: string;
  private readonly app: string;
  private readonly form: Form;
  private readonly keep: number;
  /** By thread segment; the record that changed last is last. */
  private readonly records = new Map<string, StatusEntry>();
  /** The terminal holds nothing of this agent since the last clear. */
  private cleared = false;

  constructor({
    write,
    label,
    app,
    form = "plain",
    keep = 24,
  }: {
    write: Write;
    label: string;
    app: string;
    form?: Form;
    keep?: number;
  }) {
    this.write = write;
    this.label = segment(label);
    this.app = SEGMENT.test(String(app ?? "")) ? app : APP_FALLBACK;
    this.form = form;
    this.keep = keep;
  }

  // `final`: the last word of a process (its clear), which a busy terminal is given a moment to take.
  private send(seq: string, { final = false } = {}): void {
    if (!seq) return;
    try {
      this.write(this.form === "tmux" ? wrapForTmux(seq) : seq, { final });
    } catch {
      /* the terminal is gone: there is nobody to tell */
    }
  }

  private bytes(thread: string, r: StatusEntry): string {
    return report({
      ...r,
      id: `${this.label}/${thread}`,
      app: this.app,
    });
  }

  /** The thread's record is now `entry`. The same record is not written twice. */
  set(thread: string, entry: StatusEntry | null): void {
    if (!entry || !STATES.includes(entry.state)) return;
    const key = segment(thread);
    const was = this.records.get(key);
    if (
      was &&
      was.state === entry.state &&
      was.kind === entry.kind &&
      was.msg === entry.msg
    )
      return;
    this.cleared = false;
    this.records.delete(key); // the record that changed last goes last
    this.records.set(key, {
      state: entry.state,
      kind: entry.kind,
      msg: entry.msg,
    });
    this.send(this.bytes(key, entry));
    this.prune();
  }

  // Past the cap, the oldest record of a thread that is not at work goes.
  private prune(): void {
    for (const [key, r] of this.records) {
      if (this.records.size <= this.keep) return;
      if (r.state === "working" || r.state === "blocked") continue;
      this.records.delete(key);
      this.send(clear(`${this.label}/${key}`));
    }
  }

  /** Removes every record of this agent from the terminal, and forgets them. Twice in a row is written once. */
  clear(): void {
    this.records.clear();
    if (this.cleared) return;
    this.cleared = true;
    this.send(clear(this.label), { final: true });
  }

  /**
   * Writes the agent's records again, after a clear of its own: for a reader that attached, or came
   * to this window, after they were written. What an earlier process of this agent left is gone too.
   */
  resend(): void {
    this.cleared = this.records.size === 0;
    this.send(clear(this.label));
    for (const [key, r] of this.records) this.send(this.bytes(key, r));
  }
}

// ---- the terminal -------------------------------------------------------------------------------

/**
 * Whether this process is in the foreground of its terminal, from the `stat` of a process
 * (`/proc/self/stat` or `ps`): its process group is the one the terminal gives its keyboard to. A
 * process in the background that reads the terminal or changes its mode is stopped by the system
 * (SIGTTIN, SIGTTOU), so it does not touch the terminal at all. `null` when it cannot be told.
 */
export function inForegroundOf(stat: string): boolean | null {
  // pid (comm) state ppid pgrp session tty_nr tpgid ...: the name may hold spaces and brackets.
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const pgrp = Number(rest[2]);
  const tpgid = Number(rest[5]);
  if (!Number.isInteger(pgrp) || !Number.isInteger(tpgid)) return null;
  return tpgid > 0 && tpgid === pgrp;
}

function inForeground(): boolean | null {
  try {
    return inForegroundOf(readFileSync("/proc/self/stat", "utf8"));
  } catch {
    /* no /proc: ask ps */
  }
  try {
    const [pgid = NaN, tpgid = NaN] = execFileSync(
      "ps",
      ["-o", "pgid=,tpgid=", "-p", String(process.pid)],
      { encoding: "utf8", timeout: 2000 },
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    return Number.isInteger(pgid) && Number.isInteger(tpgid)
      ? tpgid > 0 && tpgid === pgid
      : null;
  } catch {
    return null;
  }
}

// The most bytes of one report that is cut short by a full terminal are kept to finish it.
const REST_MAX = 8192;
const sleepMs = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The terminal this process runs in (`/dev/tty`), or null when it has none or this process is not in
 * its foreground. `write` sends bytes to it and NEVER waits for it: the terminal is opened
 * non-blocking, and a report it has no room for is dropped (a record is written again when it
 * changes, and on SIGUSR2). A report the terminal took only in part is finished first, before
 * anything else, so no half of a sequence is left open; `final` (a process's last clear) is given a
 * moment, at most 100 ms. `ask` puts the question of the protocol to it and reads the answer, in
 * raw mode for as long as that takes, so the answer is neither echoed nor left for the shell.
 */
interface Terminal {
  write: Write;
  ask(timeoutMs?: number): Promise<boolean>;
  close(): void;
}
export function openTerminal(device = "/dev/tty"): Terminal | null {
  if (device === "/dev/tty" && inForeground() === false) return null;
  let out: number;
  try {
    out = openSync(device, FS.O_WRONLY | FS.O_NOCTTY | FS.O_NONBLOCK);
  } catch {
    return null;
  }
  let rest: Buffer = Buffer.alloc(0); // what is left of a report the terminal took only in part
  // Writes what it can; returns what is left. A full terminal is not an error.
  const put = (buf: Buffer): Buffer => {
    let at = 0;
    try {
      while (at < buf.length) at += writeSync(out, buf, at);
    } catch (e) {
      if (fieldOf(e, "code") !== "EAGAIN") throw e;
    }
    return buf.subarray(at);
  };
  const write: Write = (s, { final = false } = {}) => {
    let fresh: Buffer = Buffer.from(s); // the new report, not started yet
    for (let tries = final ? 5 : 1; ; tries--) {
      if (rest.length) rest = put(rest);
      // Nothing new starts while an earlier report is open at the terminal.
      if (!rest.length && fresh.length) {
        const left = put(fresh);
        if (left.length === 0) fresh = left;
        else if (left.length < fresh.length) {
          // cut in the middle: the rest is finished before anything else is written
          rest = left.length <= REST_MAX ? Buffer.from(left) : Buffer.alloc(0);
          fresh = Buffer.alloc(0);
        }
      }
      if ((!rest.length && !fresh.length) || tries <= 1) return;
      sleepMs(20);
    }
  };
  return {
    write,
    async ask(timeoutMs) {
      let input: ReadStream | undefined;
      try {
        input = new ReadStream(openSync(device, "r"));
        input.setRawMode(true);
      } catch {
        input?.destroy();
        return false;
      }
      try {
        return await detect({ input, write, timeoutMs });
      } finally {
        try {
          input.setRawMode(false);
        } catch {
          /* the terminal is gone */
        }
        input.destroy();
      }
    },
    close() {
      try {
        closeSync(out);
      } catch {
        /* closed already */
      }
    },
  };
}

/**
 * An emitter on this process's own terminal, or null when it has none: the terminal is asked first,
 * and the answer decides how the reports travel (formFor).
 */
export async function terminalEmitter({
  label,
  app,
  env = process.env,
  device,
  timeoutMs,
}: {
  label: string;
  app: string;
  env?: NodeJS.ProcessEnv;
  device?: string;
  timeoutMs?: number;
}): Promise<StatusEmitter | null> {
  const term = openTerminal(device);
  if (!term) return null;
  const answered = await term.ask(timeoutMs);
  return new StatusEmitter({
    write: term.write,
    label,
    app,
    form: formFor({ answered, env }),
  });
}
