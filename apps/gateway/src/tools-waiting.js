// A run of a connector's own schedule that asks its person first. It waits at the tools server this host runs, for a
// quarter of an hour, and that server tells nobody. So this gateway looks when one is due, sends an alert, and lists
// what waits for the app's Home, where it is answered like any question (`/tools/runs/<run>`, src/tools-person.js).
//
//   GET /tools/waiting    {waiting: [{run, app, name, schedule}]}: what waits for the caller now. `app` is the connector's
//                         id, `name` what it is called
//
// Which schedules may ask whom, and when to look next, is kept by the Auth object: src/tools-asks.js.

import { integrationConnection } from "./connect.js";
import { READ, ask, idOf, need, seg } from "./integration-call.js";
import { schedulesOf } from "./integrations-manage.js";
import { asking, waiting } from "./tools-asks.js";

/** The person's schedules of one app, as they are there now, or null when their connection does not reach it. */
async function lookAt(env, { login, integration, app }) {
  const conn = await integrationConnection(env, login, integration);
  if (conn.state !== "ok") return null;
  const { organization } = await ask(conn, "GET", "/context", READ);
  return schedulesOf(conn, { at: `/organizations/${seg(need(conn, idOf(organization)))}` }, app);
}
waiting.schedules = lookAt;

/** What waits for the person now. An app that cannot be read is left out: what else waits is still shown. */
export async function waitingFor(env, login, apps) {
  const each = await Promise.all(
    apps.map(async (row) => {
      const there = await lookAt(env, { ...row, login }).catch(() => null);
      return asking(there ?? []).flatMap((s) => (s.waiting ? [{ run: s.waiting, app: row.app, name: row.name, schedule: s.name }] : []));
    }),
  );
  return each.flat();
}
