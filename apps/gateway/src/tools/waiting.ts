// A run of a connector's own schedule that asks its person first. It waits at the tools server this host runs, for a
// quarter of an hour, and that server tells nobody. So this gateway looks when one is due, sends an alert, and lists what
// waits for the app's Home, where it is answered like any question (`/tools/runs/<run>`, src/tools/routes.ts). Which
// schedules may ask whom, and when to look next, is kept by the Auth object: src/tools/asks.ts.
import { authStore } from "../auth/client.ts";
import { integrationConnection } from "../connect/records.ts";
import type { Env } from "../shared/env.ts";
import { organizationOf } from "../integrations/call.ts";
import { type Schedule, schedulesOf } from "../integrations/schedules.ts";

/** An app of a person's at an integration. */
export interface PersonsApp {
  readonly login: string;
  readonly integration: string;
  readonly app: string;
}

/** The person's schedules of one app that may ask them, as they are there now; null when their connection does not reach it. */
export async function askingSchedules(
  env: Env,
  { login, integration, app }: PersonsApp,
): Promise<Schedule[] | null> {
  const connection = await integrationConnection(env, login, integration);
  if (connection.state !== "ok") return null;
  return (
    await schedulesOf(connection, await organizationOf(connection), app)
  ).filter(mayAsk);
}

/** Turned on, the person's own, and told to ask. */
export const mayAsk = ({ on, ask, shared }: Schedule): boolean =>
  on && ask && !shared;

/** What waits for the person now. An app that cannot be read is left out: what else waits is still shown. */
export async function waitingFor(
  env: Env,
  login: string,
): Promise<{ run: string; app: string; name: string; schedule: string }[]> {
  const apps = await authStore(env).scheduleAsks.appsOf(login);
  const each = await Promise.all(
    apps.map(async ({ integration, app, name }) => {
      const schedules = await askingSchedules(env, {
        login,
        integration,
        app,
      }).catch(() => null);
      return (schedules ?? []).flatMap((s) =>
        s.waiting ? [{ run: s.waiting, app, name, schedule: s.name }] : [],
      );
    }),
  );
  return each.flat();
}
