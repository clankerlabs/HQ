// The workflows of an integration's apps and their runs, as the person who asks.
//
//   Workflow  {app, appName, name, description, input}
//   Run       {id, app, workflow, status, createdAt, error?}
//
// STARTING ONCE. The `Idempotency-Key` goes on as the run's own `key` (hashed with the login, so two people never share
// one), and the integration answers the run that key started the first time; the announcement's id is the run's, and the
// board answers a repeated id with the message that landed. So a repeat starts nothing and posts nothing.
import { isObject } from "@clankerlabs/common/core/values";
import { authStore } from "../auth/client.ts";
import { type AskBoard, postingIn } from "../board/call.ts";
import { utf8, sha256 } from "../shared/encoding.ts";
import { clean } from "../shared/fields.ts";
import { fail, json } from "../shared/http.ts";
import { at, type JsonObject, readJson } from "../shared/json.ts";
import { CHANNEL_NAME } from "../shared/names.ts";
import { isHosted } from "../tools/settings.ts";
import { type App, byAppAndName, fromEachApp } from "./apps.ts";
import {
  type Asked,
  appPath,
  ask,
  askList,
  audit,
  IntegrationError,
  idOf,
  NAME_MAX,
  need,
  objectsOf,
  type Organization,
  READ,
  RUN,
} from "./call.ts";
import { isoTime } from "./schedules.ts";

export const RUN_LIMIT = 10;
const RUN_WINDOW_MS = 10 * 60 * 1000;
const INPUT_MAX_BYTES = 16 * 1024;
const MAX_INPUT_FIELDS = 20;
const MAX_WORKFLOWS = 200;
const RUNS_PER_APP = 20;
const MAX_RUNS = 50;
const MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MESSAGE_ID_MAX = 128;
const KEY_RE = /^[\x21-\x7e]{1,128}$/;

/** A run's status, in the API's own words: the first four are still going, the last three are how it ended. */
export const RUN_STATUSES = [
  "queued",
  "running",
  "waiting",
  "paused",
  "complete",
  "errored",
  "terminated",
] as const;
type RunStatus = (typeof RUN_STATUSES)[number];
const isRunStatus = (value: unknown): value is RunStatus =>
  RUN_STATUSES.some((s) => s === value);

interface Run {
  readonly id: string;
  readonly app: string;
  readonly workflow: string;
  readonly status: RunStatus;
  readonly createdAt: string;
  readonly error?: string;
}
interface InputField {
  readonly name: string;
  readonly type: string;
  readonly description: string;
  readonly required: boolean;
}
interface Workflow {
  readonly app: string;
  readonly appName: string;
  readonly name: string;
  readonly description: string;
  readonly input: { readonly fields: readonly InputField[] } | null;
}

/** A workflow's name is its app's own words, spaces and all, and is only ever sent as a field. */
const isWorkflowName = (value: unknown): value is string =>
  typeof value === "string" &&
  /^(?!\.{1,2}$)\P{Cc}{1,200}$/u.test(value) &&
  value.trim() !== "";

/** A JSON Schema object's fields as a short list; null when it declares none. */
export function inputSummary(schema: unknown): Workflow["input"] {
  const properties = at(schema, "properties");
  if (!isObject(properties)) return null;
  const required = at(schema, "required");
  const fields = Object.entries(properties)
    .filter(([name]) => /^\P{Cc}{1,64}$/u.test(name))
    .slice(0, MAX_INPUT_FIELDS)
    .map(([name, definition]) => {
      const type = at(definition, "type");
      return {
        name,
        type:
          clean(
            Array.isArray(type)
              ? type.filter((t) => typeof t === "string").join("|")
              : type,
            32,
          ) || "string",
        description: clean(at(definition, "description"), 200),
        required: Array.isArray(required) && required.includes(name),
      };
    });
  return fields.length ? { fields } : null;
}

