import { createHmac } from "node:crypto";
import { messageOf } from "@clankerlabs/common/core/values";
import type { HostSpec } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import { GITHUB_API } from "./identity.ts";
import { engineGatewayOrigin } from "./front-network.ts";
import { runtimeOf } from "../runtime/index.ts";

/**
 * Where gateway answers a container's git credential helper with a GitHub App installation token. This is
 * a pod's git credential on a host with a gateway; a host with none hands its pods the token its platform
 * set (`git.tokenEnv`, `git-token.ts`) instead. A pod gets one of the two, never both.
 */
const BROKER_PATH = "/broker/git-credential";

export interface BrokerEnv {
  url: string;
  /** `github:<numeric id>` of the signed-in person the pod acts as. */
  subject: string;
  secret: string;
  /** Comma-separated canonical `owner/name` entries signed into this pod's capability. */
  repos: string;
  /**
   * The Cloudflare Access service token that admits this pod to the broker
   * (`CF-Access-Client-Id` / `CF-Access-Client-Secret`). Both or neither.
   */
  accessId?: string;
  accessSecret?: string;
  /**
   * The capability's expiry proof, `<unix seconds>.<mac>` (`brokerExpiry`): sent beside the capability
   * as `x-factory-expiry`. A gateway that predates it ignores it; one that has it ends the capability
   * at that time, so a provision renews it.
   */
  expiry?: string;
}

/** How long a provision's capability lives: a leaked one stops working then, a provision renews it. */
export const BROKER_CAPABILITY_DAYS = 90;

/** The stack keys the optional Access service token is read from. */
export const BROKER_ACCESS_ID_SECRET = "brokerAccessClientId";
export const BROKER_ACCESS_SECRET_SECRET = "brokerAccessClientSecret";

const SUBJECT = /^[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9_.-]{1,64}$/;
const REPOSITORY =
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const MAX_REPOSITORIES = 64;
const BROKER_STAGE_HEADER = "x-factory-broker-stage";
// Long enough to ride out a gateway restart (a converge recreates the container).
const BROKER_PROBE_RETRY_DELAYS_MS = [
  500, 1_500, 5_000, 10_000, 15_000, 20_000,
] as const;
// Statuses a proxy answers while the origin is down; the broker itself tags its own.
const PROXY_UNAVAILABLE = new Set([502, 503, 504, 521, 522, 523, 524]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function responseDetail(body: string, contentType: string | null): string {
  if (!contentType?.toLowerCase().includes("text/html")) {
    return body.replace(/\s+/g, " ").trim().slice(0, 500);
  }
  return body
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1200);
}

/** Canonical, sorted GitHub repositories; the exact list is part of the MAC. */
function canonicalRepos(values: readonly string[]): string[] {
  if (values.length === 0)
    throw new Error("the broker needs at least one pod repository");
  const repos = new Set<string>();
  for (const value of values) {
    const url = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
      value,
    );
    const repo = (url ? `${url[1]}/${url[2]}` : value).toLowerCase();
    const [owner, name] = repo.split("/");
    if (
      !REPOSITORY.test(repo) ||
      owner === "." ||
      owner === ".." ||
      name === "." ||
      name === ".."
    ) {
      throw new Error(
        `the broker repository is not a GitHub owner/name: ${value}`,
      );
    }
    repos.add(repo);
  }
  if (repos.size > MAX_REPOSITORIES)
    throw new Error(
      `the broker pod repository list exceeds ${MAX_REPOSITORIES}`,
    );
  return [...repos].sort();
}

/**
 * Epoch 0 is the original payload, byte for byte; a later epoch names itself in the payload, so a
 * capability minted at one epoch verifies at no other (gateway's `brokerEpoch`).
 */
function capabilityPayload(
  subject: string,
  repos: readonly string[],
  epoch: number,
): string {
  return epoch === 0
    ? `pod-repos-v1\n${subject}\n${repos.join(",")}`
    : `pod-repos-v2\nepoch=${epoch}\n${subject}\n${repos.join(",")}`;
}

/**
 * The ONE capability a pod holds: a MAC over the person it acts as and the
 * canonical repository list for that pod. At gateway's broker it buys a
 * short-lived App installation token only for a listed repository the person may
 * write, one git operation at a time, or a short-lived gateway token for the
 * person's agents; it is worth nothing to GitHub. The same construction as
 * gateway's `src/broker/capability.ts` (`brokerCapability`), which recomputes it rather
 * than storing it; `tests/broker-contract.test.ts` pins the engine to the
 * vectors gateway produces.
 */
