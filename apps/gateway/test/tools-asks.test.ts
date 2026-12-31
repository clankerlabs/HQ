// When a connector's schedule that asks first is looked at, and that a run which waits is told once (src/tools/asks.ts):
// the Auth object's part over an in-memory SQLite. That its alarm reaches the tools server is tools-person.test.ts.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { standIn } from "@clankerlabs/common/testing";
import { ScheduleAsksStore } from "../src/tools/asks.ts";
import { mayAsk } from "../src/tools/waiting.ts";
import { AUTH_MIGRATIONS } from "../src/auth/migrations.ts";
import { migrate } from "../src/shared/sql.ts";
import { objectStorage } from "./objects.ts";
import type { Schedule } from "../src/integrations/schedules.ts";

const MIN = 60_000;
const T0 = Date.parse("2026-12-30T09:00:00Z");
const daily = (more: Partial<Schedule> = {}): Schedule => ({
  name: "digest",
  on: true,
  ask: true,
  shared: false,
  running: false,
  waiting: null,
  needsAccount: false,
  nextAt: new Date(T0 + MIN).toISOString(),
  ...more,
});

async function setup(t: TestContext, schedules: Schedule[]) {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const storage = objectStorage();
  migrate(standIn(storage), AUTH_MIGRATIONS);
  const o = {
    sent: 0,
    now: schedules as Schedule[] | Error | null,
    next: () => asks.nextDue()!,
    put: (list: Schedule[]) =>
      asks.note(
        { login: "ada", integration: "tools", app: "app_a" },
        "Mail",
        list,
      ),
    look: (at: number) => asks.sweep(at),
  };
  const read = async () => {
    if (o.now instanceof Error) throw o.now;
    return o.now && o.now.filter(mayAsk);
  };
  const asks = new ScheduleAsksStore(
    { env: standIn({}), storage: standIn(storage), arm: async () => {} },
    { send: async () => (o.sent++, 1) },
    read,
  );
  await o.put(schedules);
  return o;
}

test("it is looked at just after it is due, soon again while it runs, and a run that waits is told once", async (t) => {
  const o = await setup(t, [daily()]);
  assert.equal(o.next(), T0 + MIN + 10_000);
  await o.look(T0);
  assert.equal(o.next(), T0 + MIN + 10_000, "not before");
  const due = o.next();
  o.now = [daily({ running: true })];
  await o.look(due);
  assert.deepEqual([o.sent, o.next()], [0, due + 30_000]);
  o.now = [
    daily({
      running: true,
      waiting: "srun_1",
      nextAt: new Date(T0 + 24 * 60 * MIN).toISOString(),
    }),
  ];
  await o.look(due + 30_000);
  assert.deepEqual([o.sent, o.next()], [1, T0 + 24 * 60 * MIN + 10_000]);
  await o.look(o.next());
  assert.equal(o.sent, 1, "the same run is not told again");
  o.now = [daily({ waiting: "srun_2" })];
  await o.look(o.next());
  assert.equal(o.sent, 2);
});

test("one that cannot be read is tried again within the run's quarter of an hour; one that asks no more is forgotten", async (t) => {
  const o = await setup(t, [daily()]);
  const due = o.next();
  o.now = new Error("down");
  await o.look(due);
  assert.equal(o.next(), due + MIN);
  o.now = null; // the person's connection there has ended: looked at again later
  await o.look(due + MIN);
  assert.equal(o.next(), due + 61 * MIN);
  o.now = [daily({ on: false })];
  await o.look(o.next());
  assert.equal(o.next(), null);
  for (const none of [{ ask: false }, { shared: true }, { on: false }]) {
    await o.put([daily()]);
    await o.put([daily(none)]);
    assert.equal(o.next(), null);
  }
});
