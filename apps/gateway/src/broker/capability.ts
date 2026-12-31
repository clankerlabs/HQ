// What a pod holds instead of a GitHub credential: ONE capability, an HMAC under a key derived from GATEWAY_BROKER_SECRET
// of the person it acts for (`github:<numeric id>`) and its exact canonical repository list. It is recomputed, never
// stored, so it cannot be widened. The engine mints the same bytes (packages/orchestrator/src/container/broker.ts), and
// tests/broker-contract.test.ts holds the two together.
//
// The capability has no clock. What ends one is the server's BROKER EPOCH (GATEWAY_BROKER_EPOCH, a counter): raise it with
// the host spec's `gateway.brokerEpoch` and provision the pods again to end every one handed out so far.
//
// A pod also holds an EXPIRY PROOF, sent beside it as `x-factory-expiry: <unix seconds>.<mac>`: a MAC over the same epoch,
// subject and list and over that time. A proof that is present is ALWAYS checked. A pod provisioned before there was one
// sends none, which is accepted unless the server requires it (GATEWAY_BROKER_REQUIRE_EXPIRY); while that is off, a leaked
// capability can leave the header out and never expire.
import type { Settings } from "../shared/env.ts";
import { hmacHex, sameHex, unbase64Text } from "../shared/encoding.ts";
import { isRepo } from "../shared/gate.ts";
import { verifyWithAny } from "../shared/keys.ts";

const SUBJECT_RE = /^[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9_.-]{1,64}$/;
const MAX_REPOS = 64;
const REPOS_HEADER_MAX = 8192;
/** The furthest a proof may name from now: a capability does not outlive a year, whatever a pod claims. */
const EXPIRY_MAX_S = 366 * 24 * 3600;
const EXPIRY_RE = /^(\d{9,11})\.([0-9a-f]{64})$/;

/** Whom a pod acts for, and for which repositories. */
export interface PodCaller {
  readonly subject: string;
  readonly repos: readonly string[];
}

/** Why a pod's capability is not taken. */
export interface CapabilityRefusal {
  readonly status: 401 | 500 | 501;
  readonly stage: "authenticate" | "expired";
  readonly detail: string;
}

/** The one spelling of a repository list: lower case, each once, in order. Null when it holds something else, or too much. */
function canonicalRepos(repos: readonly string[]): string[] | null {
  if (!repos.length || repos.length > MAX_REPOS || !repos.every(isRepo))
    return null;
  return [...new Set(repos.map((r) => r.toLowerCase()))].sort();
}

/**
 * The epoch a server is at. Anything that is not a non-negative integer is null, and the broker then answers nothing: a
 * typo must not quietly keep old capabilities alive.
 */
export function brokerEpoch(env: Settings): number | null {
  const text = env.GATEWAY_BROKER_EPOCH?.trim() ?? "";
  if (!text) return 0;
  return /^\d{1,9}$/.test(text) ? Number(text) : null;
}

/** Does this server refuse a capability with no expiry proof? An operator turns it on once every pod was provisioned with one. */
export const requiresExpiry = (env: Settings): boolean =>
  /^(1|true)$/i.test(env.GATEWAY_BROKER_REQUIRE_EXPIRY?.trim() ?? "");

async function sign(
  secret: string,
  repos: readonly string[],
  payload: (list: string) => string,
): Promise<string> {
  const list = canonicalRepos(repos);
  if (!list)
    throw new Error(
      "a capability is for 1 to 64 repositories, each owner/name",
    );
  return hmacHex(
    await hmacHex(secret, "factory-git-broker"),
    payload(list.join(",")),
  );
}

/** The capability for a person and a repository list. A later epoch signs a payload that names it, so none verifies at another. */
export const brokerCapability = (
  secret: string,
  subject: string,
  repos: readonly string[],
  epoch = 0,
): Promise<string> =>
  sign(secret, repos, (list) =>
    epoch === 0
      ? `pod-repos-v1\n${subject}\n${list}`
      : `pod-repos-v2\nepoch=${epoch}\n${subject}\n${list}`,
  );