function runOf(run: JsonObject): Run | null {
  const id = idOf(run.id);
  const app = idOf(run.app);
  const createdAt = isoTime(run.createdAt);
  const { status } = run;
  if (!id || !app || !createdAt || !isRunStatus(status)) return null;
  const error =
    status === "errored" ? clean(at(run, "failure", "message"), 300) : "";
  return {
    id,
    app,
    workflow: clean(run.workflow, NAME_MAX),
    status,
    createdAt,
    ...(error ? { error } : {}),
  };
}

const runsPath = (organization: Organization, app: string): string =>
  `${appPath(organization, app)}/workflow-runs`;

async function workflowsOf(asked: Asked, app: App): Promise<Workflow[]> {
  // An app that still needs an account has no workflows to run: the API refuses the list (409), so it is not asked.
  if (app.needs.some((n) => !n.connected)) return [];
  const workflows = await askList(
    asked,
    `${appPath(asked.organization, app.id)}/workflows`,
    READ,
  );
  return workflows.flatMap(({ name, description, inputSchema }) =>
    isWorkflowName(name)
      ? [
          {
            app: app.id,
            appName: app.name,
            name,
            description: clean(description, 300),
            input: inputSummary(inputSchema),
          },
        ]
      : [],
  );
}

/** Every app's workflows; `unread` names the apps that did not answer, so a list is never quietly shorter than it is. */
export async function listWorkflows(asked: Asked): Promise<Response> {
  const { found, unread } = await fromEachApp(asked, (app) =>
    workflowsOf(asked, app),
  );
  return json({
    workflows: found.sort(byAppAndName).slice(0, MAX_WORKFLOWS),
    unread,
  });
}

/** Every app's runs, newest first. */
export async function listRuns(asked: Asked): Promise<Response> {
  const { found, unread } = await fromEachApp(asked, async (app) => {
    const page = await ask(
      asked,
      "GET",
      `${runsPath(asked.organization, app.id)}?limit=${RUNS_PER_APP}`,
      RUN,
    );
    return objectsOf(asked, page.items).flatMap((r) => runOf(r) ?? []);
  });
  return json({
    runs: found
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, MAX_RUNS),
    unread,
  });
}

export async function stopRun(
  asked: Asked,
  app: string,
  run: string,
): Promise<Response> {
  const ended = await ask(
    asked,
    "POST",
    `${runsPath(asked.organization, app)}/${encodeURIComponent(run)}/terminate`,
    RUN,
    {},
  );
  audit(asked.server.name, asked.person.login, "run_stopped", { run });
  return json(need(asked, runOf(ended)));
}

/** A workflow's name as it appears in a chat message: one line, no `@` (a mention would dispatch an agent), no markup that reads as a link. */
export const messageName = (name: string, fallback: string): string =>
  clean(name, NAME_MAX)
    .replace(/[@[\]()<>`*_~|\\]/g, "")
    .trim() || fallback;

/**
 * Posts the announcement of a run that has started, as the person. Never throws: the run exists whether or not the board
 * took the message, so a board that cannot be reached is an unposted announcement beside the run (`posted: false`), never a
 * failed launch that a retry would repeat.
 */
export async function announceRun(
  board: AskBoard,
  message: {
    readonly channel: string;
    readonly threadId: string | null;
    readonly text: string;
    readonly id: string;
  },
): Promise<{ posted: boolean; status: number; message: unknown }> {
  const { channel, threadId, text, id } = message;
  try {
    const response = await board(
      "POST",
      "/messages",
      threadId ? { re: threadId, text, id } : { channel, text, id },
    );
    if (response.ok)
      return {
        posted: true,
        status: response.status,
        message: at(await readJson(response), "message") ?? null,
      };
    await response.body?.cancel();
    return { posted: false, status: response.status, message: null };
  } catch {
    return { posted: false, status: 502, message: null };
  }
}

/** What a request to start a run asks for, or its refusal. */
interface RunAsked {
  readonly app: string;
  readonly workflow: string;
  readonly channel: string;
  readonly threadId: string | null;
  readonly input: JsonObject;
  readonly key: string;
}
export function runAsked(
  body: JsonObject,
  key: string | null,
): RunAsked | Response {
  const app = idOf(body.app);
  const { workflow, channel, input = {} } = body;
  const threadId = body.threadId || null;
  if (!app || !isWorkflowName(workflow))
    return fail(400, "bad_workflow", "`app` and `workflow` name what to run");
  if (typeof channel !== "string" || !CHANNEL_NAME.test(channel))
    return fail(
      400,
      "bad_channel",
      "`channel` names the board channel the run is announced in",
    );
  if (
    threadId !== null &&
    !(typeof threadId === "string" && MESSAGE_ID_RE.test(threadId))
  )
    return fail(
      400,
      "bad_thread",
      "`threadId` names a message of that channel",
    );
  if (!isObject(input ?? {}))
    return fail(
      400,
      "bad_input",
      "`input` is an object of the workflow's fields",
    );
  if (utf8(JSON.stringify(input ?? {})).length > INPUT_MAX_BYTES)
    return fail(
      413,
      "too_large",
      `\`input\` is at most ${INPUT_MAX_BYTES} bytes`,
    );
  if (!key || !KEY_RE.test(key))
    return fail(
      400,
      "bad_idempotency_key",
      "`Idempotency-Key` is needed: 1 to 128 visible characters, no spaces",
    );
  return {
    app,
    workflow,
    channel,
    threadId,
    input: isObject(input) ? input : {},
    key,
  };
}