export function brokerSecret(
  authSecret: string,
  subject: string,
  repos: readonly string[],
  epoch = 0,
): string {
  if (!Number.isInteger(epoch) || epoch < 0)
    throw new Error("the broker epoch must be a non-negative integer");
  if (!SUBJECT.test(subject))
    throw new Error("the broker subject must be provider:accountId");
  const allowed = canonicalRepos(repos);
  const key = createHmac("sha256", authSecret)
    .update("factory-git-broker")
    .digest("hex");
  return createHmac("sha256", key)
    .update(capabilityPayload(subject, allowed, epoch))
    .digest("hex");
}

/**
 * The expiry proof for a capability: `<expires>.<mac>`, the MAC over the epoch, the time (unix
 * seconds), the person and the canonical list under the capability's own key. The capability is not
 * changed by it, so a gateway from before the proof still accepts the pod. Gateway's `brokerExpiry`
 * (`apps/gateway/src/broker/capability.ts`) makes the same bytes; `tests/broker-contract.test.ts` holds the two.
 */
export function brokerExpiry(
  authSecret: string,
  subject: string,
  repos: readonly string[],
  epoch: number,
  expires: number,
): string {
  if (!Number.isInteger(epoch) || epoch < 0)
    throw new Error("the broker epoch must be a non-negative integer");
  if (!Number.isInteger(expires) || expires < 1e8 || expires >= 1e11)
    throw new Error("the broker expiry is a unix time in seconds");
  if (!SUBJECT.test(subject))
    throw new Error("the broker subject must be provider:accountId");
  const allowed = canonicalRepos(repos);
  const key = createHmac("sha256", authSecret)
    .update("factory-git-broker")
    .digest("hex");
  const mac = createHmac("sha256", key)
    .update(
      `pod-repos-expiry-v1\nepoch=${epoch}\nexp=${expires}\n${subject}\n${allowed.join(",")}`,
    )
    .digest("hex");
  return `${expires}.${mac}`;
}

/**
 * The login service's subject for a GitHub login: `github:<numeric id>`, the
 * immutable id behind a login that can be renamed. Throws when GitHub cannot say
 * or answers about someone else: the capability binds this subject, so a pod
 * without one cannot be provisioned. `bearer` raises the rate limit and reaches
 * a login an unauthenticated call cannot.
 */
