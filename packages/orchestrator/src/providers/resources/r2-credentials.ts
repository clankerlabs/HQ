import * as crypto from "node:crypto";
import type { FetchLike } from "../ingress/cloudflare-tunnel.js";

/**
 * The S3 credential for R2, derived from the Cloudflare token this host already has
 * — so an adopter never hand-makes one.
 *
 * WHY IT EXISTS. CLANKER.NET is bring-your-own-cloud: an adopter supplies a
 * Cloudflare API token and the factory stands the host up. A step that says "now
 * open the dashboard and mint an R2 token" is a product defect rather than an
 * operator convenience — it is the one thing in the path nobody can automate away,
 * and every adopter hits it.
 *
 * WHAT AN R2 S3 CREDENTIAL IS, because the derivation reads like a trick and is not:
 * a Cloudflare API token carrying R2 permissions, in S3 form. The access key id is
 * the TOKEN ID and the secret access key is the SHA-256 of the token VALUE.
 * A host-bucket key pair (`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`) built by hand
 * follows exactly this recipe, so this is an existing pattern, mechanised.
 *
 * IT DOES NOT MINT A SCOPED TOKEN, deliberately. Creating a bucket-scoped API token
 * is possible in principle and is a pattern NEITHER repository has: no workflow of
 * an adopter's touches `/user/tokens`, and its storage module
 * declares `r2Token` and leaves it unassigned. Introducing one here would need a
 * Cloudflare scope (`User API Tokens: Edit`) that neither project's token is
 * documented to carry, so the first adopter to try it would meet a 403 in the middle
 * of a converge. The credential below works with the token everyone already has.
 *
 * WHAT THAT COSTS, carried as a field rather than left implicit: the deployment's
 * token is ACCOUNT-WIDE, so this credential reaches every bucket in the account,
 * while `gateway.bucketKeyIdFrom` asks for keys whose bucket "must hold nothing else".
 * A working credential with the wrong blast radius looks exactly like a right one,
 * so `scoped` is false and the caller says so where an operator will read it.
 */
export interface R2CredentialArgs {
  /** The Cloudflare API token this deployment already uses. */
  apiToken: string;
  /** The account the buckets are in: the one an account-owned token is verified at. */
  accountId: string;
  fetch: FetchLike;
}

export interface R2Credential {
  accessKeyId: string;
  secretAccessKey: string;
  /**
   * Whether the credential can reach ONLY the bucket it is for.
   *
   * Always false here, and present so the caller reports it rather than a reader
   * discovering it. It becomes meaningful the day a scoped token is minted instead.
   */
  scoped: boolean;
}

/** The S3 secret access key for a token value — Cloudflare's own derivation. */
export function secretFromTokenValue(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

interface CfResponse<T> {
  success?: boolean;
  result?: T;
  errors?: { code?: number; message?: string }[];
}

/**
 * Cloudflare's envelope, or an empty one.
 *
 * `FetchLike` gives text rather than JSON on purpose — the same injected shape
 * `empty-r2.ts` and the tunnel provider use, so a test needs no HTTP. A body that is
 * not JSON is a gateway error page or a truncated response, and the caller turns the
 * empty envelope into a named failure with the status in it.
 */
function parse<T>(text: string): CfResponse<T> {
  try {
    return JSON.parse(text) as CfResponse<T>;
  } catch {
    return {};
  }
}

function describeErrors(body: CfResponse<unknown>): string {
  const errs = body.errors ?? [];
  if (!errs.length) return "no error detail";
  return errs.map((e) => `${e.code ?? "?"}: ${e.message ?? "?"}`).join("; ");
}

/**
 * The S3 pair for this deployment's Cloudflare token.
 *
 * Verifying a token is the only way to learn its own id, and Cloudflare verifies a person's token
 * and an account's at different addresses, each refusing the other's: both are asked. The reads change
 * nothing and are retried, so a blip does not cost the caller a credential it could have had.
 */
export async function r2CredentialFromToken(
  args: R2CredentialArgs,
): Promise<R2Credential> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (const owner of ["user", `accounts/${args.accountId}`]) {
      try {
        const res = await args.fetch(
          `https://api.cloudflare.com/client/v4/${owner}/tokens/verify`,
          { headers: { authorization: `Bearer ${args.apiToken}` } },
        );
        const body = parse<{ id: string }>(await res.text());
        if (!res.ok || body.success === false || !body.result?.id) {
          throw new Error(
            `could not read the Cloudflare token's own id (${res.status}): ${describeErrors(body)}`,
          );
        }
        return {
          accessKeyId: body.result.id,
          secretAccessKey: secretFromTokenValue(args.apiToken),
          scoped: false,
        };
      } catch (e) {
        last = e;
      }
    }
  }
  throw new Error(
    `${last instanceof Error ? last.message : String(last)}. Without the token's id no S3 access key id can be derived: check that the token is active and belongs to the account ${args.accountId}, or to a person in it.`,
  );
}
