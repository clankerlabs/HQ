// What was used at an integration: its last calls, a page at a time. A manager's list is everyone's.
//
//   Call  {id, at, app, tool, who, status}
import { clean } from "../shared/fields.ts";
import { json } from "../shared/http.ts";
import { at, type JsonObject } from "../shared/json.ts";
import { type Asked, ask, idOf, NAME_MAX, objectsOf, READ } from "./call.ts";
import { isoTime } from "./schedules.ts";

const CALLS_PER_PAGE = 50;
const CALL_STATUSES: readonly string[] = [
  "succeeded",
  "failed",
  "denied",
  "expired",
  "awaiting-approval",
];

function callOf(call: JsonObject) {
  const id = idOf(call.id);
  const time = isoTime(call.startedAt);
  if (!id || !time) return null;
  return {
    id,
    at: time,
    app: clean(at(call, "app", "name"), NAME_MAX),
    tool: clean(call.tool, 200),
    who: clean(at(call, "member", "name"), NAME_MAX),
    status: clean(call.status, 32),
  };
}

export async function activity(asked: Asked): Promise<Response> {
  const query = new URLSearchParams({
    range: "30d",
    limit: String(CALLS_PER_PAGE),
  });
  const given = asked.url.searchParams;
  for (const name of ["app", "cursor"]) {
    const id = idOf(given.get(name));
    if (id) query.set(name, id);
  }
  const status = given.get("status") ?? "";
  if (CALL_STATUSES.includes(status)) query.set("status", status);
  const page = await ask(
    asked,
    "GET",
    `${asked.organization.path}/tool-calls?${query}`,
    READ,
  );
  return json({
    calls: objectsOf(asked, page.items).flatMap((c) => callOf(c) ?? []),
    next: idOf(page.next),
  });
}
