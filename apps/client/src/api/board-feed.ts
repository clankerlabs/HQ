// src/api/board-feed.ts -- keeps the app on ONE board's event feed, live.
//
// The board's feed (`GET /b/<board>/events`, forwarded by the Pages worker with
// the session's bearer: apps/client/pages/_worker.ts) is a stream when asked
// with `Accept: text/event-stream`: every event the moment it is written, each
// frame's `id:` the feed's cursor. A dropped stream loses nothing: the next one
// sends the last cursor as `Last-Event-ID` and the board resumes exactly there
// (it closes every stream itself after a few minutes, so this is the normal
// path, not the exception). Where a stream cannot be read at all (a proxy that
// buffers the answer, a browser with no readable body), the same feed is long
// polled instead: `?after=<cursor>&wait=<seconds>`.
//
// An event that concerns a message carries `message`, the message as it is
// after the event, so the caller only merges views (src/chat/chat-store.ts keeps
// the higher `version`): a frame delivered twice or late does no harm.
//
// Plain TypeScript. `fetch`, the frame parser (`parseSSEChunk` of
// @clankerlabs/common/core, handed in so this layer imports no package), `sleep`
// and the timers are injected, so board-feed.test.ts drives every path under
// `node --test`.

import { isObject } from "@clankerlabs/common/core/values";
import { codeOf, failureOf, statusOf } from "./failure.ts";
import type { BoardEvent } from "./answers.ts";
import { boardUrl } from "./api.ts";
import { friendly, report } from "../app/errors.ts";
import {
  move,
  refusalOf,
  type FeedEvent,
  type FeedState,
  type RefusalEvent,
} from "./feed-lifecycle.ts";

/** The frame parser handed in (`parseSSEChunk` of @clankerlabs/common/core): each frame's `data:` read as JSON. */
export type FeedParser = (
  chunk: string,
  callbacks: {
    onEvent: (
      event: Record<string, unknown>,
      lastEventId: string | null,
    ) => void;
    onError: (err: Error) => void;
    onClose: () => void;
  },
) => void;

/** What `fetch` is to the feed: injected, so a test needs no network. */
type FeedFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What `setTimer` hands back: opaque, given to `clearTimer` and nothing else. */
type Timer = unknown;

/** The feed's own state, told to the caller each time it changes. */
export interface FeedStatus {
  live: boolean;
  mode?: "stream" | "poll";
  error?: string | null;
  fatal?: boolean;
  httpStatus?: number;
  code?: string | null;
  /** The first live moment of a new baseline: events before it are not delivered, so the caller reads again. */
  fresh?: boolean;
}

/** Why the feed stopped for good (`fatal`): signed out, not allowed here, or no such board. */
export interface PhaseDetail {
  reason: RefusalEvent;
  httpStatus: number | undefined;
  /** A sentence for a person. */
  message: string;
}

interface FollowOptions {
  fetch?: FeedFetch;
  board: string;
  parse: FeedParser;
  onEvent: (event: BoardEvent) => void;
  onStatus?: (status: FeedStatus) => void;
  onPhase?: (phase: FeedState, detail?: PhaseDetail) => void;
  sleep?: (ms: number) => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  waitS?: number;
  quietMs?: number;
  connectMs?: number;
  probeMs?: number;
  pollSlackMs?: number;
}

/** A feed that can be left: where it stands, and how to stop it. */
interface Following {
  phase: () => FeedState;
  stop: () => void;
}

/** How one stream ended (or why it never began). */
interface StreamEnd {
  opened: boolean;
  unsupported?: boolean;
  lasted?: number;
  error?: unknown;
  timeout?: boolean;
}

const backoff = (n: number): number =>
  BACKOFF_MS[Math.min(n, BACKOFF_MS.length - 1)] ?? 0;
const isEvent = (ev: unknown): ev is BoardEvent =>
  typeof ev === "object" &&
  ev !== null &&
  typeof (ev as { type?: unknown }).type === "string";