export async function githubSubject(
  login: string,
  fetchFn: FetchLike,
  bearer?: string,
): Promise<string> {
  const fail = (why: string) =>
    new Error(`could not resolve GitHub's id for ${login}: ${why}`);
  let res;
  try {
    res = await fetchFn(`${GITHUB_API}/users/${encodeURIComponent(login)}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "factory-engine",
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
    });
  } catch (e) {
    throw fail(messageOf(e));
  }
  if (!res.ok) throw fail(`GitHub answered HTTP ${res.status}`);
  const body = JSON.parse(await res.text()) as {
    id?: unknown;
    login?: unknown;
  };
  if (
    typeof body.id !== "number" ||
    !Number.isSafeInteger(body.id) ||
    typeof body.login !== "string" ||
    body.login.toLowerCase() !== login.toLowerCase()
  )
    throw fail("GitHub's answer is not that login's record");
  return `github:${body.id}`;
}

/** The person a pod acts as: the login, and the subject asked only when a broker needs it. */
export interface BrokerPerson {
  login: string;
  subject: () => Promise<string>;
}

/**
 * What a container needs to ask gateway for the person's git token: the
 * URL, the person it acts as, and the capability derived from them. Absent when
 * the host runs no gateway or holds no broker secret — the container then holds
 * no git credential. The person is asked only once it is needed. The Access
 * service token is read from the optional stack keys `brokerAccessClientId` /
 * `brokerAccessClientSecret` and travels only when both are set.
 *
 * Before answering, the broker is probed for every listed repository: a pod
 * whose person has not signed in, cannot write, or whose App cannot reach one
 * repository would fail its first clone, so provisioning refuses now.
 */
export async function brokerFor(
  spec: HostSpec,
  secrets: Record<string, string>,
  person: BrokerPerson,
  repositories: readonly string[],
  fetchFn: FetchLike,
  now: () => number = Date.now,
): Promise<BrokerEnv | undefined> {
  const block = spec.gateway;
  if (!block) return undefined;
  const authSecret = secrets[secretName(block.brokerSecretFrom)];
  if (!authSecret) return undefined;
  const accessId = secrets[BROKER_ACCESS_ID_SECRET];
  const accessSecret = secrets[BROKER_ACCESS_SECRET_SECRET];
  // Both halves or neither: half a service token is no token, and a lone
  // header would only be refused at the edge.
  const access =
    accessId && accessSecret ? { accessId, accessSecret } : undefined;
  const repos = canonicalRepos(repositories);
  const subject = await person.subject();
  const epoch = block.brokerEpoch ?? 0;
  const env: BrokerEnv = {
    url: `${runtimeOf(spec).gatewayOrigin(spec)}${BROKER_PATH}`,
    subject,
    secret: brokerSecret(authSecret, subject, repos, epoch),
    repos: repos.join(","),
    expiry: brokerExpiry(
      authSecret,
      subject,
      repos,
      epoch,
      Math.floor(now() / 1000) + BROKER_CAPABILITY_DAYS * 86_400,
    ),
    ...access,
  };
  // The engine asks the gateway as a browser would, at its own origin: on a host that is this
  // machine that is not the address a container uses (the runtime's `gatewayOrigin`).
  await probeRepos(
    env,
    `${engineGatewayOrigin(spec)}${BROKER_PATH}`,
    person.login,
    fetchFn,
  );
  return env;
}

async function probeRepos(
  env: BrokerEnv,
  brokerUrl: string,
  login: string,
  fetchFn: FetchLike,
): Promise<void> {
  const origin = new URL(brokerUrl).origin;
  for (const repo of env.repos.split(",")) {
    const url = `${brokerUrl}?probe=1&repo=${encodeURIComponent(repo)}`;
    const init = { method: "POST", headers: brokerHeaders(env) };
    let res: Awaited<ReturnType<FetchLike>> | undefined;
    for (let retries = 0; ; retries++) {
      const delay = BROKER_PROBE_RETRY_DELAYS_MS[retries];
      try {
        res = await fetchFn(url, init);
      } catch (e) {
        if (delay === undefined) {
          throw new Error(
            `gateway at ${origin} could not confirm ${login}'s access to ${repo}: ${messageOf(e)}`,
          );
        }
        await sleep(delay);
        continue;
      }
      // Broker-generated failures carry a stage. Retry only an untagged proxy
      // failure; this repeats the same signed, read-only probe and never skips
      // a check.
      if (
        !PROXY_UNAVAILABLE.has(res.status) ||
        res.headers?.get(BROKER_STAGE_HEADER) ||
        delay === undefined
      ) {
        break;
      }
      try {
        await res.text();
      } catch {
        // The proxy body is diagnostic only; retry even if it cannot be read.
      }
      await sleep(delay);
    }
    if (res.status === 204) continue;
    if (res.status === 404)
      throw new Error(
        `${login} has not signed in to gateway at ${origin} yet; run \`hq login --server ${origin}\` once, then provision`,
      );
    if (res.status === 403)
      throw new Error(
        `${login} does not have write access to ${repo}; grant write access, then provision again`,
      );
    const responseMeta: string[] = [];
    const metadataHeaders: [string, string][] = [
      ["stage", BROKER_STAGE_HEADER],
      ["cf-ray", "cf-ray"],
      ["server", "server"],
      ["content-type", "content-type"],
    ];
    for (const [label, header] of metadataHeaders) {
      const value = res.headers?.get(header);
      if (value)
        responseMeta.push(
          `${label}=${value.replace(/\s+/g, " ").trim().slice(0, 160)}`,
        );
    }
    const meta = responseMeta.length ? ` [${responseMeta.join("; ")}]` : "";
    let detail = "";
    try {
      detail = responseDetail(
        await res.text(),
        res.headers?.get("content-type") ?? null,
      );
    } catch {
      // Keep the status as the diagnostic when the response body is unavailable.
    }
    throw new Error(
      `gateway at ${origin} could not confirm ${login}'s access to ${repo}: HTTP ${res.status}${meta}${detail ? `: ${detail}` : ""}`,
    );
  }
}

/** The capability headers every broker request carries (the probe's, exactly). */
function brokerHeaders(env: BrokerEnv): Record<string, string> {
  return {
    authorization: `Bearer ${env.secret}`,
    "x-factory-subject": env.subject,
    "x-factory-repos": env.repos,
    ...(env.expiry ? { "x-factory-expiry": env.expiry } : {}),
    ...(env.accessId && env.accessSecret
      ? {
          "CF-Access-Client-Id": env.accessId,
          "CF-Access-Client-Secret": env.accessSecret,
        }
      : {}),
  };
}
