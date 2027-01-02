// src/api/socket.ts -- keeps the app on a WORKSPACE's event log, live: the agents
// (joined, online, signed in), the repositories and the work feed. What is
// written on a board comes by the board's own feed (src/api/board-feed.ts).
//
// A WebSocket (`/w/:ws/ws`, which the Pages worker forwards with the session's
// bearer: apps/client/pages/_worker.ts) carries every event the moment it is
// written, plus the EPHEMERAL ones that are never stored.  The log has a
// `seq`, so a dropped socket loses nothing: the next socket's `hello` names
// the newest seq, and anything between the last one delivered and it is read
// back from `GET /events` before live events flow again.  Where a socket
// cannot be opened at all (a proxy that refuses the upgrade), the same log is
// long-polled instead.
//
// Plain TypeScript: the socket factory, `sleep` and the timers are injected,
// so socket.test.ts drives every path under `node --test`.

import { codeOf, statusOf } from "./failure.ts";
import type { WorkspaceEvent } from "./answers.ts";
import { friendly } from "../app/errors.ts";

const WAIT_MS = 25000;
const PING_MS = 25000;
const MAX_BACKOFF_MS = 30000;
const BACKOFF_MS = [500, 1000, 2000, 5000, 10000, MAX_BACKOFF_MS];
/** The pause after `failures` failures in a row. */
const backoff = (failures: number): number =>
  BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)] ?? MAX_BACKOFF_MS;
// Sockets that never opened before the long poll takes over.
const SOCKET_TRIES = 3;

/** What `onStatus` is told. */
export interface SocketStatus {
  live: boolean;
  mode: "socket" | "poll";
  error: string | null;
  fatal?: boolean;
  httpStatus?: number;
  code?: string | null;
  fresh?: boolean;
}

