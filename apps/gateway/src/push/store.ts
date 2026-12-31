// What the Auth object keeps of alerts, and the sending of one: the devices are a person's, whatever board the news came
// from. While a person is quiet their notes are counted and not sent. When the time comes the alarm ends it, and one note
// says how many there were; ending it by hand sends nothing, for the person is in the app.
import type { RateLimitStore } from "../auth/rate-limits.ts";
import { Store, type StoreHost } from "../auth/store.ts";
import { row, rows } from "../shared/sql.ts";
import type { Device } from "./device.ts";
import {
  deliver,
  newSigningKey,
  type Note,
  type Send,
  type SigningKey,
} from "./note.ts";

const DEVICES_MAX = 10;
const NOTES_PER_MINUTE = { limit: 30, window_ms: 60_000 };

export class PushStore extends Store {
  readonly #limits: RateLimitStore;
  readonly #send: Send;
  constructor(
    host: StoreHost,
    limits: RateLimitStore,
    send: Send = (url, init) => fetch(url, init),
  ) {
    super(host);
    this.#limits = limits;
    this.#send = send;
  }

  /** The public key a browser subscribes with, and until when the person asked for quiet. */
  async about(
    login: string,
  ): Promise<{ key: string; quiet_until: number | null }> {
    const { publicKey } = await this.#key();
    const [quiet] = rows<{ until: number }>(
      this.sql,
      "SELECT until FROM push_quiet WHERE login = ? AND until > ?",
      login,
      Date.now(),
    );
    return { key: publicKey, quiet_until: quiet?.until ?? null };
  }

  addDevice(login: string, { endpoint, p256dh, auth, app }: Device): void {
    rows(
      this.sql,
      `INSERT INTO push_devices (endpoint, login, p256dh, auth, app, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET login = excluded.login, p256dh = excluded.p256dh, auth = excluded.auth, app = excluded.app, created_at = excluded.created_at`,
      endpoint,
      login,
      p256dh,
      auth,
      app,
      Date.now(),
    );
    // The newest devices stay: a browser that was reinstalled leaves its old address behind.
    rows(
      this.sql,
      "DELETE FROM push_devices WHERE login = ? AND endpoint NOT IN (SELECT endpoint FROM push_devices WHERE login = ? ORDER BY created_at DESC, endpoint LIMIT ?)",
      login,
      login,
      DEVICES_MAX,
    );
  }

  removeDevice(login: string, endpoint: string): void {
    rows(
      this.sql,
      "DELETE FROM push_devices WHERE login = ? AND endpoint = ?",
      login,
      endpoint,
    );
  }

  hasDevice(login: string): boolean {
    return (
      rows(
        this.sql,
        "SELECT 1 AS k FROM push_devices WHERE login = ? LIMIT 1",
        login,
      ).length > 0
    );
  }

  /** No alert on any device of the person before `until`; null: alerts again. */
  async setQuiet(login: string, until: number | null): Promise<void> {
    if (until === null)
      rows(this.sql, "DELETE FROM push_quiet WHERE login = ?", login);
    else
      rows(
        this.sql,
        "INSERT INTO push_quiet (login, until) VALUES (?, ?) ON CONFLICT (login) DO UPDATE SET until = excluded.until",
        login,
        until,
      );
    await this.host.arm();
  }

  /** Sends a note to every device of the person. Answers how many took it. */
  async send(login: string, note: Note): Promise<number> {
    if (
      rows(
        this.sql,
        "UPDATE push_quiet SET held = held + 1 WHERE login = ? AND until > ? RETURNING held",
        login,
        Date.now(),
      ).length
    )
      return 0;
    const devices = rows<{
      endpoint: string;
      p256dh: string;
      auth: string;
      app: string;
    }>(
      this.sql,
      "SELECT endpoint, p256dh, auth, app FROM push_devices WHERE login = ?",
      login,
    );
    if (
      !devices.length ||
      !(await this.#limits.hit(`push:${login}`, NOTES_PER_MINUTE)).ok
    )
      return 0;
    const key = await this.#key();
    const statuses = await Promise.all(
      devices.map(async (device) => {
        const status = await deliver(device, note, key, this.#send);
        // The push service says the device is gone: the app was removed, or its notifications turned off.
        if (status === 404 || status === 410)
          rows(
            this.sql,
            "DELETE FROM push_devices WHERE endpoint = ?",
            device.endpoint,
          );
        return status;
      }),
    );
    return statuses.filter((s) => s >= 200 && s < 300).length;
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(until) AS at FROM push_quiet",
    ).at;
  }

  /** Ends every quiet whose time has come. The row goes first, so what came meanwhile is told once at most. */
  override async sweep(now: number): Promise<void> {
    const over = rows<{ login: string; held: number }>(
      this.sql,
      "DELETE FROM push_quiet WHERE until <= ? RETURNING login, held",
      now,
    );
    await Promise.all(
      over
        .filter((q) => q.held > 0)
        .map((q) =>
          this.send(q.login, {
            title: "Your quiet time is over",
            body: `${q.held} ${q.held === 1 ? "alert" : "alerts"} came in. Tap to see what needs you.`,
            path: "/",
            tag: "quiet",
          }),
        ),
    );
  }

  // The key pair, made on first use. Two first uses at once keep the first one written.
  async #key(): Promise<SigningKey> {
    const kept = () =>
      rows<{ public_key: string; jwk: string }>(
        this.sql,
        "SELECT public_key, jwk FROM push_keys WHERE id = 1",
      )[0];
    let found = kept();
    if (!found) {
      const made = await newSigningKey();
      rows(
        this.sql,
        "INSERT OR IGNORE INTO push_keys (id, public_key, jwk) VALUES (1, ?, ?)",
        made.publicKey,
        JSON.stringify(made.jwk),
      );
      found = kept();
    }
    if (!found) throw new Error("the key that signs alerts could not be kept");
    return {
      publicKey: found.public_key,
      jwk: JSON.parse(found.jwk) as JsonWebKey,
    };
  }
}