const expiryMac = (
  secret: string,
  { subject, repos }: PodCaller,
  epoch: number,
  expires: number,
): Promise<string> =>
  sign(
    secret,
    repos,
    (list) =>
      `pod-repos-expiry-v1\nepoch=${epoch}\nexp=${expires}\n${subject}\n${list}`,
  );

/** The expiry proof: `<unix seconds>.<mac>`. */
export const brokerExpiry = async (
  secret: string,
  subject: string,
  repos: readonly string[],
  epoch: number,
  expires: number,
): Promise<string> =>
  `${expires}.${await expiryMac(secret, { subject, repos }, epoch, expires)}`;

async function expiryRefusal(
  env: Settings,
  secret: string,
  pod: PodCaller,
  epoch: number,
  proof: string | null,
): Promise<CapabilityRefusal | null> {
  if (proof === null)
    return requiresExpiry(env)
      ? {
          status: 401,
          stage: "expired",
          detail:
            "the broker capability carries no expiry: re-provision the pod",
        }
      : null;
  const [, seconds, mac] = EXPIRY_RE.exec(proof) ?? [];
  const expires = Number(seconds);
  const now = Math.floor(Date.now() / 1000);
  if (
    !mac ||
    !sameHex(mac, await expiryMac(secret, pod, epoch, expires)) ||
    expires > now + EXPIRY_MAX_S
  ) {
    return {
      status: 401,
      stage: "authenticate",
      detail: "the broker capability's expiry does not match it",
    };
  }
  return expires <= now
    ? {
        status: 401,
        stage: "expired",
        detail:
          "the pod's broker capability has expired: re-provision the pod to renew it",
      }
    : null;
}

/** The capability of a request: a bearer token or, for git, the password of basic authentication. */
function presented(request: Request): string | null {
  const [, scheme = "", value = ""] =
    /^(Bearer|Basic) (\S+)$/i.exec(
      request.headers.get("authorization") ?? "",
    ) ?? [];
  if (!value) return null;
  if (scheme.toLowerCase() === "bearer") return value;
  try {
    const text = unbase64Text(value);
    const colon = text.indexOf(":");
    return colon < 0 ? null : text.slice(colon + 1);
  } catch {
    return null;
  }
}

/** The pod behind a request, or why there is none. */
export async function podCaller(
  env: Settings,
  request: Request,
): Promise<{ pod: PodCaller } | { refused: CapabilityRefusal }> {
  const refuse = (status: CapabilityRefusal["status"], detail: string) =>
    ({ refused: { status, stage: "authenticate", detail } }) as const;
  if (!env.GATEWAY_BROKER_SECRET)
    return refuse(501, "this gateway holds no broker secret");
  const capability = presented(request);
  if (capability === null)
    return refuse(401, "a broker capability is required");
  const epoch = brokerEpoch(env);
  if (epoch === null)
    return refuse(500, "GATEWAY_BROKER_EPOCH is not a non-negative integer");
  const subject = request.headers.get("x-factory-subject") ?? "";
  const listed = request.headers.get("x-factory-repos") ?? "";
  const repos =
    listed.length <= REPOS_HEADER_MAX
      ? canonicalRepos(listed.split(","))
      : null;
  // The key the capability matched (the secret or, during a rotation, the previous one) is the one its proof is judged
  // under: two keys never vouch for one request.
  const secret =
    SUBJECT_RE.test(subject) && repos && listed === repos.join(",")
      ? await verifyWithAny(
          env,
          async (key) =>
            sameHex(
              capability,
              await brokerCapability(key, subject, repos, epoch),
            ),
          "capability",
        )
      : null;
  if (secret === null || !repos)
    return refuse(
      401,
      "the broker capability does not match the subject or repository list",
    );
  const pod = { subject, repos };
  const refused = await expiryRefusal(
    env,
    secret,
    pod,
    epoch,
    request.headers.get("x-factory-expiry"),
  );
  return refused ? { refused } : { pod };
}
