// What the Auth object keeps of the connectors' schedules that may ask their person first, and its alarm, which looks at
// each when it is due and sends an alert for a run that waits (src/tools/waiting.ts says why).
//
// A row is written whenever the person's page of a connector is read or changed here (src/integrations/schedules.ts), and goes
// when the schedule is off or asks no more. It is no copy of a run: whether one waits is asked there each time.
import { messageOf } from "@clankerlabs/common/core/values";
import { Store, type StoreHost } from "../auth/store.ts";
import type { Schedule } from "../integrations/schedules.ts";
import type { PushStore } from "../push/store.ts";
import { row, rows } from "../shared/sql.ts";
import { askingSchedules, mayAsk, type PersonsApp } from "./waiting.ts";

/** A run begins a moment after it is due, and may work before it asks. */
const AFTER_DUE_MS = 10_000;
const SOON_MS = 30_000;
const LATER_MS = 60 * 60 * 1000;
const BATCH = 20;

type AskRow = {
  login: string;
  integration: string;
  app: string;
  name: string;
  schedule: string;
  told: string | null;
};
const ONE = "login = ? AND integration = ? AND app = ? AND schedule = ?";

/** When to look at a schedule next: soon while it runs, else when it is next due. */
const nextLook = (
  { running, waiting, nextAt }: Schedule,
  now: number,
): number =>
  running && !waiting
    ? now + SOON_MS
    : nextAt
      ? Date.parse(nextAt) + AFTER_DUE_MS
      : now + LATER_MS;

export class ScheduleAsksStore extends Store {
  readonly #push: Pick<PushStore, "send">;
  readonly #schedules: typeof askingSchedules;
  constructor(
    host: StoreHost,
    push: Pick<PushStore, "send">,
    schedules = askingSchedules,
  ) {
    super(host);
    this.#push = push;
    this.#schedules = schedules;
  }

  /** The schedules of one app, as the person's page just read them. `name` is what the app is called. */
  async note(
    { login, integration, app }: PersonsApp,
    name: string,
    schedules: readonly Schedule[],
  ): Promise<void> {
    const now = Date.now();
    const asking = schedules.filter(mayAsk);
    for (const schedule of asking) {
      rows(
        this.sql,
        `INSERT INTO tools_asks (login, integration, app, name, schedule, check_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET name = excluded.name, check_at = excluded.check_at`,
        login,
        integration,
        app,
        name,
        schedule.name,
        nextLook(schedule, now),
      );
    }
    for (const { schedule } of rows<{ schedule: string }>(
      this.sql,
      "SELECT schedule FROM tools_asks WHERE login = ? AND integration = ? AND app = ?",
      login,
      integration,
      app,
    )) {
      if (!asking.some((s) => s.name === schedule))
        rows(
          this.sql,
          `DELETE FROM tools_asks WHERE ${ONE}`,
          login,
          integration,
          app,
          schedule,
        );
    }
    await this.host.arm(now);
  }

  /** The apps with a schedule that may ask this person. */
  appsOf(login: string): { integration: string; app: string; name: string }[] {
    return rows(
      this.sql,
      "SELECT DISTINCT integration, app, name FROM tools_asks WHERE login = ? ORDER BY integration, app",
      login,
    );
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(check_at) AS at FROM tools_asks",
    ).at;
  }

  /** Every schedule that is due is looked at, and a run that waits is told once. */
  override async sweep(now: number): Promise<void> {
    const due = rows<AskRow>(
      this.sql,
      "SELECT login, integration, app, name, schedule, told FROM tools_asks WHERE check_at <= ? ORDER BY check_at LIMIT ?",
      now,
      BATCH,
    );
    await Promise.all(
      due.map(async (ask) => {
        const key = [
          ask.login,
          ask.integration,
          ask.app,
          ask.schedule,
        ] as const;
        const next = await this.#look(ask, now).catch((e: unknown) => {
          console.warn(
            JSON.stringify({
              tools: "waiting_unread",
              login: ask.login,
              app: ask.app,
              error: messageOf(e).slice(0, 200),
            }),
          );
          // It waits a quarter of an hour at most: an answer that did not come is asked for again within it.
          return now + 2 * SOON_MS;
        });
        if (next === null)
          rows(this.sql, `DELETE FROM tools_asks WHERE ${ONE}`, ...key);
        else
          rows(
            this.sql,
            `UPDATE tools_asks SET check_at = ? WHERE ${ONE}`,
            next,
            ...key,
          );
      }),
    );
  }

  /** Looks at one, and tells its person when it waits for them. When to look next, or null: it asks no more. */
  async #look(ask: AskRow, now: number): Promise<number | null> {
    const schedules = await this.#schedules(this.host.env, ask);
    if (!schedules) return now + LATER_MS;
    const schedule = schedules.find((s) => s.name === ask.schedule);
    if (!schedule) return null;
    if (schedule.waiting && schedule.waiting !== ask.told) {
      rows(
        this.sql,
        `UPDATE tools_asks SET told = ? WHERE ${ONE}`,
        schedule.waiting,
        ask.login,
        ask.integration,
        ask.app,
        ask.schedule,
      );
      await this.#push.send(ask.login, {
        title: "An automation needs your OK",
        body: "Tap to allow or deny. It waits 15 minutes.",
        path: "/",
        tag: `waits:${schedule.waiting}`,
      });
    }
    // One that is due and has not begun is looked at again, not at once.
    return Math.max(nextLook(schedule, now), now + SOON_MS);
  }
}
