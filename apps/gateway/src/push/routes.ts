// Alerts on a person's own devices, with the app closed: Web Push, the browsers' standard way.
//
//   GET    /w/:ws/push    {key, quiet_until}: the public key a browser subscribes with (made once, kept by this gateway),
//                         and until when the caller asked for quiet, or null
//   POST   /w/:ws/push    {subscription: {endpoint, keys: {p256dh, auth}}, app}: this device of the caller hears from now
//                         on what needs them; the same device again replaces its row
//   DELETE /w/:ws/push    {endpoint}: this device no longer does
//   PUT    /w/:ws/push    {quiet_until}: no alert on any device of the caller before then (ms), or null: alerts again
//
// What is worth an alert is decided by src/push/news.ts, on the board, as each message lands. The board asks first whether
// the person may still use it and read that channel; only then is the note handed to the Auth object, which sends it.
import { authStore } from "../auth/client.ts";
import type { Env } from "../shared/env.ts";
import { fail, json } from "../shared/http.ts";
import { readObject, string } from "../shared/json.ts";
import { parseDevice } from "./device.ts";

/** The longest a person may ask for quiet at once. */
export const QUIET_MAX_MS = 8 * 24 * 60 * 60 * 1000;

/** Answers for the person `login`. */
export async function pushRoute(
  env: Env,
  request: Request,
  login: string,
): Promise<Response> {
  const store = authStore(env).push;
  const me = login.toLowerCase();
  if (request.method === "GET") return json(await store.about(me));
  const body = await readObject(request);
  switch (request.method) {
    case "POST": {
      // A push service on this machine is a test double, allowed only beside a GitHub that is one too.
      const device = parseDevice(body, {
        local: /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(
          `${env.GATEWAY_GITHUB_API ?? ""}/`,
        ),
      });
      if (!device)
        return fail(
          400,
          "bad_subscription",
          "subscription is what the browser's pushManager.subscribe answered, and app the web app's own origin",
        );
      await store.addDevice(me, device);
      return json({ ok: true }, 201);
    }
    case "DELETE":
      await store.removeDevice(me, string(body.endpoint));
      return json({ ok: true });
    case "PUT": {
      const until = body.quiet_until;
      if (until !== null && !isWithinQuiet(until))
        return fail(
          400,
          "bad_quiet",
          "quiet_until is a time in milliseconds, at most eight days from now, or null for no quiet",
        );
      await store.setQuiet(me, until);
      return json({ quiet_until: until });
    }
    default:
      return fail(405, "method_not_allowed", "GET, POST, PUT or DELETE");
  }
}

function isWithinQuiet(until: unknown): until is number {
  const ahead = Number.isSafeInteger(until) ? Number(until) - Date.now() : 0;
  return ahead > 0 && ahead <= QUIET_MAX_MS;
}
