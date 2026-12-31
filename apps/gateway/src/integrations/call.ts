// One call to an outside system's own API with a person's connection to it, and what its answer means.
//
// EVERY CALL has a timeout and a byte cap, follows no redirect, and a refusal is mapped to a short gateway error (the
// integration's own text is never repeated, except why a run or a build of its own failed):
//
//   not connected, or a revoked token        409 `not_connected` with a `connect` hint
//   the person's team has no access there    403 `access_required`: the caller clears the stored connection, since the
//                                            integration no longer honours it (src/integrations/routes.ts)
//   any other 403                            403 `scope_missing` with the hint, or `manager_only` for a change its owners
//                                            and admins make
import { isObject } from "@clankerlabs/common/core/values";
import { isAccessRefusal } from "../connect/oauth.ts";
import type { ConnectServer, Integration } from "../connect/servers.ts";
import type { Env } from "../shared/env.ts";
import type { Principal } from "../auth/principal.ts";
import { readBounded } from "../shared/body.ts";
import { clean } from "../shared/fields.ts";
import { Refused } from "../shared/http.ts";
import { at, type JsonObject, parseJson } from "../shared/json.ts";

const TIMEOUT_MS = 15_000;
const ANSWER_MAX_BYTES = 2 * 1024 * 1024;
/** An id of the integration's (an app, an account, a run, a workflow's name): printable, one segment, never `.` or `..`. */
export const ID_RE = /^(?!\.{1,2}$)[\x21-\x7e]{1,256}$/;
export const NAME_MAX = 80;
const MANAGER_ROLES: readonly unknown[] = ["owner", "admin"];

/** A person's connection to an integration, good to call it with. */
export interface Connected {
  readonly server: Integration;
  readonly token: string;
}
/** Who the person is there: the organization every other path is under, and whether they may change its shared accounts. */
export interface Organization {
  readonly id: string;
  readonly name: string;
  readonly canManage: boolean;
  /** The path of everything of the organization's. */
  readonly path: string;
}
/** What a person asked of an integration: all that a handler of src/integrations/routes.ts works with. */
export interface Asked extends Connected {
  readonly env: Env;
  readonly person: Principal;
  /** Its apps are managed from here too, not only used. */
  readonly manages: boolean;
  readonly organization: Organization;
  readonly url: URL;
  readonly body: JsonObject;
}

/** What an integration refused, or failed to answer, as this server says it. `extra` goes beside the code. */
export class IntegrationError extends Refused {
  readonly extra: {
    readonly retry_after_s?: number;
    readonly [name: string]: unknown;
  };
  constructor(
    status: number,
    code: string,
    detail: string,
    extra: IntegrationError["extra"] = {},
  ) {
    super(status, code, detail);
    this.extra = extra;
  }
}

/** What the app needs to send the person to connect (or reconnect): the connection's name and where it starts. */
export const connectHint = ({ name, label }: ConnectServer) => ({
  name,
  label,
  start: `/connect/${name}/start`,
});

/** One line per outcome: who, what, the result. Never a credential, never the integration's text. */
export function audit(
  integration: string,
  login: string,
  outcome: string,
  extra: object = {},
): void {
  console.log(JSON.stringify({ integration, login, outcome, ...extra }));
}

/** What a call is for: decides what its 403 and its 404 mean. */
interface Purpose {
  readonly denied: "scope_missing" | "manager_only";
  readonly missing: "not_found" | "workflow_not_found";
}
export const READ: Purpose = { denied: "scope_missing", missing: "not_found" };
export const CHANGE: Purpose = { denied: "manager_only", missing: "not_found" };
export const RUN: Purpose = {
  denied: "scope_missing",
  missing: "workflow_not_found",
};

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
interface Answered {
  readonly status: number;
  readonly ok: boolean;
  /** Null when it was not JSON, or said nothing. */
  readonly body: unknown;
}

/**
 * One call to an integration: under its declared API address and nothing else (`path` is ours, the host never is), the
 * person's token as the bearer. An answer of any status is returned; a network failure, a timeout or a redirect is thrown.
 */
export async function call(
  { server, token }: Connected,
  method: Method,
  path: string,
  body?: JsonObject,
): Promise<Answered> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const failed = (): IntegrationError =>
    signal.aborted
      ? new IntegrationError(
          504,
          "upstream_timeout",
          `${server.label} did not answer in time`,
        )
      : new IntegrationError(
          502,
          "upstream_unreachable",
          `${server.label} could not be reached`,
        );
  const response = await fetch(server.api + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "user-agent": "gateway",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
    signal,
  }).catch(() => {
    throw failed();
  });
  const { status, ok } = response;
  if (status >= 300 && status < 400) {
    await response.body?.cancel();
    throw new IntegrationError(
      502,
      "bad_upstream",
      `${server.label} answered with a redirect`,
    );
  }
  // A failure that is not JSON is still a failure of the right KIND; only a 2xx must be JSON.
  if (
    !/^application\/([a-z0-9.+-]*\+)?json\s*(;|$)/i.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    await response.body?.cancel();
    return { status, ok, body: null };
  }
  const bytes = await readBounded(response.body, ANSWER_MAX_BYTES).catch(() => {
    throw failed();
  });
  if (!bytes)
    throw new IntegrationError(
      502,
      "bad_upstream",
      "the service answered more than this server reads",
    );
  return { status, ok, body: parseJson(new TextDecoder().decode(bytes)) };
}