const WAIT_S = 25;
const BACKOFF_MS = [500, 1000, 2000, 5000, 10000, 30000];
// Streams that never opened before the long poll takes over.
const STREAM_TRIES = 3;
// The board writes a ping every 15 seconds: a stream silent for this long is dead.
const QUIET_MS = 45000;
// A stream that lasted less than this did not really open.
const SHORT_MS = 1000;
// A stream request that has not answered its headers by now is dead (a hang before the first byte).
const CONNECT_MS = 15000;
// On the long poll, a stream is tried again this often: the slow path is not for good.
const PROBE_MS = 5 * 60 * 1000;
// A long poll that has not answered this long after it asked the board to wait is dead.
const POLL_SLACK_MS = 15000;

class FeedError extends Error {
  status: number;
  code: string | null;
  detail: string;
  declare timeout?: boolean;
  constructor(status: number, code?: unknown, detail?: unknown) {
    super(friendly({ status, code }));
    this.status = status;
    this.code = typeof code === "string" && code ? code : null;
    this.detail =
      typeof detail === "string" && detail ? detail : `HTTP ${status}`;
    report("feed", this, this.detail);
  }
}

async function refusal(res: Response): Promise<FeedError> {
  let data: unknown = null;
  try {
    data = JSON.parse(await res.text());
  } catch {
    data = null;
  }
  const body = isObject(data) ? data : null;
  const env = body && isObject(body.error) ? body.error : null;
  return new FeedError(
    res.status,
    env ? env.code : body && body.code,
    env ? env.message : `the server answered HTTP ${res.status}`,
  );
}

/**
 * follow({ fetch, board, parse, onEvent, onStatus, onPhase }) -> { stop, phase }
 *
 *   parse(chunk, {onEvent, onError, onClose})   the frame parser (parseSSEChunk)
 *   onEvent(event)   every event of the feed, in the feed's order:
 *                    {cursor, type, createdAt, payload, message?, actor?}
 *   onStatus(s)      { live, mode: 'stream'|'poll', error, fatal, httpStatus,
 *                    code, fresh } -- `fresh` is the first live moment of a new
 *                    baseline: the caller (re)reads what it shows then, because
 *                    events before it are not delivered.
 *   onPhase(p, d)    the feed's own state (src/api/feed-lifecycle.ts) each time it changes:
 *                    connecting, streaming, stale, reconnecting, polling, or fatal with
 *                    d = {reason: 'auth_lost'|'forbidden'|'gone', httpStatus, message}
 *                    (message is a sentence for a person).
 *
 * Every wait ends: a stream request that does not answer its headers in `connectMs`, a stream
 * silent for `quietMs`, a poll that does not return in `waitS` plus `pollSlackMs`; and the long
 * poll tries a stream again every `probeMs`.
 */
