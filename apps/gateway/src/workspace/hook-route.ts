// `POST /hooks/:id/:secret`: public, no cookie, no token. The secret's MAC is checked HERE, before any object is named (an
// address a stranger made up would bring an empty workspace into being), and only its hash goes on to the workspace, which
// the id names. Every malformed id or secret, every other method and every unknown, revoked or wrong hook is the same 404.
import type { Env } from "../shared/env.ts";
import { readBounded } from "../shared/body.ts";
import { sha256 } from "../shared/encoding.ts";
import { refusal } from "../shared/http.ts";
import { HOOK_ID_RE, hookMacOk } from "./hook-secret.ts";
import { hookNotFound } from "./hooks.ts";

const BODY_MAX_BYTES = 16 * 1024;

export async function hookRoute(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const [, area, encodedId = "", secret = "", ...more] =
    url.pathname.split("/");
  if (area !== "hooks" || !encodedId) return null;
  const id = encodedId.replace(/%7e/gi, "~");
  const workspace = HOOK_ID_RE.exec(id)?.[1];
  if (
    !workspace ||
    more.length ||
    request.method !== "POST" ||
    !(await hookMacOk(env, id, secret))
  )
    return hookNotFound();
  const declared = Number(request.headers.get("content-length"));
  const body =
    declared > BODY_MAX_BYTES
      ? null
      : await readBounded(request.body, BODY_MAX_BYTES);
  if (!body)
    return refusal(
      413,
      "too_large",
      `the body is at most ${BODY_MAX_BYTES} bytes`,
    );
  return env.WORKSPACE.getByName(workspace).takeHook(
    id,
    await sha256(secret),
    new TextDecoder().decode(body),
  );
}
