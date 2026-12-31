// The repositories of a workspace: the list every syncing agent clones and fetches, and the head each is at. This server
// never runs git: an agent publishes a new head after its push, and the others move to it.
import { isObject } from "@clankerlabs/common/core/values";
import {
  branchProblem,
  repoUrlProblem,
} from "@clankerlabs/coordinator/repositories/repo-spec";
import { fail, json, Refused } from "../shared/http.ts";
import { type JsonObject, parseJson, string } from "../shared/json.ts";
import { WORKSPACE_NAME } from "../shared/names.ts";
import { rows } from "../shared/sql.ts";
import type { Actor, WorkspaceHost } from "./host.ts";

export const COMMIT_RE = /^[0-9a-f]{7,64}$/;
const PROVENANCE_MAX = 4096;
const MESSAGE_MAX = 500;

type RepoRow = {
  name: string;
  url: string;
  branch: string;
  head: string | null;
  head_by: string | null;
  head_at: number | null;
  provenance: string | null;
  added_at: number;
};
export type Repository = Omit<RepoRow, "provenance"> & { provenance: unknown };
const viewOf = (r: RepoRow): Repository => ({
  ...r,
  provenance: r.provenance ? parseJson(r.provenance) : null,
});

const noRepo = (): Refused => new Refused(404, "not_found", "no such repo");

export class Repositories {
  readonly #host: WorkspaceHost;
  constructor(host: WorkspaceHost) {
    this.#host = host;
  }

  list(): Repository[] {
    return rows<RepoRow>(
      this.#host.sql,
      "SELECT * FROM repos ORDER BY name",
    ).map(viewOf);
  }

  has(name: string): boolean {
    return this.#find(name) !== null;
  }

  #find(name: string): RepoRow | null {
    return (
      rows<RepoRow>(
        this.#host.sql,
        "SELECT * FROM repos WHERE name = ?",
        name,
      )[0] ?? null
    );
  }
  #get(name: string): RepoRow {
    const found = this.#find(name);
    if (!found) throw noRepo();
    return found;
  }

  route(
    method: string,
    path: readonly string[],
    body: JsonObject,
    actor: (claimed?: string) => Actor,
  ): Response {
    const [name, action] = path;
    if (name === undefined)
      return method === "GET" ? json(this.list()) : notHere();
    if (action === "head" && path.length === 2 && method === "POST")
      return this.#setHead(name, body, actor(string(body.agent)));
    if (path.length > 1) return notHere();
    switch (method) {
      case "GET":
        return json(viewOf(this.#get(name)));
      case "PUT":
      case "POST":
        return this.#put(name, body, actor());
      case "DELETE":
        return this.#remove(name, actor());
      default:
        return notHere();
    }
  }

  // The list is written by a person (never by an agent's token), and what git is handed is checked here and again by the
  // client. On an open server, one on this machine with no sign-in, a folder is an address.
  #put(
    name: string,
    { url, branch: asked }: JsonObject,
    actor: Actor,
  ): Response {
    assertPerson(actor);
    if (!WORKSPACE_NAME.test(name))
      return fail(400, "bad_name", "invalid repo name");
    if (typeof url !== "string" || !url)
      return fail(400, "bad_request", "body.url is required");
    const branch = string(asked) || "main";
    const problem =
      repoUrlProblem(url, { local: actor.login === null }) ??
      branchProblem(branch);
    if (problem) return fail(400, "bad_request", problem);
    const { sql, log } = this.#host;
    const existing = this.#find(name);
    if (existing) {
      rows(
        sql,
        "UPDATE repos SET url = ?, branch = ? WHERE name = ?",
        url,
        branch,
        name,
      );
      if (existing.branch !== branch) {
        // A head and every agent's status were about the old branch: none of it says where the new one is.
        rows(
          sql,
          "UPDATE repos SET head = NULL, head_by = NULL, head_at = NULL, provenance = NULL WHERE name = ?",
          name,
        );
        rows(sql, "DELETE FROM agent_repos WHERE repo = ?", name);
      }
    } else {
      rows(
        sql,
        "INSERT INTO repos (name, url, branch, added_at) VALUES (?, ?, ?, ?)",
        name,
        url,
        branch,
        Date.now(),
      );
    }
    log.emit(existing ? "repo.updated" : "repo.added", { name, url, branch });
    return json(viewOf(this.#get(name)), existing ? 200 : 201);
  }

  #remove(name: string, actor: Actor): Response {
    assertPerson(actor);
    this.#get(name);
    const { sql, log } = this.#host;
    rows(sql, "DELETE FROM repos WHERE name = ?", name);
    rows(sql, "DELETE FROM agent_repos WHERE repo = ?", name);
    log.emit("repo.removed", { name });
    return json({ ok: true });
  }

  #setHead(name: string, body: JsonObject, { id: agent }: Actor): Response {
    const repo = this.#get(name);
    const sha = string(body.sha).toLowerCase();
    if (!COMMIT_RE.test(sha))
      return fail(400, "bad_request", "body.sha must be a commit sha");
    if (body.expect !== undefined && body.expect !== repo.head)
      return fail(409, "head_moved", "head moved since you read it", {
        head: repo.head,
      });
    // Anything the publisher knows about where the commit came from (the CLI sends {session} when it runs in one).
    const provenance = isObject(body.provenance)
      ? JSON.stringify(body.provenance)
      : null;
    if (provenance && provenance.length > PROVENANCE_MAX)
      return fail(
        413,
        "too_large",
        `body.provenance is at most ${PROVENANCE_MAX} characters`,
      );
    const { sql, log } = this.#host;
    if (repo.head === sha) {
      const kept = repo.provenance ?? provenance;
      rows(sql, "UPDATE repos SET provenance = ? WHERE name = ?", kept, name);
      return json({ ...viewOf({ ...repo, provenance: kept }), changed: false });
    }
    // The head only moves forward. This server holds no commits, so it cannot tell a descendant from an ancestor; what it can
    // tell is that the repository was ALREADY at that commit since it was last configured, which is a move back.
    if (body.force !== true && log.wasHead(name, sha)) {
      return fail(
        409,
        "head_regressed",
        "that commit was this repository's head before: the head does not move back (force: true says it is meant)",
        { head: repo.head },
      );
    }
    const moved: RepoRow = {
      ...repo,
      head: sha,
      head_by: agent || null,
      head_at: Date.now(),
      provenance,
    };
    rows(
      sql,
      "UPDATE repos SET head = ?, head_by = ?, head_at = ?, provenance = ? WHERE name = ?",
      moved.head,
      moved.head_by,
      moved.head_at,
      provenance,
      name,
    );
    const view = viewOf(moved);
    const message =
      typeof body.message === "string"
        ? body.message.slice(0, MESSAGE_MAX)
        : null;
    log.emit("head", {
      repo: name,
      branch: repo.branch,
      sha,
      previous: repo.head,
      agent: moved.head_by,
      message,
      provenance: view.provenance,
    });
    return json({ ...view, changed: true });
  }
}

const notHere = (): Response =>
  fail(404, "not_found", "no such route of a repository");
function assertPerson({ id, login }: Actor): void {
  if (login !== null && id !== login)
    throw new Refused(
      403,
      "person_only",
      "the repository list is changed by a person, not by an agent's token",
    );
}
