// The addresses a person lets their own agents reach for an hour, past the list their team keeps. A pod's proxy refuses every
// address that is not on its list; an agent that needs one more says so in its answer, and its owner decides in the app. The
// pod's `net` container reads the answer with the person's connections (`GET /broker/connections`, src/broker/routes.ts).
//
//   GET    /addresses          {may, addresses: [{host, until}]}. `may` is whether the managers let people do this at all
//                              (the host spec's `gateway.peopleMayAllow`)
//   POST   /addresses          {host}: an hour from now; the same answer. 403 `managers_decide` where people may not
//   DELETE /addresses/:host    the same answer, without it
//
// A person's own token alone: an agent can ask, and nothing it holds can allow.
import { authStore } from "../auth/client.ts";
import { requirePerson } from "../auth/principal.ts";
import type { Env, Settings } from "../shared/env.ts";
import { errorAnswer, fail, json, Refused } from "../shared/http.ts";
import { readObject, string } from "../shared/json.ts";
import type { AllowedAddress } from "./store.ts";

const ALLOWED_MS = 60 * 60 * 1000;
/** One whole public name: no wildcard, no port, no number address (its last part starts with a letter). */
const HOST_RE =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

const peopleMay = (env: Settings): boolean =>
  env.GATEWAY_PEOPLE_MAY_ALLOW === "true";

/** What a person's pod lets through for them now: none where the managers keep the list. */
export const addressesFor = async (
  env: Env,
  login: string,
): Promise<AllowedAddress[]> =>
  peopleMay(env) ? authStore(env).connections.addresses(login) : [];

export async function addressRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const [, root, host, ...more] = url.pathname.replace(/\/+$/, "").split("/");
  if (root !== "addresses") return null;
  if (more.length) return fail(404, "not_found", "not found");
  try {
    return await route(env, request, url, host);
  } catch (e) {
    return errorAnswer("addresses", e);
  }
}

async function route(
  env: Env,
  request: Request,
  url: URL,
  host: string | undefined,
): Promise<Response> {
  const { login } = await requirePerson(
    env,
    request,
    url,
    "only a person's own token allows an address",
  );
  const store = authStore(env).connections;
  const { method } = request;
  if (host === undefined && method === "POST") {
    if (!peopleMay(env))
      throw new Refused(
        403,
        "managers_decide",
        "the managers of this HQ keep the list of addresses (egress.allow in the host file)",
      );
    const asked = string((await readObject(request)).host).toLowerCase();
    if (!HOST_RE.test(asked))
      throw new Refused(
        400,
        "bad_host",
        "host is one whole name, like api.example.com",
      );
    await store.allowAddress(login, asked, ALLOWED_MS);
    audit(login, asked, "allowed");
  } else if (host !== undefined && method === "DELETE") {
    await store.stopAddress(login, host.toLowerCase());
    audit(login, host, "stopped");
  } else if (host !== undefined || method !== "GET")
    return fail(
      405,
      "method_not_allowed",
      "GET /addresses lists them, POST /addresses allows one, DELETE /addresses/<host> stops one",
    );
  return json({
    may: peopleMay(env),
    addresses: await addressesFor(env, login),
  });
}

const audit = (login: string, address: string, outcome: string): void =>
  console.log(JSON.stringify({ address, login, outcome }));
