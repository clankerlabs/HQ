// A webhook that is made by hand at a service: what is left to do there, in the app's words.
import { isObject } from "@clankerlabs/common/core/values";
import { fieldsOf } from "../shared/fields.ts";
import { fail, json, noContent } from "../shared/http.ts";
import { at, type JsonObject, string } from "../shared/json.ts";
import type { ToolsAnswer } from "./admin.ts";
import { type Session, took, ToolsFailure } from "./session.ts";

const INSTRUCTIONS_MAX = 8000;

function setupOf(view: unknown): object {
  const address = string(at(view, "subscription", "callbackUrl"));
  switch (at(view, "step")) {
    case "done":
      return { step: "done" };
    case "remove":
      return { step: "remove", address };
    case "configure": {
      const fields = fieldsOf(at(view, "stateSchema"));
      if (!fields) break;
      const secret =
        at(view, "signingSecret", "source") === "executor"
          ? { secret: string(at(view, "signingSecret", "value")) }
          : { asksSecret: true };
      return {
        step: "set",
        instructions: string(at(view, "instructions")).slice(
          0,
          INSTRUCTIONS_MAX,
        ),
        address,
        revision: at(view, "revision"),
        fields,
        ...secret,
      };
    }
  }
  throw new ToolsFailure(
    "asked something about a webhook that this server cannot show",
  );
}

/** Not a webhook of the person's, or none any more. */
const isGone = ({ status }: ToolsAnswer): boolean =>
  [401, 403, 404].includes(status);
const webhookAt = (session: Session, app: string, id: string): string =>
  `${session.organization}/webhook-setup/${app}/${id}`;

/** Why a change of a webhook was not taken, or null when it was. One that is not there any more needs no change. */
function refusedChange(answer: ToolsAnswer): Response | null {
  if (answer.status === 400 || answer.status === 422)
    return fail(
      400,
      "invalid_input",
      "that was not accepted: look at it again",
    );
  if (answer.status === 409)
    return fail(
      409,
      "changed_meanwhile",
      "this changed meanwhile: open it again",
    );
  if (!isGone(answer)) took(answer, "take the change of a webhook");
  return null;
}

export async function webhookSetup(
  session: Session,
  app: string,
  id: string,
): Promise<Response> {
  const view = await session.call(webhookAt(session, app, id));
  if (isGone(view)) return fail(404, "not_found", "no such webhook of yours");
  return json(setupOf(took(view, "say how a webhook is set up")));
}

/** It was made at the service. */
export async function finishWebhook(
  session: Session,
  app: string,
  id: string,
  { values, revision, secret }: JsonObject,
): Promise<Response> {
  if (
    !isObject(values) ||
    typeof revision !== "string" ||
    (secret !== undefined && typeof secret !== "string")
  )
    return fail(
      400,
      "invalid_input",
      "`values`, `revision`, and the service's `secret` where it gives one",
    );
  const given = { revision, state: values, ...(secret ? { secret } : {}) };
  return (
    refusedChange(
      await session.call(webhookAt(session, app, id), { body: given }),
    ) ?? webhookSetup(session, app, id)
  );
}

export const stopWebhook = async (
  session: Session,
  app: string,
  id: string,
): Promise<Response> =>
  refusedChange(
    await session.call(webhookAt(session, app, id), { method: "DELETE" }),
  ) ?? noContent();

/** And it was removed at the service. */
export const webhookRemoved = async (
  session: Session,
  app: string,
  id: string,
): Promise<Response> =>
  refusedChange(
    await session.call(`${webhookAt(session, app, id)}/confirm-removal`, {
      body: {},
    }),
  ) ?? webhookSetup(session, app, id);