/** Starts the run and says so in the channel (or thread), as the person. `appOrigin` is where the web app is, for the link. */
export async function startRun(
  asked: Asked,
  wanted: RunAsked,
  board: AskBoard,
  appOrigin: string,
): Promise<Response> {
  const { env, organization, person, server } = asked;
  const { login } = person;
  // The person must be able to post where the run is announced: the board is asked, as them, before anything is started. A
  // board or a channel that is not theirs is the same refusal.
  const posting = await postingIn(board, wanted.channel);
  if (posting !== "allowed")
    return fail(
      posting === "missing" ? 404 : 403,
      posting === "missing" ? "no_channel" : "not_allowed",
      "no such channel for you",
    );

  // The hit RESERVES one run of the window (so runs asked for together cannot all find room); it is given back by any start
  // that did not happen.
  const { limits } = authStore(env);
  const limitKey = `integration-run:${login}`;
  const hit = await limits.hit(limitKey, {
    limit: RUN_LIMIT,
    window_ms: RUN_WINDOW_MS,
  });
  if (!hit.ok)
    throw new IntegrationError(
      429,
      "rate_limited",
      `at most ${RUN_LIMIT} runs every ${RUN_WINDOW_MS / 60_000} minutes`,
      { retry_after_s: hit.retry_after_s },
    );
  const started = await sha256(`${login}\0${wanted.key}`)
    .then((key) =>
      ask(asked, "POST", runsPath(organization, wanted.app), RUN, {
        workflow: wanted.workflow,
        input: wanted.input,
        key,
      }),
    )
    .then((answer) => need(asked, runOf(answer)))
    .catch(async (e: unknown) => {
      await limits.release(limitKey, hit.id);
      throw e;
    });
  audit(server.name, login, "started", {
    workflow: wanted.workflow,
    run: started.id,
  });

  // The run is already started: a failure to post is reported beside it, never instead of it.
  const place = isHosted(env, server.url)
    ? ""
    : ` on ${messageName(server.label, server.name)}`;
  const what = `Started ${messageName(wanted.workflow, "an automation")}${place}`;
  const announced = await announceRun(board, {
    channel: wanted.channel,
    threadId: wanted.threadId,
    text: appOrigin
      ? `${what}: [see its progress](${appOrigin}/you/automations)`
      : what,
    id: `run-${started.id}`.slice(0, MESSAGE_ID_MAX),
  });
  if (!announced.posted)
    audit(server.name, login, "announce_failed", { status: announced.status });
  return json(
    {
      run: started,
      posted: announced.posted,
      ...(announced.message ? { message: announced.message } : {}),
    },
    201,
  );
}
