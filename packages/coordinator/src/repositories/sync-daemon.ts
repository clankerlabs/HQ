// `hq pod sync` as it runs on: a sync every interval, and one as soon as the workspace says that a head or a
// repository changed.
import type { Client } from "../client/client.ts";
import { messageOf } from "../client/errors.ts";
import { shortSha } from "./git.ts";
import { move } from "../board/move.ts";
import type { WorkspaceEvent } from "../client/wire.ts";
import { syncLifecycle } from "./sync-lifecycle.ts";

/** Between the end of a sync and the next one that was asked for meanwhile. */
const SOON_MS = 200;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
/** The events that change what a checkout should hold. */
const NEWS = new Set(["head", "repo.added", "repo.updated", "repo.removed"]);

/** What the workspace's socket sends. */
interface SocketMessage {
  kind?: string;
  event?: WorkspaceEvent;
}

export class SyncDaemon {
  state: (typeof syncLifecycle)["initial"] = syncLifecycle.initial;
  private readonly client: Client;
  private readonly log: (line: string) => void;
  private agent = "";

  constructor(client: Client, log: (line: string) => void) {
    this.client = client;
    this.log = log;
  }

  /** Runs until the process ends. */
  async run(intervalS: number): Promise<void> {
    this.agent = await this.client.agentId();
    this.want();
    setInterval(() => this.want(), intervalS * 1000);
    await this.connect(RECONNECT_MIN_MS);
  }

  private want(): void {
    this.step("wanted");
  }

  private step(event: "wanted" | "ended"): void {
    const r = move(syncLifecycle, this, event);
    if (!r.ok) return;
    if (r.effects.includes("sync")) void this.sync();
    if (r.effects.includes("sync-soon"))
      setTimeout(() => void this.sync(), SOON_MS);
  }

  private async sync(): Promise<void> {
    try {
      await this.client.syncOnce();
    } catch (e) {
      this.log(`sync failed: ${messageOf(e)}`);
    }
    this.step("ended");
  }

  /** Listens to the workspace. A connection that ends, or cannot be made, is made again after `waitMs`, then later. */
  private async connect(waitMs: number): Promise<void> {
    const again = (why: string, ms: number) => {
      this.log(`${why}; reconnecting in ${ms / 1000}s`);
      setTimeout(
        () => void this.connect(Math.min(ms * 2, RECONNECT_MAX_MS)),
        ms,
      );
    };
    let url: string;
    try {
      // A fresh address for every connection: a signed-in client's carries a single-use ticket.
      url = await this.client.wsUrl();
    } catch (e) {
      return again(`websocket ticket refused (${messageOf(e)})`, waitMs);
    }
    const socket = new WebSocket(url);
    let nextWaitMs = waitMs;
    socket.onopen = () => {
      nextWaitMs = RECONNECT_MIN_MS;
      this.log("websocket connected");
      socket.send(JSON.stringify({ type: "hello", agent: this.agent }));
    };
    socket.onmessage = ({ data }) => this.hear(String(data));
    // An error is followed by a close, which says all there is to do.
    socket.onclose = () => again("websocket closed", nextWaitMs);
  }

  private hear(text: string): void {
    let message: SocketMessage;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    const { kind, event } = message;
    if (kind !== "event" || !event || !NEWS.has(event.type)) return;
    const { agent, repo, name, sha } = event.data ?? {};
    if (event.type === "head" && agent === this.agent) return;
    const what = [event.type, repo ?? name, sha && shortSha(String(sha))];
    this.log(`event ${what.filter(Boolean).join(" ")}`);
    this.want();
  }
}
