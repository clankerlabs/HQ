// Taking a credential back at the service that issued it. A connection that ends leaves its credential in the OUTBOX (the
// Auth object's `revocations`, src/connect/store.ts) in the same write that removes the row; it stays there, backed off,
// until the issuer took it. A request that ended a connection tries at once, the object's alarm keeps trying.
import { authStore } from "../auth/client.ts";
import type { Env, Settings } from "../shared/env.ts";
import { discover } from "./discovery.ts";
import { ConnectFailure } from "./failure.ts";
import { call, postForm } from "./oauth.ts";
import { type ConnectServer, connectServers } from "./servers.ts";
import {
  type Credential,
  connectKey,
  openCredential,
  sealValue,
} from "./vault.ts";

/** A credential that waits in the outbox, claimed by whoever tries it now. */
export interface Revocation {
  readonly id: number;
  readonly login: string;
  readonly name: string;
  readonly blob: string;
}
/** Where the rows of the outbox live: the Auth object, called from the Worker, or itself. */
export interface Outbox {
  revoked(id: number): void | Promise<void>;
  revokeFailed(id: number): void | Promise<void>;
}

/**
 *   done         the issuer took it, or says it is not valid any more: the row goes
 *   unsupported  there is no way to take it back (no revokeUrl, no revocation endpoint): the row goes
 *   retry        the issuer could not be asked, or answered a failure: the row stays, backed off
 */
type Outcome = "done" | "unsupported" | "retry";

async function revoke(
  server: ConnectServer,
  credential: Credential,
): Promise<Outcome> {
  // A minted key is not an OAuth token, so RFC 7009 would revoke nothing: it revokes ITSELF at `revokeUrl`, or nowhere.
  if ("key" in credential) {
    if (!server.revokeUrl) return "unsupported";
    const { ok, status } = await call(server.revokeUrl, "token", {
      method: "DELETE",
      headers: { authorization: `Bearer ${credential.key}` },
    });
    return ok || [401, 404, 410].includes(status) ? "done" : "retry";
  }
  const { revocationEndpoint } = await discover(server);
  if (!revocationEndpoint) return "unsupported";
  const { client_id, access_token, refresh_token } = credential;
  const answers = [
    await postForm(revocationEndpoint, {
      token: access_token,
      token_type_hint: "access_token",
      client_id,
    }),
  ];
  if (refresh_token)
    answers.push(
      await postForm(revocationEndpoint, {
        token: refresh_token,
        token_type_hint: "refresh_token",
        client_id,
      }),
    );
  return answers.some((a) => a.status >= 500 || a.redirected)
    ? "retry"
    : "done";
}

const outcomeOf = (
  server: ConnectServer,
  credential: Credential,
): Promise<Outcome> =>
  revoke(server, credential).catch((e) =>
    e instanceof ConnectFailure && e.code === "unsupported"
      ? "unsupported"
      : "retry",
  );

async function tryOnce(env: Settings, row: Revocation): Promise<Outcome> {
  const key = await connectKey(env);
  // Without the key nothing opens; it may come back.
  if (!key) return "retry";
  // A server the fleet no longer declares, or a row that does not open, can never be revoked from here.
  const server = connectServers(env).find((s) => s.name === row.name);
  const credential = server && (await openCredential(key, row));
  return credential ? outcomeOf(server, credential) : "unsupported";
}

/** Tries one claimed row and settles it in the outbox. Says whether the issuer took the credential. */
export async function settle(
  env: Settings,
  outbox: Outbox,
  row: Revocation,
): Promise<boolean> {
  const outcome = await tryOnce(env, row).catch((): Outcome => "retry");
  await (outcome === "retry"
    ? outbox.revokeFailed(row.id)
    : outbox.revoked(row.id));
  return outcome === "done";
}

/** A request's own try at a row it just queued. Never throws: the row is safe, and the alarm is the net under it. */
export async function revokeNow(env: Env, id: number): Promise<boolean> {
  try {
    const outbox = authStore(env).connections;
    const row = await outbox.claimRevocation(id);
    return row !== null && (await settle(env, outbox, row));
  } catch {
    return false;
  }
}

/**
 * A credential that was issued and has nowhere to be kept (the store refused it, or the row it would have renewed is
 * gone): taken back now, or queued for the alarm when the issuer does not answer.
 */
export async function abandon(
  env: Env,
  key: CryptoKey,
  server: ConnectServer,
  login: string,
  credential: Credential,
): Promise<void> {
  if ((await outcomeOf(server, credential)) !== "retry") return;
  try {
    await authStore(env).connections.queueRevocation({
      login,
      name: server.name,
      kind: "key" in credential ? "key" : "oauth",
      blob: await sealValue(key, login, server.name, credential),
    });
  } catch (e) {
    // The store is down as well: nothing more can be done from here.
    console.error(
      JSON.stringify({
        connect: server.name,
        login,
        outcome: "revoke:lost",
        detail: String(e).slice(0, 200),
      }),
    );
  }
}
