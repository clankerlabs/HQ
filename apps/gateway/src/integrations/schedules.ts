// An app's timers, with how each stands for the person who asks.
//
//   Schedule  {name, shared, on, ask, every? | cron?, timezone?, nextAt, running, waiting, needsAccount, last?}
//
// `shared` runs for everyone and is a manager's; otherwise it is the person's own. `waiting` is the run that asks them
// something.
import { isObject } from "@clankerlabs/common/core/values";
import { authStore } from "../auth/client.ts";
import { clean } from "../shared/fields.ts";
import { fail } from "../shared/http.ts";
import { at, type JsonObject } from "../shared/json.ts";
import { isHosted } from "../tools/settings.ts";
import {
  type Asked,
  appPath,
  ask,
  askList,
  audit,
  call,
  CHANGE,
  type Connected,
  idOf,
  NAME_MAX,
  objectsOf,
  type Organization,
  READ,
  refusalOf,
} from "./call.ts";

const RUNS_READ = 20;

export interface Schedule {
  readonly name: string;
  readonly shared: boolean;
  readonly on: boolean;
  /** Each run asks its person first. */
  readonly ask: boolean;
  /** Milliseconds between two runs. */
  readonly every?: number;
  readonly cron?: string;
  readonly timezone?: string;
  readonly nextAt: string | null;
  readonly running: boolean;
  readonly waiting: string | null;
  readonly needsAccount: boolean;
  readonly last?: { readonly status: string; readonly at: string | null };
}

export const isoTime = (value: unknown): string | null => {
  const time =
    typeof value === "string" || typeof value === "number"
      ? new Date(value)
      : null;
  return time && Number.isFinite(time.getTime()) ? time.toISOString() : null;
};

/** What an app declares, or nothing yet: one whose account is not connected cannot be asked (409). */
export async function declared(
  from: Connected,
  path: string,
): Promise<JsonObject[]> {
  const answer = await call(from, "GET", path);
  if (answer.status === 409) return [];
  if (!answer.ok) throw refusalOf(from, answer, READ);
  return objectsOf(from, answer.body);
}

function scheduleOf(
  name: string,
  definition: JsonObject,
  runs: readonly JsonObject[],
): Schedule {
  const settings = isObject(definition.settings) ? definition.settings : null;
  const own = settings ? runs.filter((r) => r.scheduleId === settings.id) : [];
  const last = own.find((r) => r.finishedAt);
  const shared = definition.scope === "app";
  return {
    name,
    shared,
    on: settings?.enabled === true,
    // One that was never turned on would ask: running unasked is chosen, not fallen into.
    ask: !shared && (!settings || settings.approvalMode === "browser"),
    ...(at(definition, "timing", "kind") === "cron"
      ? {
          cron: clean(at(definition, "timing", "calendar", "expression"), 100),
          timezone: clean(at(definition, "timing", "calendar", "timezone"), 60),
        }
      : { every: Number(at(definition, "timing", "milliseconds")) || 0 }),
    nextAt: settings?.enabled ? isoTime(settings.nextAt) : null,
    running: !!settings?.activeRun,
    waiting: idOf(own.find((r) => r.status === "awaiting-approval")?.id),
    needsAccount: !!(settings?.accountRequired || settings?.reconnectAccount),
    ...(last
      ? {
          last: {
            status: clean(last.status, 32),
            at: isoTime(last.finishedAt),
          },
        }
      : {}),
  };
}

const definitionsOf = (
  from: Connected,
  organization: Organization,
  app: string,
): Promise<JsonObject[]> =>
  declared(from, `${appPath(organization, app)}/schedules/definitions`);

export async function schedulesOf(
  from: Connected,
  organization: Organization,
  app: string,
): Promise<Schedule[]> {
  const [definitions, runs] = await Promise.all([
    definitionsOf(from, organization, app),
    askList(
      from,
      `${organization.path}/scheduled-runs?app=${encodeURIComponent(app)}&limit=${RUNS_READ}`,
      READ,
    ),
  ]);
  return definitions.flatMap((d) => {
    const name = idOf(d.name);
    return name ? [scheduleOf(name, d, runs)] : [];
  });
}

/**
 * Which of an app's timers may ask this person something: looked at when they are due (src/tools/asks.ts). Only the tools
 * server this host runs is answered in the app.
 */
export async function noteAsks(
  { env, server, person }: Asked,
  app: { readonly id: string; readonly name: string },
  schedules: readonly Schedule[],
): Promise<void> {
  if (isHosted(env, server.url))
    await authStore(env).scheduleAsks.note(
      { login: person.login, integration: server.name, app: app.id },
      app.name,
      schedules,
    );
}

/** Turns a timer on or off; the answer is a refusal, or null when it was done. */
export async function setSchedule(
  asked: Asked,
  app: string,
  name: string,
): Promise<Response | null> {
  const { body, organization, person, server } = asked;
  if (
    typeof body.on !== "boolean" ||
    !(body.ask === undefined || typeof body.ask === "boolean")
  )
    return fail(
      400,
      "invalid_input",
      "`on`, and `ask`: whether each run asks first",
    );
  // The app's own schedule, for everyone, is asked for differently from a person's of the same name.
  const shared =
    (await definitionsOf(asked, organization, app)).find((d) => d.name === name)
      ?.scope === "app";
  await ask(
    asked,
    "PATCH",
    `${appPath(organization, app)}/schedules/${encodeURIComponent(name)}`,
    CHANGE,
    {
      enabled: body.on,
      ...(shared ? { scope: "app" } : {}),
      ...(body.ask === undefined
        ? {}
        : { approvalMode: body.ask ? "browser" : "automatic" }),
    },
  );
  audit(server.name, person.login, body.on ? "schedule_on" : "schedule_off", {
    app,
  });
  return null;
}

/** Runs a timer once, now. */
export async function runSchedule(
  asked: Asked,
  app: string,
  name: string,
): Promise<void> {
  await ask(
    asked,
    "POST",
    `${appPath(asked.organization, app)}/schedules/${encodeURIComponent(name)}/run`,
    CHANGE,
  );
  audit(asked.server.name, asked.person.login, "schedule_run", { app });
}

/** The name an app goes by. */
export const nameOf = (app: JsonObject, id: string): string =>
  clean(app.name, NAME_MAX) || id;
