// Release checks: what the team's projects are built on is looked at once a day, and a release worth taking becomes a task
// on the workspace's board. The looking is an app at the tools server (src/release-check/, added by
// src/integrations/release-checks.ts); this is what decides about everything it says.
//
// WHAT THE APP MAY DO is what this answers at one secret address, `POST /hooks/:id/:secret`, the same way in as an incoming
// hook's (src/workspace/hooks.ts):
//
//   {}                        {projects}: the team's repositories
//   {suggestion: {...}}       {task, why?}: it is judged by the rules below. A task, a comment on one, or nothing
//
// It reads nothing of the board and writes only in the one channel, as a profile of the manager who added it. Once the app is
// removed nobody holds the address any more, and adding it again makes a new one.
//
// THE RULES, applied to the board's own tasks and to nothing kept beside them:
//   - one version of one thing is suggested once, ever: its task's id is made of the two;
//   - one open task for each thing: a newer version is a comment on it;
//   - at most MAX_OPEN open at once, except a security fix, which never waits;
//   - once suggested, and its task finished or declined, a thing stays quiet until QUIET_MS after the suggestion, except
//     for a security fix.
//
// WHAT A RELEASE SAYS is other people's words. It is cut to a few lines, mentions nobody (so it sets no agent off) and is
// quoted, so that an agent asked to do the task reads it as what somebody else wrote.
import { isObject } from "@clankerlabs/common/core/values";
import { RpcTarget } from "cloudflare:workers";
import { type AskBoard, askBoardAs } from "../board/call.ts";
import { sha256 } from "../shared/encoding.ts";
import { clean } from "../shared/fields.ts";
import { gateRepos } from "../shared/gate.ts";
import { json, refusal } from "../shared/http.ts";
import { at, list, parseJson, readJson, string } from "../shared/json.ts";
import { rows } from "../shared/sql.ts";
import { hashMatches, hookNotFound, makerAdmitted } from "./hooks.ts";
import type { WorkspaceHost } from "./host.ts";
import { takePlace } from "./rate-window.ts";

/** The channel the tasks go to. */
export const RELEASES_CHANNEL = "releases";
const MAX_OPEN = 3;
const QUIET_MS = 30 * 24 * 60 * 60_000;
const PROJECTS_MAX = 20;
/** One check is a few calls and one for each suggestion; this leaves room for two in a minute. */
const RATE_MAX = 90;
const PROFILE = "hook-release-checks";
const KEY_RE = /^(npm|image):(?=.{1,214}$)@?[A-Za-z0-9][\w.-]*(?:\/[\w.-]+)*$/;
const VERSION_RE = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const NOTES_URL_RE = /^https:\/\/github\.com\/[\w./@%+-]+$/;
const FINISHED: readonly unknown[] = ["completed", "failed", "canceled"];

/** The address of a workspace's checks, and the app that holds it. */
export interface CheckAddress {
  readonly id: string;
  readonly secret_hash: string;
  /** The integration of the fleet file the app is at. */
  readonly integration: string;
  readonly app: string;
  readonly created_by: string;
}

export interface Suggestion {
  readonly key: string;
  readonly names: readonly string[];
  readonly from: string;
  readonly to: string;
  readonly url: string;
  readonly projects: readonly string[];
  readonly adds: readonly string[];
  readonly security: readonly {
    readonly severity: "critical" | "high";
    readonly summary: string;
  }[];
}

const isKey = (value: unknown): value is string =>
  typeof value === "string" && KEY_RE.test(value);
const isVersion = (value: unknown): value is string =>
  typeof value === "string" && VERSION_RE.test(value);
