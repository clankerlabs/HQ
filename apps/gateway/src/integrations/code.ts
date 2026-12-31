// The code of an app that is managed from here.
//
//   Code  {revision, canEdit, files: [{path, text | null}], versions: [{id, at, live}]}
import { fail, json } from "../shared/http.ts";
import { at, string } from "../shared/json.ts";
import {
  type Asked,
  appPath,
  ask,
  askList,
  audit,
  call,
  CHANGE,
  idOf,
  need,
  objectsOf,
  READ,
  refusalOf,
} from "./call.ts";
import { isoTime } from "./schedules.ts";

/** The most a request that saves a file may hold. */
export const CODE_MAX_BYTES = 512 * 1024;
const MAX_VERSIONS = 20;
const PROBLEM_MAX = 1000;

async function codeOf(asked: Asked, app: string) {
  const path = appPath(asked.organization, app);
  const [work, versions, { activeDeployment, activeVersion }] =
    await Promise.all([
      ask(asked, "GET", `${path}/workspace`, READ),
      askList(asked, `${path}/deployments`, READ),
      ask(asked, "GET", path, READ),
    ]);
  return {
    revision: need(asked, idOf(at(work, "revision", "commit"))),
    canEdit: work.canEdit === true,
    // A file with an encoding is no text.
    files: objectsOf(asked, work.files).map((f) => ({
      path: String(f.path),
      text:
        typeof f.content === "string" && f.encoding === undefined
          ? f.content
          : null,
    })),
    versions: versions.slice(0, MAX_VERSIONS).map((v) => ({
      id: need(asked, idOf(v.id)),
      at: isoTime(v.createdAt),
      live: v.id === (activeDeployment ?? activeVersion),
    })),
  };
}

export const readCode = async (asked: Asked, app: string): Promise<Response> =>
  json(await codeOf(asked, app));

/** Saves one file, and puts the code to use when it builds; what is in use stays when it does not. */
export async function saveCode(asked: Asked, app: string): Promise<Response> {
  const { body, organization, person, server } = asked;
  const { path: file, content, revision } = body;
  if (
    !idOf(revision) ||
    typeof file !== "string" ||
    typeof content !== "string"
  )
    return fail(
      400,
      "invalid_input",
      "`revision`, and the `path` and `content` of the file",
    );
  const path = appPath(organization, app);
  const work = await ask(asked, "GET", `${path}/workspace`, READ);
  if (at(work, "revision", "commit") !== revision)
    return fail(
      409,
      "changed_meanwhile",
      "someone changed this app's code meanwhile: open it again",
    );
  const files = objectsOf(asked, work.files);
  if (!files.some((f) => f.path === file))
    return fail(404, "not_found", "that app has no such file");
  const saved = await ask(asked, "POST", `${path}/commits`, CHANGE, {
    expected: revision,
    files: files.map((f) => (f.path === file ? { path: file, content } : f)),
    message: `Change ${file}`,
  });
  const built = await call(asked, "POST", `${path}/deploy`, {
    commit: need(asked, idOf(at(saved, "revision", "commit"))),
  });
  const broken =
    built.status === 422 && at(built.body, "_tag") === "VersionBuildFailed";
  if (!broken && !built.ok) throw refusalOf(asked, built, CHANGE);
  audit(server.name, person.login, broken ? "code_not_built" : "code_live", {
    app,
  });
  // Why code does not build is said as it is: it names a file and a line of the person's own.
  return json({
    live: !broken,
    ...(broken
      ? { problem: string(at(built.body, "message")).slice(0, PROBLEM_MAX) }
      : {}),
    code: await codeOf(asked, app),
  });
}

/** An earlier version is in use again. */
export async function useVersion(
  asked: Asked,
  app: string,
  version: string,
): Promise<Response> {
  const path = appPath(asked.organization, app);
  const { activeDeployment } = await ask(asked, "GET", path, READ);
  await ask(asked, "POST", `${path}/activate`, CHANGE, {
    deployment: version,
    expectedDeployment: activeDeployment ?? null,
  });
  audit(asked.server.name, asked.person.login, "version_changed", { app });
  return readCode(asked, app);
}
