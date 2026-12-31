// The page of one app that is managed from here: what the integration's own administration pages would be opened for.
//
//   Managed  {id, name, canManage, access: Access, groups?, schedules: [Schedule], webhooks: [Webhook]}
import { json } from "../shared/http.ts";
import { accessOf, groupsOf, setAccess } from "./access.ts";
import { type Asked, appPath, ask, askList, idOf, need, READ } from "./call.ts";
import {
  declared,
  nameOf,
  noteAsks,
  runSchedule,
  schedulesOf,
  setSchedule,
} from "./schedules.ts";
import { retryWebhook, setWebhook, webhooksOf } from "./webhooks.ts";

export async function managedApp(asked: Asked, id: string): Promise<Response> {
  const path = appPath(asked.organization, id);
  const [app, access, schedules, hooks, sources, made] = await Promise.all([
    ask(asked, "GET", path, READ),
    ask(asked, "GET", `${path}/access`, READ),
    schedulesOf(asked, asked.organization, id),
    declared(asked, `${path}/webhook-definitions`),
    askList(asked, `${path}/webhook-sources`, READ),
    askList(asked, `${path}/webhooks`, READ),
  ]);
  const canManage = access.canManage === true;
  const name = nameOf(app, id);
  await noteAsks(asked, { id, name }, schedules);
  return json({
    id: need(asked, idOf(app.id)),
    name,
    canManage,
    access: accessOf(asked, access),
    ...(canManage
      ? {
          groups: (await groupsOf(asked)).groups.map((g) => ({
            id: g.id,
            name: g.name,
          })),
        }
      : {}),
    schedules,
    webhooks: webhooksOf(asked, app, hooks, sources, made),
  });
}

/** A change of an app is answered with its page as it is then. */
const changed =
  <Ids extends readonly string[]>(
    change: (
      asked: Asked,
      app: string,
      ...ids: Ids
    ) => Promise<Response | null | void>,
  ) =>
  async (asked: Asked, app: string, ...ids: Ids): Promise<Response> =>
    (await change(asked, app, ...ids)) ?? managedApp(asked, app);

export const changeAccess = changed(setAccess);
export const changeSchedule = changed(setSchedule);
export const startSchedule = changed(runSchedule);
export const changeWebhook = changed(setWebhook);
export const restartWebhook = changed(retryWebhook);