function follow({
  fetch: f,
  board,
  parse,
  onEvent,
  onStatus,
  onPhase,
  sleep,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  waitS = WAIT_S,
  quietMs = QUIET_MS,
  connectMs = CONNECT_MS,
  probeMs = PROBE_MS,
  pollSlackMs = POLL_SLACK_MS,
}: FollowOptions): Following {
  const doFetch: FeedFetch = f || globalThis.fetch.bind(globalThis);
  const pause: (ms: number) => Promise<void> =
    sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const url = boardUrl(board, "/events");
  let stopped = false;
  let cursor: string | null = null; // where the feed was read to; null before the first baseline
  let failures = 0;
  let neverOpened = 0;
  let shortLived = 0; // streams in a row that opened and ended at once
  let controller: AbortController | null = null;
  let quietTimer: Timer | null = null; // the open stream's silence timer
  const status = (s: FeedStatus): void => {
    if (!stopped && onStatus) onStatus(s);
  };
  // The lifecycle's state, told to the caller each time it changes.
  let phase: FeedState = "connecting";
  const tell = (p: FeedState, detail?: PhaseDetail): void => {
    if (!stopped && onPhase) onPhase(p, detail);
  };
  tell(phase);
  const go = (event: FeedEvent, detail?: PhaseDetail): void => {
    const next = move(phase, event);
    if (next === phase) return;
    phase = next;
    tell(phase, detail);
  };
  // A refusal that retrying cannot mend: signed out, not allowed here, or no such board.
  const fatal = (e: unknown): boolean => !!e && refusalOf(statusOf(e)) !== null;
  const fail = (e: unknown, mode: "stream" | "poll"): void => {
    status({
      live: false,
      mode,
      error: friendly(e),
      fatal: fatal(e),
      httpStatus: statusOf(e),
      code: codeOf(e),
    });
  };
  // The event an error is for the lifecycle: a refusal, a timeout, or a failure that retrying may mend.
  const errored = (e: unknown): void => {
    const refused = e ? refusalOf(statusOf(e)) : null;
    if (refused)
      go(refused, {
        reason: refused,
        httpStatus: statusOf(e),
        message: friendly(e),
      });
    else go(failureOf(e)?.timeout ? "connect_timeout" : "error");
  };
  const deliver = (ev: unknown): void => {
    if (stopped || !isEvent(ev)) return;
    onEvent(ev);
  };
  const abortable = (): AbortSignal | undefined => {
    controller =
      typeof AbortController === "function" ? new AbortController() : null;
    return controller ? controller.signal : undefined;
  };
  // A request with a ceiling: its own abort at `ms`, which reads as a timeout (not as a stop).
  const bounded = (ms: number): { timedOut: boolean; clear: () => void } => {
    const box = { timedOut: false, clear: (): void => {} };
    const timer = setTimer(() => {
      box.timedOut = true;
      if (controller) controller.abort();
    }, ms);
    box.clear = () => clearTimer(timer);
    return box;
  };
  const timeoutError = (): FeedError =>
    Object.assign(
      new FeedError(0, "timeout", "the feed did not answer in time"),
      { timeout: true },
    );

  // One stream, from the cursor (or from now), until it ends. -> { opened, unsupported }
  async function streamOnce(): Promise<StreamEnd> {
    const fresh = cursor === null;
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (cursor !== null) headers["last-event-id"] = cursor;
    const signal = abortable();
    const wait = bounded(connectMs);
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "GET",
        headers,
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
    } catch (e) {
      if (wait.timedOut) throw timeoutError();
      throw e;
    } finally {
      wait.clear();
    }
    if (!res.ok) throw await refusal(res);
    const type =
      (res.headers && res.headers.get && res.headers.get("content-type")) || "";
    if (
      !res.body ||
      typeof res.body.getReader !== "function" ||
      !/text\/event-stream/i.test(type)
    ) {
      if (controller) controller.abort();
      return { opened: false, unsupported: true };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const began = Date.now();
    let opened = false;
    let buffer = "";
    let wentQuiet = false;
    const heard = () => {
      if (quietTimer) clearTimer(quietTimer);
      quietTimer = setTimer(() => {
        wentQuiet = true;
        go("quiet_timeout");
        if (controller) controller.abort();
      }, quietMs);
    };
    heard();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || stopped) break;
        heard();
        buffer += decoder
          .decode(value, { stream: true })
          .replace(/\r\n/g, "\n");
        const cut = buffer.lastIndexOf("\n\n");
        if (cut < 0) continue;
        const frames = buffer.slice(0, cut).split("\n\n");
        buffer = buffer.slice(cut + 2);
        for (const frame of frames) {
          if (!opened) {
            // The first frame (the board's `: connected`) is the stream, proven.
            opened = true;
            failures = 0;
            neverOpened = 0;
            go("opened");
            status({ live: true, mode: "stream", error: null, fresh });
          } else go("frame");
          parse(frame, {
            onEvent: deliver,
            onError: () => {},
            onClose: () => {},
          });
          // A frame's id is the feed's cursor, with or without an event: the
          // board sends a bare `id:` when what it skipped moved the cursor on.
          const id = /^id: ?(.+)$/m.exec(frame);
          if (id) cursor = (id[1] ?? "").trim();
        }
      }
    } catch (e) {
      if (!opened && !wentQuiet) throw e;
      return {
        opened,
        lasted: Date.now() - began,
        error: wentQuiet ? new Error("the feed went quiet") : e,
      };
    } finally {
      if (quietTimer) clearTimer(quietTimer);
      quietTimer = null;
      try {
        reader.cancel().catch(() => {});
      } catch {
        /* released already */
      }
    }
    return {
      opened,
      lasted: Date.now() - began,
      error: new Error("the feed closed"),
    };
  }

  async function getJson(
    query: string,
    ms: number,
  ): Promise<{ events?: BoardEvent[]; cursor?: string | number } | null> {
    const signal = abortable();
    const wait = bounded(ms);
    try {
      const res = await doFetch(`${url}?${query}`, {
        method: "GET",
        headers: { accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      if (!res.ok) throw await refusal(res);
      const body: { events?: BoardEvent[]; cursor?: string | number } | null =
        await res.json();
      return body;
    } catch (e) {
      if (wait.timedOut) throw timeoutError();
      throw e;
    } finally {
      wait.clear();
    }
  }

  // The long poll, until a stream is worth trying again (-> 'probe': one opened and ended) or the end.
  async function pollLoop(): Promise<"probe" | null> {
    let probeAt = Date.now() + probeMs;
    while (!stopped) {
      if (Date.now() >= probeAt) {
        probeAt = Date.now() + probeMs;
        go("poll_probe");
        let r: StreamEnd;
        try {
          r = await streamOnce();
        } catch (e) {
          if (stopped) return null;
          if (codeOf(e) === "invalid_cursor") cursor = null;
          else if (fatal(e)) {
            errored(e);
            fail(e, "stream");
            return null;
          }
          r = { opened: false, timeout: !!failureOf(e)?.timeout };
        }
        if (stopped) return null;
        if (r.opened) {
          neverOpened = 0;
          go("close");
          return "probe";
        }
        // Still no stream: back to the poll, quietly (the poll is working).
        go(r.timeout ? "connect_timeout" : "error");
        go("gave_up");
        continue;
      }
      try {
        if (cursor === null) {
          // The feed's end, now: what comes next is read from here.
          const head = await getJson("last=1", pollSlackMs + 5000);
          if (stopped) return null;
          cursor = String(
            head && head.cursor !== undefined && head.cursor !== null
              ? head.cursor
              : "0",
          );
          failures = 0;
          status({ live: true, mode: "poll", error: null, fresh: true });
        }
        const r = await getJson(
          `after=${encodeURIComponent(cursor)}&wait=${waitS}`,
          waitS * 1000 + pollSlackMs,
        );
        if (stopped) return null;
        for (const ev of (r && r.events) || []) deliver(ev);
        if (r && r.cursor !== undefined && r.cursor !== null)
          cursor = String(r.cursor);
        if (failures) status({ live: true, mode: "poll", error: null });
        failures = 0;
        go("poll_ok");
      } catch (e) {
        if (stopped) return null;
        if (codeOf(e) === "invalid_cursor") {
          cursor = null; // the board no longer knows it: start again from now
          continue;
        }
        fail(e, "poll");
        errored(e);
        if (fatal(e)) return null;
        await pause(backoff(failures));
        failures += 1;
      }
    }
    return null;
  }

  async function run(): Promise<void> {
    for (;;) {
      while (!stopped && neverOpened < STREAM_TRIES) {
        let r: StreamEnd;
        try {
          r = await streamOnce();
        } catch (e) {
          if (stopped) return;
          if (codeOf(e) === "invalid_cursor") {
            cursor = null;
            continue;
          }
          if (fatal(e)) {
            errored(e);
            fail(e, "stream");
            return;
          }
          r = { opened: false, error: e };
        }
        if (stopped) return;
        if (r.unsupported) {
          go("unsupported");
          break;
        }
        if (r.opened) {
          // An ended stream is the board's own doing every few minutes: read on from
          // the cursor at once, and say nothing unless the next one does not open.
          // One that ends as soon as it opens, again and again, is not that: wait.
          go("close");
          shortLived = (r.lasted ?? 0) < SHORT_MS ? shortLived + 1 : 0;
          if (shortLived > 1) {
            fail(r.error, "stream");
            await pause(backoff(shortLived - 2));
          }
          go("retry_timer");
          continue;
        }
        neverOpened += 1;
        errored(r.error);
        fail(r.error || new Error("the feed did not open"), "stream");
        await pause(backoff(failures));
        failures += 1;
        if (neverOpened >= STREAM_TRIES) go("gave_up");
        else go("retry_timer");
      }
      if (stopped) return;
      if ((await pollLoop()) !== "probe") return;
    }
  }
  run();

  return {
    phase: () => phase,
    stop() {
      stopped = true;
      if (quietTimer) clearTimer(quietTimer);
      quietTimer = null;
      if (controller) controller.abort();
    },
  };
}

export { follow, STREAM_TRIES };