/** The code of an integration's error envelope (`{error: {code, message}}`), when it is one. */
function upstreamCode(body: unknown): string | null {
  const code = at(body, "error", "code");
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)
    ? code
    : null;
}

/** An answer that is not a 2xx, as the short gateway error it becomes. */
export function refusalOf(
  { server }: Connected,
  { status, body }: Answered,
  purpose: Purpose,
): IntegrationError {
  const { label } = server;
  const code = upstreamCode(body);
  const said = code ? { upstream: code } : {};
  const hint = { connect: connectHint(server) };
  if (isAccessRefusal({ status, body }))
    return new IntegrationError(
      403,
      "access_required",
      `${label} has not given this team access`,
      said,
    );
  switch (status) {
    case 401:
      return new IntegrationError(
        409,
        "not_connected",
        `${label} no longer accepts this connection: connect it again`,
        { reason: "revoked", ...hint },
      );
    case 403:
      return purpose.denied === "manager_only"
        ? new IntegrationError(
            403,
            "manager_only",
            `${label} lets only an owner or admin there change this`,
            said,
          )
        : new IntegrationError(
            403,
            "scope_missing",
            `${label} refused: connect again and allow what it asks for`,
            { ...said, ...hint },
          );
    case 402:
      return new IntegrationError(
        403,
        "upstream_refused",
        `${label} did not accept this run`,
        said,
      );
    case 404:
      return new IntegrationError(
        404,
        purpose.missing,
        `${label} has no such thing`,
        said,
      );
    case 409:
      return new IntegrationError(
        409,
        "upstream_conflict",
        `${label} says this was already done differently`,
        said,
      );
    case 400:
    case 422:
      return new IntegrationError(
        400,
        "invalid_input",
        `${label} did not accept that`,
        said,
      );
    case 429:
      return new IntegrationError(
        429,
        "upstream_rate_limited",
        `${label} is limiting requests; try again shortly`,
      );
    default:
      return new IntegrationError(
        502,
        "upstream_unavailable",
        `${label} answered ${status >= 500 ? "with an error" : status}`,
      );
  }
}

const unreadable = ({ server }: Connected): IntegrationError =>
  new IntegrationError(
    502,
    "bad_upstream",
    `${server.label} answered something this server cannot read`,
  );

/** The object of a 2xx answer; any other answer is thrown as its refusal. */
export async function ask(
  to: Connected,
  method: Method,
  path: string,
  purpose: Purpose,
  body?: JsonObject,
): Promise<JsonObject> {
  const answer = await call(to, method, path, body);
  if (!answer.ok) throw refusalOf(to, answer, purpose);
  if (answer.status === 204) return {};
  if (!isObject(answer.body)) throw unreadable(to);
  return answer.body;
}

/** The same for an answer that is a list: its objects. */
export async function askList(
  to: Connected,
  path: string,
  purpose: Purpose,
): Promise<JsonObject[]> {
  const answer = await call(to, "GET", path);
  if (!answer.ok) throw refusalOf(to, answer, purpose);
  return objectsOf(to, answer.body);
}

// ---- reading what comes back ----

export const idOf = (value: unknown): string | null =>
  typeof value === "string" && ID_RE.test(value) ? value : null;

/** The value, or an unreadable answer: for what an answer cannot be used without. */
export function need<T>(from: Connected, value: T | null | undefined): T {
  if (value === null || value === undefined) throw unreadable(from);
  return value;
}

/** The objects of a list that has to be there. */
export function objectsOf(from: Connected, value: unknown): JsonObject[] {
  if (!Array.isArray(value)) throw unreadable(from);
  return value.filter(isObject);
}

export async function organizationOf(
  connected: Connected,
): Promise<Organization> {
  const context = await ask(connected, "GET", "/context", READ);
  const id = need(connected, idOf(context.organization));
  return {
    id,
    name: clean(context.slug, NAME_MAX) || id,
    canManage: MANAGER_ROLES.includes(context.role),
    path: `/organizations/${encodeURIComponent(id)}`,
  };
}

/** The path of one app of an organization's. */
export const appPath = ({ path }: Organization, app: string): string =>
  `${path}/apps/${encodeURIComponent(app)}`;