const nameOf = (key: string): string => key.slice(key.indexOf(":") + 1);
/** Somebody else's words, on one line: no markup that hides or links, and nobody is mentioned. */
const quoted = (value: unknown, max: number): string =>
  clean(value, max)
    .replace(/@/g, "@\u200b")
    .replace(/[<>[\]`|]/g, "")
    .trim();
const and = (names: readonly string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** A suggestion as it is used, or null when the app sent something else. */
export function suggestionOf(value: unknown): Suggestion | null {
  if (!isObject(value)) return null;
  const { key, from, to } = value;
  if (!isKey(key) || !isVersion(from) || !isVersion(to) || from === to)
    return null;
  const url = string(value.url);
  return {
    key,
    names: [key, ...list(value.also).slice(0, 10).filter(isKey)].map(nameOf),
    from,
    to,
    url: url.length <= 300 && NOTES_URL_RE.test(url) ? url : "",
    projects: list(value.projects)
      .slice(0, 10)
      .filter(
        (p): p is string => typeof p === "string" && /^[\w.-]{1,100}$/.test(p),
      ),
    adds: list(value.adds)
      .slice(0, 6)
      .map((line) => quoted(line, 200))
      .filter(Boolean),
    security: list(value.security)
      .slice(0, 5)
      .flatMap((problem) => {
        const severity = at(problem, "severity");
        return severity === "critical" || severity === "high"
          ? [{ severity, summary: quoted(at(problem, "summary"), 160) }]
          : [];
      }),
  };
}

/** What the task says. Its first line is its title wherever tasks are listed. */
export function textOf(suggestion: Suggestion): string {
  const n = suggestion.security.length;
  // The worst five are told, so of five it is not known that they are all.
  const fixes =
    n === 1
      ? "It fixes a security problem"
      : `It fixes ${n < 5 ? n : "several"} security problems`;
  return [
    `${n ? "Security: upgrade" : "Upgrade"} ${and(suggestion.names)} from ${suggestion.from} to ${suggestion.to}`,
    ...(n
      ? [
          `${fixes} in the version in use:`,
          suggestion.security
            .map((p) => `> - ${p.summary} (${p.severity})`)
            .join("\n"),
        ]
      : []),
    ...(suggestion.adds.length
      ? [
          "What its makers say is new:",
          suggestion.adds.map((line) => `> - ${line}`).join("\n"),
        ]
      : []),
    [
      ...(suggestion.projects.length
        ? [`Used in ${and(suggestion.projects)}.`]
        : []),
      ...(suggestion.url ? [`[Release notes](${suggestion.url})`] : []),
    ].join(" "),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export class ReleaseChecks extends RpcTarget {
  readonly #host: WorkspaceHost;
  constructor(host: WorkspaceHost) {
    super();
    this.#host = host;
  }

  #address(): (CheckAddress & { channel: string }) | null {
    return (
      rows<{
        id: string;
        secret_hash: string;
        integration: string;
        app: string;
        channel: string;
        created_by: string;
      }>(
        this.#host.sql,
        "SELECT id, secret_hash, integration, app, channel, created_by FROM release_checks",
      )[0] ?? null
    );
  }

  /** Is `id` the address of this workspace's checks? */
  owns(id: string): boolean {
    return this.#address()?.id === id;
  }

  /** The app that holds the address, or null. */
  app(): string | null {
    return this.#address()?.app ?? null;
  }

  /** Keeps a new address in place of `previous`'s. False when somebody else made one meanwhile: the first one stands. */
  replace(
    previous: string | null,
    { id, secret_hash, integration, app, created_by }: CheckAddress,
  ): boolean {
    if (this.app() !== previous) return false;
    rows(
      this.#host.sql,
      "INSERT OR REPLACE INTO release_checks (slot, id, secret_hash, integration, app, channel, created_by) VALUES (1, ?, ?, ?, ?, ?, ?)",
      id,
      secret_hash,
      integration,
      app,
      RELEASES_CHANNEL,
      created_by,
    );
    return true;
  }

  /** One call of the app's: its address was already found to be one this server made. */
  async ingest(secretHash: string, raw: string): Promise<Response> {
    const { env, name: workspace, sql } = this.#host;
    const address = this.#address();
    const matches = hashMatches(address?.secret_hash, secretHash);
    const board =
      address &&
      askBoardAs(env, { login: address.created_by, label: PROFILE }, workspace);
    if (
      !address ||
      !matches ||
      !board ||
      !(await makerAdmitted(env, address.created_by))
    )
      return hookNotFound();
    const body = parseJson(raw);
    if (!isObject(body))
      return refusal(400, "bad_json", "body must be a JSON object");
    const now = Date.now();
    if (takePlace(sql, "release_checks", address.id, RATE_MAX, now) === null)
      return refusal(
        429,
        "slow_down",
        `at most ${RATE_MAX} calls a minute`,
        {},
        { "retry-after": "60" },
      );
    if (body.suggestion === undefined)
      return json({ projects: gateRepos(env).slice(0, PROJECTS_MAX) });
    const suggestion = suggestionOf(body.suggestion);
    return suggestion
      ? judge(board, address.channel, suggestion, now)
      : refusal(400, "bad_suggestion", "that is not a suggestion");
  }
}

interface Task {
  readonly id: string;
  readonly finished: boolean;
  readonly version: unknown;
  /** When it was suggested (ms). */
  readonly at: number;
}

async function tasksOf(
  board: AskBoard,
  channel: string,
  state: "all" | "open",
  label: string,
): Promise<Task[]> {
  const response = await board(
    "GET",
    `/tasks?${new URLSearchParams({ channel, state, label, limit: "100" })}`,
  );
  if (!response.ok) throw new Error(`the board answered ${response.status}`);
  return list(at(await readJson(response), "tasks")).map((task) => {
    const message = at(task, "message");
    return {
      id: string(at(message, "id")),
      finished: FINISHED.includes(at(message, "task", "state")),
      version: at(message, "labels", "version"),
      at: Date.parse(string(at(message, "createdAt"))),
    };
  });
}

/** The rules of the top of this file. */
async function judge(
  board: AskBoard,
  channel: string,
  suggestion: Suggestion,
  now: number,
): Promise<Response> {
  const nothing = (why: string): Response => json({ task: null, why });
  const urgent = suggestion.security.length > 0;
  const suggested = await tasksOf(
    board,
    channel,
    "all",
    `release=${suggestion.key}`,
  );
  if (suggested.some((t) => t.version === suggestion.to))
    return nothing("said");
  const id = `release-${(await sha256(`${suggestion.key}@${suggestion.to}`)).slice(0, 32)}`;
  const open = suggested.find((t) => !t.finished);
  if (open) {
    const said = await board("POST", "/messages", {
      re: open.id,
      text: textOf(suggestion),
      id,
    });
    return said.ok
      ? json({ task: open.id, why: "newer" })
      : refusal(502, "board_failed", "the board did not take the message");
  }
  if (!urgent) {
    if (suggested.some((t) => now - t.at < QUIET_MS)) return nothing("quiet");
    if (
      (await tasksOf(board, channel, "open", "suggestion=release")).length >=
      MAX_OPEN
    )
      return nothing("enough");
  }
  const made = await board("POST", "/tasks", {
    channel,
    id,
    text: textOf(suggestion),
    labels: {
      suggestion: "release",
      release: suggestion.key,
      version: suggestion.to,
      ...(urgent ? { security: "yes" } : {}),
    },
  });
  return made.ok
    ? json({ task: at(await readJson(made), "task", "id") ?? null })
    : refusal(502, "board_failed", "the board did not take the task");
}
