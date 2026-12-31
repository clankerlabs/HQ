// An app's webhooks, at every account it is for.
//
//   Webhook  {name, account, accountLabel, settings: {fields | null} | null, id?, status?, failed?}
//
// `id` once it is made; no `settings`: it is over, and only has to be removed at the service. `fields` null: they cannot be
// drawn.
import { isObject } from "@clankerlabs/common/core/values";
import { clean, fieldsOf, type FormField } from "../shared/fields.ts";
import { fail } from "../shared/http.ts";
import { at, type JsonObject } from "../shared/json.ts";
import {
  type Asked,
  appPath,
  ask,
  askList,
  audit,
  CHANGE,
  type Connected,
  idOf,
  NAME_MAX,
  need,
  READ,
} from "./call.ts";

interface MadeWebhook {
  readonly id: string;
  readonly status: string;
  readonly failed: boolean;
}
export interface Webhook extends Partial<MadeWebhook> {
  readonly name: string;
  readonly account: unknown;
  readonly accountLabel: string;
  readonly settings: { readonly fields: readonly FormField[] | null } | null;
}

/** The fields of a webhook, each with what was filled in before. */
function filledFields(
  definition: JsonObject,
  config: unknown,
): FormField[] | null {
  const fields = fieldsOf(definition.configSchema);
  return (
    fields?.map((f) =>
      isObject(config) && config[f.name] !== undefined
        ? { ...f, value: config[f.name] }
        : f,
    ) ?? null
  );
}

/**
 * Every webhook an app declares, at every account (`sources`) it is for, with what was `made` of it there. One that was
 * replaced or turned off stays until the person says it is gone at the service too, so it is a row of its own.
 */
export function webhooksOf(
  from: Connected,
  app: JsonObject,
  definitions: readonly JsonObject[],
  sources: readonly JsonObject[],
  made: readonly JsonObject[],
): Webhook[] {
  const madeOf = (hook: JsonObject): MadeWebhook => ({
    id: need(from, idOf(hook.id)),
    status: clean(hook.status, 32),
    failed: typeof hook.failure === "string",
  });
  return sources.flatMap((source) =>
    definitions.flatMap((definition) => {
      const name = idOf(definition.name);
      if (
        !name ||
        at(
          app,
          "requirements",
          "accounts",
          String(definition.account),
          "definition",
          "name",
        ) !== source.providerName
      )
        return [];
      const place = {
        name,
        account: source.account,
        accountLabel: clean(source.label, NAME_MAX),
      };
      const hooks = made.filter(
        (h) =>
          h.name === name &&
          h.sourceAccount === source.account &&
          h.status !== "stopped",
      );
      const current = hooks.find((h) => h.status !== "disabled");
      return [
        {
          ...place,
          settings: {
            fields: filledFields(definition, at(source, "config", name)),
          },
          ...(current ? madeOf(current) : {}),
        },
        ...hooks
          .filter((h) => h.status === "disabled")
          .map((h) => ({ ...place, settings: null, ...madeOf(h) })),
      ];
    }),
  );
}

/** Saves what a webhook asks for; the answer is a refusal, or null when it was done. */
export async function setWebhook(
  asked: Asked,
  app: string,
  name: string,
): Promise<Response | null> {
  const { body, organization, person, server } = asked;
  const account = idOf(body.account);
  if (!account || !isObject(body.values))
    return fail(
      400,
      "invalid_input",
      "`account`, and `values`, what the webhook asks for",
    );
  const path = `${appPath(organization, app)}/webhook-sources`;
  const source = (await askList(asked, path, READ)).find(
    (s) => s.account === account,
  );
  if (!source) return fail(404, "not_found", "that app has no such account");
  await ask(
    asked,
    "PUT",
    `${path}/${encodeURIComponent(account)}/config`,
    CHANGE,
    {
      config: {
        ...(isObject(source.config) ? source.config : {}),
        [name]: body.values,
      },
    },
  );
  audit(server.name, person.login, "webhook_set", { app });
  return null;
}

export async function retryWebhook(
  asked: Asked,
  app: string,
  id: string,
): Promise<void> {
  await ask(
    asked,
    "POST",
    `${appPath(asked.organization, app)}/webhooks/${encodeURIComponent(id)}/reconcile`,
    CHANGE,
  );
  audit(asked.server.name, asked.person.login, "webhook_retried", { app });
}