/** The workspace reads this module makes (src/api/api.ts). */
export interface SocketApi {
  /** The events after `since`; with `waitMs` > 0 the read waits (long poll) until one arrives or the time is up. */
  events(
    workspace: string,
    since: number | null,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<
    { events?: readonly WorkspaceEvent[]; seq?: number } | null | undefined
  >;
  state(workspace: string): Promise<{ seq?: number } | null | undefined>;
}

// A handler declared as a method of a one-key object is compared loosely in its parameter, so a
// platform WebSocket (whose handlers take its own event types) fits `SocketLike`.
type Handler<E> = { bivarianceHack(e: E): void }["bivarianceHack"];

/** The part of a WebSocket this module uses. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen?: Handler<unknown> | null;
  onmessage?: Handler<{ data: unknown }> | null;
  onerror?: Handler<unknown> | null;
  onclose?: Handler<{ code?: number }> | null;
}

/** Opens the socket of a path, or answers null when there is none. */
export type OpenSocket = (path: string) => SocketLike | null;

/** A timer's handle: whatever the injected `setTimer` answers. */
type TimerHandle = number | ReturnType<typeof setTimeout>;

/** The injected pieces of `connect`. */
interface ConnectOptions {
  api: SocketApi;
  workspace: string;
  openSocket?: OpenSocket | null;
  onEvent: (event: WorkspaceEvent) => void;
  onStatus?: ((status: SocketStatus) => void) | null;
  sleep?: (ms: number) => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (timer: TimerHandle) => void;
  waitMs?: number;
  pingMs?: number;
}

/** A connection to a workspace's log. */
export interface Connection {
  /** Sends a word of this page's own (what its person reads): false when no socket is open to take it. */
  say(message: object): boolean;
  stop(): void;
}

/** What the socket sends. */
interface SocketMessage {
  kind?: string;
  seq?: unknown;
  event?: WorkspaceEvent;
}

/**
 * connect({ api, workspace, openSocket, onEvent, onStatus }) -> { say, stop }
 *
 *   openSocket(path)  -> a WebSocket-like object, or null when there is none
 *   onEvent(event)    every event, stored ({seq, type, data}) or ephemeral
 *                     ({seq: null, ephemeral: true, type, data}), in seq order
 *   onStatus(s)       { live, mode: 'socket'|'poll', error, fatal, httpStatus,
 *                     fresh } -- `fresh` is the first live moment of a new
 *                     baseline: the caller (re)reads its state then, because
 *                     events before it are not delivered.
 */
function connect({
  api,
  workspace,
  openSocket,
  onEvent,
  onStatus,
  sleep,
  setTimer = (fn: () => void, ms: number): TimerHandle => setTimeout(fn, ms),
  clearTimer = (t: TimerHandle) => clearTimeout(t),
  waitMs = WAIT_MS,
  pingMs = PING_MS,
}: ConnectOptions): Connection {
  const pause =
    sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let stopped = false;
  let since: number | null = null; // the newest stored seq delivered
  let failures = 0;
  let neverOpened = 0;
  let socket: SocketLike | null = null;
  let isReady = false; // the socket said hello and what came before it is read
  let controller: AbortController | null = null;
  const status = (s: SocketStatus) => {
    if (!stopped && onStatus) onStatus(s);
  };
  const deliver = (ev: WorkspaceEvent | null | undefined) => {
    if (stopped || !ev) return;
    if (ev.seq === null || ev.seq === undefined) {
      onEvent(Object.assign({ ephemeral: true }, ev));
      return;
    }
    if (since !== null && ev.seq <= since) return;
    since = ev.seq;
    onEvent(ev);
  };
  const fatal = (e: unknown): boolean =>
    statusOf(e) === 401 || statusOf(e) === 403;
  const fail = (e: unknown, mode: SocketStatus["mode"]) => {
    status({
      live: false,
      mode,
      error: friendly(e),
      fatal: fatal(e),
      httpStatus: statusOf(e),
      code: codeOf(e),
    });
  };

  // Everything after `since`, in pages, then the baseline is current.
  async function backfill() {
    for (;;) {
      const r = await api.events(workspace, since, 0);
      if (stopped) return;
      const events = (r && r.events) || [];
      for (const ev of events) deliver(ev);
      if (!events.length) return;
    }
  }

  function socketOnce(): Promise<{ opened: boolean; error: unknown }> {
    return new Promise((resolve) => {
      let ws: SocketLike | null;
      try {
        ws = openSocket
          ? openSocket(`/w/${encodeURIComponent(workspace)}/ws`)
          : null;
      } catch {
        ws = null;
      }
      if (!ws) {
        resolve({ opened: false, error: new Error("no socket") });
        return;
      }
      socket = ws;
      let opened = false;
      let buffer: WorkspaceEvent[] = [];
      let pingTimer: TimerHandle | null = null;
      let lastHeard = Date.now();
      let done = false;
      const finish = (error?: unknown) => {
        if (done) return;
        done = true;
        if (pingTimer) clearTimer(pingTimer);
        try {
          ws.close();
        } catch {
          /* closed already */
        }
        socket = null;
        isReady = false;
        resolve({ opened, error });
      };
      const ping = () => {
        if (done) return;
        if (Date.now() - lastHeard > pingMs * 2) {
          finish(new Error("the socket went quiet"));
          return;
        }
        try {
          ws.send(JSON.stringify({ type: "ping" }));
        } catch {
          /* the close handler says why */
        }
        pingTimer = setTimer(ping, pingMs);
      };
      ws.onopen = () => {
        opened = true;
        pingTimer = setTimer(ping, pingMs);
      };
      ws.onmessage = (m) => {
        lastHeard = Date.now();
        let msg: SocketMessage;
        try {
          msg = JSON.parse(
            typeof m.data === "string" ? m.data : String(m.data),
          );
        } catch {
          return;
        }
        if (msg.kind === "hello") {
          opened = true;
          const fresh = since === null;
          const head = Number(msg.seq) || 0;
          (async () => {
            try {
              if (fresh) since = head;
              else if (since !== null && head > since) await backfill();
              if (done || stopped) return;
              isReady = true;
              failures = 0;
              neverOpened = 0;
              const queued = buffer;
              buffer = [];
              for (const ev of queued) deliver(ev);
              status({ live: true, mode: "socket", error: null, fresh });
            } catch (e) {
              if (fatal(e)) {
                fail(e, "socket");
                stopped = true;
              }
              finish(e);
            }
          })();
        } else if (msg.kind === "event" && msg.event) {
          if (isReady) deliver(msg.event);
          else if (msg.event.seq !== null && msg.event.seq !== undefined)
            buffer.push(msg.event);
        }
      };
      ws.onerror = () => {
        /* onclose follows */
      };
      ws.onclose = (e) =>
        finish(
          new Error(`the socket closed${e && e.code ? ` (${e.code})` : ""}`),
        );
    });
  }

  async function pollLoop() {
    while (!stopped) {
      try {
        if (since === null) {
          const s = await api.state(workspace);
          if (stopped) return;
          since = Number(s && s.seq) || 0;
          status({ live: true, mode: "poll", error: null, fresh: true });
        }
        controller =
          typeof AbortController === "function" ? new AbortController() : null;
        const r = await api.events(
          workspace,
          since,
          waitMs,
          controller ? controller.signal : undefined,
        );
        if (stopped) return;
        for (const ev of (r && r.events) || []) deliver(ev);
        if (failures) status({ live: true, mode: "poll", error: null });
        failures = 0;
      } catch (e) {
        if (stopped) return;
        fail(e, "poll");
        if (fatal(e)) return;
        await pause(backoff(failures));
        failures += 1;
      }
    }
  }

  async function run() {
    while (!stopped && openSocket && neverOpened < SOCKET_TRIES) {
      const r = await socketOnce();
      if (stopped) return;
      if (!r.opened) neverOpened += 1;
      fail(r.error || new Error("the socket closed"), "socket");
      await pause(backoff(failures));
      failures += 1;
    }
    if (!stopped) await pollLoop();
  }
  run();

  return {
    say(message) {
      if (!socket || !isReady) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    stop() {
      stopped = true;
      if (controller) controller.abort();
      if (socket) {
        try {
          socket.close();
        } catch {
          /* closed */
        }
      }
    },
  };
}

/** The app's socket factory: same origin, ws:// or wss:// as the page is. */
function browserSocket<S extends SocketLike>(
  loc: { protocol: string; host: string } | null | undefined,
  WS: (new (url: string) => S) | null | undefined,
): ((path: string) => S) | null {
  if (!loc || typeof WS !== "function") return null;
  return (path: string) =>
    new WS(`${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}${path}`);
}

export { connect, browserSocket, SOCKET_TRIES };
