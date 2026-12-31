// What waits for the person at the tools server, read and answered in the app: an agent's call that asks first, and a
// scheduled run that does.
import { isObject } from "@clankerlabs/common/core/values";
import { clean, fieldsOf } from "../shared/fields.ts";
import { fail, json } from "../shared/http.ts";
import { at, type JsonObject, list, string } from "../shared/json.ts";
import { ID_RE, type Session, ToolsFailure } from "./session.ts";

type Answer =
  | { action: "decline" }
  | { action: "accept"; content: JsonObject; _meta?: { persist: string } };

/** Over: somebody answered it, or it is not there (any more). */
const overAs = (
  view: unknown,
): { status: "answered" | "unavailable" } | null => {
  const status = at(view, "status");
  return status === "answered" || status === "unavailable" ? { status } : null;
};

/** What waits for the person, as the app shows it: all of what the call was given, and every field that is asked. */
function pendingOf(view: unknown): object | null {
  const request = at(view, "request");
  const asked = at(request, "elicitation");
  const fields = fieldsOf(at(asked, "requestedSchema"));
  if (at(view, "status") !== "pending" || !isObject(asked) || !fields)
    return null;
  const approval = at(request, "status") === "approval-required";
  const { persist, ...terms } = isObject(asked._meta) ? asked._meta : {};
  return {
    status: "pending",
    approval,
    app: clean(at(view, "appName"), 80),
    tool: clean(
      approval
        ? at(request, "invocation", "tool")
        : at(request, "tool", "tool"),
      200,
    ),
    ...(approval
      ? { input: at(request, "invocation", "input") ?? null }
      : { message: string(asked.message) }),
    // Whatever else the server says the person agrees to. It is shown as it is, so nothing is agreed to unseen.
    ...(Object.keys(terms).length ? { terms } : {}),
    fields,
    remember: list(persist).filter(
      (x) => typeof x === "string" && x.length <= 64,
    ),
  };
}

/** Where a scheduled run of the person's own waits there. */
export const runAt = (session: Session, id: string): string =>
  `${session.organization}/scheduled-runs/${id}/approval`;

/** Where an agent's request waits: it is named with the session and the grant it came with. Null when it is not. */
export function requestAt(id: string, query: URLSearchParams): string | null {
  const sessionId = query.get("sessionId") ?? "";
  const grantId = query.get("grantId") ?? "";
  return ID_RE.test(sessionId) && ID_RE.test(grantId)
    ? `/api/mcp/approvals/${id}?${new URLSearchParams({ sessionId, grantId })}`
    : null;
}

/** Reads what waits at `path`, or gives it the person's answer. */
export async function approval(
  session: Session,
  path: string,
  answer?: Answer,
): Promise<Response> {
  const reply = await session.call(
    path,
    answer && { body: { response: answer } },
  );
  if (answer)
    console.log(
      JSON.stringify({
        tools: "approval",
        login: session.login,
        outcome: reply.ok ? answer.action : `refused:${reply.status}`,
      }),
    );
  if (reply.status === 400 || reply.status === 422)
    return fail(
      400,
      "invalid_input",
      "that answer was not accepted: look at the fields again",
    );
  // Not a request of theirs, or none any more: the server says no more than that, and neither does this.
  if ([401, 403, 404].includes(reply.status))
    return json({ status: "unavailable" });
  if (!reply.ok)
    throw new ToolsFailure(
      `did not answer about the approval (${reply.status})`,
    );
  const shown = overAs(reply.data) ?? (answer ? null : pendingOf(reply.data));
  if (!shown) throw new ToolsFailure("asked something this server cannot show");
  return json(shown);
}

/** The person's answer, from the app's `{action, content?, remember?}`. */
export function answerTo(
  session: Session,
  path: string,
  { action, content = {}, remember }: JsonObject,
): Promise<Response> | Response {
  if (action === "decline") return approval(session, path, { action });
  if (
    action !== "accept" ||
    !isObject(content) ||
    (remember !== undefined && typeof remember !== "string")
  )
    return fail(
      400,
      "bad_answer",
      "`action` is accept or decline, `content` the fields that were asked",
    );
  return approval(session, path, {
    action,
    content,
    ...(remember ? { _meta: { persist: remember } } : {}),
  });
}
