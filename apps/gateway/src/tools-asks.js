// What the Auth object keeps of the connectors' schedules that may ask their person first (`tools_asks`), and its alarm,
// which looks at each when it is due and sends an alert for a run that waits. What is asked of the tools server for it
// is src/tools-waiting.js, which says why.
//
// A row is written whenever the person's page of a connector is read or changed here (src/integrations-manage.js), and
// goes when the schedule is off or asks no more. It is no copy of a run: whether one waits is asked there each time.

import { pushStoreOp } from "./push.js";

export const WAITING_SCHEMA = `
CREATE TABLE IF NOT EXISTS tools_asks (
  login       TEXT NOT NULL,
  integration TEXT NOT NULL,
  app         TEXT NOT NULL,
  name        TEXT NOT NULL,
  schedule    TEXT NOT NULL,
  check_at    INTEGER NOT NULL,
  told        TEXT,
  PRIMARY KEY (login, integration, app, schedule)
);
CREATE INDEX IF NOT EXISTS tools_asks_check ON tools_asks (check_at);
`;

/** A run begins a moment after it is due, and may work before it asks. */
const AFTER_DUE_MS = 10_000;
const SOON_MS = 30_000;
const LATER_MS = 60 * 60 * 1000;
const AT_ONCE = 20;

/** When to look at a schedule next: soon while it runs, else when it is next due. */
const nextLook = (s, now) => (s.running && !s.waiting ? now + SOON_MS : s.nextAt ? Date.parse(s.nextAt) + AFTER_DUE_MS : now + LATER_MS);
/** Where the alarm finds what asks the tools server: src/tools-waiting.js sets it when it loads (as `outbox`, src/auth.js). */
export const waiting = { schedules: null };
/** Those that may ask their person: turned on, theirs, and told to ask. */
export const asking = (schedules) => schedules.filter((s) => s.on && s.ask && !s.shared);

/** The Auth object's part: what is kept, and what a person's rows are. Null for another op. */
export async function waitingStoreOp(auth, op, a, now) {
  if (op === "waits_put") {
    const key = [a.login, a.integration, a.app];
    const names = asking(a.schedules).map((s) => {
      auth.rows("INSERT INTO tools_asks (login, integration, app, name, schedule, check_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET name = excluded.name, check_at = excluded.check_at", ...key, a.name, s.name, nextLook(s, now));
      return s.name;
    });
    for (const { schedule } of auth.rows("SELECT schedule FROM tools_asks WHERE login = ? AND integration = ? AND app = ?", ...key)) {
      if (!names.includes(schedule)) auth.rows("DELETE FROM tools_asks WHERE login = ? AND integration = ? AND app = ? AND schedule = ?", ...key, schedule);
    }
    await auth.armSweep(now);
    return Response.json({ ok: true });
  }
  if (op === "waits_of") return Response.json(auth.rows("SELECT DISTINCT integration, app, name FROM tools_asks WHERE login = ? ORDER BY integration, app", a.login));
  return null;
}

/** When the Auth object's alarm is needed next for this, or null. */
export const waitingNextLook = (rows) => rows("SELECT MIN(check_at) AS at FROM tools_asks")[0]?.at ?? null;

/** The alarm: every schedule that is due is looked at, and a run that waits is told once. */
export async function waitingCheck(env, auth, now, send = fetch) {
  const due = auth.rows("SELECT * FROM tools_asks WHERE check_at <= ? ORDER BY check_at LIMIT ?", now, AT_ONCE);
  await Promise.all(
    due.map(async (row) => {
      const key = [row.login, row.integration, row.app, row.schedule];
      const where = "WHERE login = ? AND integration = ? AND app = ? AND schedule = ?";
      let next = now + LATER_MS;
      try {
        const there = await waiting.schedules(env, row);
        const s = there && asking(there).find((x) => x.name === row.schedule);
        if (there && !s) return void auth.rows(`DELETE FROM tools_asks ${where}`, ...key);
        // One that is due and has not begun is looked at again, not at once.
        if (s) next = Math.max(nextLook(s, now), now + SOON_MS);
        if (s?.waiting && s.waiting !== row.told) {
          auth.rows(`UPDATE tools_asks SET told = ? ${where}`, s.waiting, ...key);
          await pushStoreOp(auth, "push_send", { login: row.login, note: { title: "An automation needs your OK", body: "Tap to allow or deny. It waits 15 minutes.", path: "/", tag: `waits:${s.waiting}` } }, now, send);
        }
      } catch (e) {
        // It waits a quarter of an hour at most: an answer that did not come is asked for again within it.
        next = now + 2 * SOON_MS;
        console.warn(JSON.stringify({ tools: "waiting_unread", login: row.login, app: row.app, error: String(e?.message ?? e).slice(0, 200) }));
      }
      auth.rows(`UPDATE tools_asks SET check_at = ? ${where}`, next, ...key);
    }),
  );
}
