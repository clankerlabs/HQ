/**
 * What a client's Durable Object keeps for its mailing lists, and the tokens
 * that name it from outside. Nothing here reaches a provider: it stores state
 * and hands deliveries to the object's queue.
 *
 * Keys (all inside ONE client's object, so a client's lists never meet another's):
 *   sub:{list}:{subId}          an active subscriber (the address, when it joined)
 *   pend:{tokenHash}            a pending address, found by the hash of its confirm token
 *   pendaddr:{list}:{subId}     what was mailed to a pending address (the anti-abuse window)
 *   lsent:{keyHash}:{subId}     this idempotency key was sent to this subscriber
 *   lmsg:{id}                   one message's text, shared by every subscriber's job
 *
 * Tokens. A confirm token is 256 random bits; only its sha256 is stored and it
 * is compared in constant time. An unsubscribe link needs the same value in
 * EVERY message, which a stored hash cannot give back, so it is a keyed MAC over
 * the subscriber id (the service's key, constant-time compared) instead.
 *
 * An address is stored once, lower-case, in the subscriber's row and in the job
 * that mails it. It is never logged, never in a webhook and never in an error.
 */
import { LIST_TOKEN_SEPARATOR, CLIENT_ID, LIST_NAME } from "../contract.ts";
import type { ClientLimits } from "../contract.ts";
import { constantTimeEqual, sha256Hex } from "../crypto.ts";
import { listMac, type ServiceKeys } from "./keys.ts";
import type { Delivery } from "./object.ts";
import type { DurableStorageLike } from "./types.ts";

/** A pending address expires, and is deleted, this long after it was first asked for. */
export const PENDING_TTL_MS = 3 * 86_400_000;
/** A pending address is mailed at most once in this window... */
export const CONFIRM_WINDOW_MS = 3_600_000;
/** ...and at most this many times before it expires. */
export const CONFIRM_MAX_MAILS = 3;
/** A send is remembered per (idempotency key, address) for this long. */
export const SENT_REMEMBER_MS = 7 * 86_400_000;
/** How long one message's shared text is kept (past the longest a job lives). */
const MESSAGE_KEEP_MS = 8 * 86_400_000;

const PAGE = 500;
const SUB = "sub:";
const PEND = "pend:";
const PENDADDR = "pendaddr:";
const LSENT = "lsent:";
const LMSG = "lmsg:";

/** The prefixes whose rows carry an `exp` and are deleted by the object's sweep. */
export const LIST_EXPIRING_PREFIXES = [PEND, PENDADDR, LSENT, LMSG];

interface Held<T> {
  exp: number;
  value: T;
}
interface Sub {
  email: string;
  at: number;
}
interface Pend {
  tokenHash: string;
  list: string;
  subId: string;
  email: string;
  confirmed?: true;
}
interface PendAddr {
  tokenHash: string;
  lastMailAt: number;
  mails: number;
}
export interface ListMessage {
  list: string;
  displayName: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  /** The service's origin, for the unsubscribe link. */
  origin: string;
  privacyUrl: string;
  /** Jobs not yet finished; the row is deleted at 0. */
  remaining: number;
}

type MailDelivery = Extract<Delivery, { kind: "mail" }>;

export interface SubscribeCommand {
  clientId: string;
  list: string;
  limits: ClientLimits;
  ipHash: string;
  subId: string;
  email: string;
  /** sha256 (hex) of the confirm token the mail carries. */
  tokenHash: string;
  /** The confirmation mail, sent only when the address is new and not mailed lately. */
  confirm: MailDelivery;
}
export interface ConfirmCommand {
  tokenHash: string;
  /** The lists the client's record has enabled: a pending address of any other is not activated. */
  enabled: string[];
}
export interface UnsubscribeCommand {
  list: string;
  subId: string;
}
export interface CountCommand {
  list: string;
}
export interface ListSendCommand {
  clientId: string;
  list: string;
  limits: ClientLimits;
  idempotencyKey: string;
  messageId: string;
  displayName: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  origin: string;
  privacyUrl: string;
}

export type ListAnswer<T = object> =
  | ({ ok: true } & T)
  | { ok: false; code: "RATE_LIMITED" | "QUOTA_EXCEEDED"; retryAfter: number };

/** What the store needs from its object. */
export interface ListHost {
  storage: DurableStorageLike;
  now(): number;
  /** Something expires at `exp`: make sure the sweep runs then. */
  expireAt(exp: number): Promise<void>;
  enqueue(
    clientId: string,
    deliveries: Delivery[],
    attemptNow: boolean,
  ): Promise<void>;
  /** Take up to `want` sends from today's cap. */
  takeDay(
    clientId: string,
    cap: number,
    want: number,
  ): Promise<{ granted: number; retryAfter: number }>;
}

/** The subscriber id of an address in a list: a hash, so the same address is one row. */
export async function subscriberId(
  list: string,
  address: string,
): Promise<string> {
  return (await sha256Hex(`subscriber\u0000${list}\u0000${address}`)).slice(
    0,
    32,
  );
}

/** 256 random bits, URL-safe. */
export function randomSecret(): string {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const SECRET = /^[A-Za-z0-9_-]{43}$/;
const SUB_ID = /^[0-9a-f]{32}$/;
const MAC = /^[0-9a-f]{64}$/;

export const confirmToken = (clientId: string, secret: string) =>
  `${clientId}${LIST_TOKEN_SEPARATOR}${secret}`;

export function parseConfirmToken(
  t: string | null,
): { clientId: string; secret: string } | null {
  const parts = (t ?? "").split(LIST_TOKEN_SEPARATOR);
  if (
    parts.length !== 2 ||
    !CLIENT_ID.test(parts[0]!) ||
    !SECRET.test(parts[1]!)
  )
    return null;
  return { clientId: parts[0]!, secret: parts[1]! };
}

export async function unsubscribeToken(
  keys: ServiceKeys,
  clientId: string,
  list: string,
  subId: string,
): Promise<string> {
  const mac = await listMac(keys, "unsubscribe", [clientId, list, subId]);
  return [clientId, list, subId, mac].join(LIST_TOKEN_SEPARATOR);
}

/** The parts of an unsubscribe token, only if its MAC verifies (constant-time). */
export async function parseUnsubscribeToken(
  keys: ServiceKeys,
  t: string | null,
): Promise<{ clientId: string; list: string; subId: string } | null> {
  const parts = (t ?? "").split(LIST_TOKEN_SEPARATOR);
  if (parts.length !== 4) return null;
  const [clientId, list, subId, mac] = parts as [
    string,
    string,
    string,
    string,
  ];
  if (
    !CLIENT_ID.test(clientId) ||
    !LIST_NAME.test(list) ||
    !SUB_ID.test(subId) ||
    !MAC.test(mac)
  )
    return null;
  const want = await listMac(keys, "unsubscribe", [clientId, list, subId]);
  return constantTimeEqual(want, mac) ? { clientId, list, subId } : null;
}

/** The footer every list message carries, whatever the sender wrote. */
export function listFooter(
  m: Pick<ListMessage, "displayName" | "list" | "privacyUrl">,
  unsubscribeUrl: string,
): { text: string; html: string } {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const why = `You get this because you subscribed to the ${m.list} list of ${m.displayName}.`;
  return {
    text: [
      "",
      "--",
      why,
      `Leave the list: ${unsubscribeUrl}`,
      `How your address is handled: ${m.privacyUrl}`,
      "",
    ].join("\n"),
    html: `<hr><p style="font-size:12px;color:#666">${esc(why)} <a href="${esc(unsubscribeUrl)}">Leave the list</a>. <a href="${esc(m.privacyUrl)}">How your address is handled</a>.</p>`,
  };
}

export class ListStore {
  private readonly host: ListHost;

  constructor(host: ListHost) {
    this.host = host;
  }

  private get storage() {
    return this.host.storage;
  }

  private async held<T>(key: string): Promise<Held<T> | undefined> {
    const r = await this.storage.get<Held<T>>(key);
    if (!r) return undefined;
    if (r.exp <= this.host.now()) {
      await this.storage.delete(key);
      return undefined;
    }
    return r;
  }

  /** A sign-up: nothing is said about whether the address was known; only a new, un-mailed one is mailed. */
  async subscribe(cmd: SubscribeCommand): Promise<void> {
    const now = this.host.now();
    if (await this.storage.get(`${SUB}${cmd.list}:${cmd.subId}`)) return;
    const addrKey = `${PENDADDR}${cmd.list}:${cmd.subId}`;
    const prior = await this.held<PendAddr>(addrKey);
    let exp = now + PENDING_TTL_MS;
    let mails = 0;
    if (prior && !(await this.pendingConfirmed(prior.value.tokenHash))) {
      if (
        now - prior.value.lastMailAt < CONFIRM_WINDOW_MS ||
        prior.value.mails >= CONFIRM_MAX_MAILS
      )
        return;
      await this.storage.delete(`${PEND}${prior.value.tokenHash}`);
      exp = prior.exp;
      mails = prior.value.mails;
    }
    await this.storage.put<Held<Pend>>(`${PEND}${cmd.tokenHash}`, {
      exp,
      value: {
        tokenHash: cmd.tokenHash,
        list: cmd.list,
        subId: cmd.subId,
        email: cmd.email,
      },
    });
    await this.storage.put<Held<PendAddr>>(addrKey, {
      exp,
      value: { tokenHash: cmd.tokenHash, lastMailAt: now, mails: mails + 1 },
    });
    await this.host.expireAt(exp);
    await this.host.enqueue(
      cmd.clientId,
      [{ ...cmd.confirm, until: exp }],
      false,
    );
  }

  private async pendingConfirmed(tokenHash: string): Promise<boolean> {
    const p = await this.storage.get<Held<Pend>>(`${PEND}${tokenHash}`);
    return p?.value.confirmed === true;
  }

  /** The confirm link: makes the address active. Idempotent for the life of the pending row. */
  async confirm(
    cmd: ConfirmCommand,
  ): Promise<{ list: string } | "not_enabled" | null> {
    const row = await this.held<Pend>(`${PEND}${cmd.tokenHash}`);
    if (!row || !constantTimeEqual(row.value.tokenHash, cmd.tokenHash))
      return null;
    const { list, subId, email } = row.value;
    if (!cmd.enabled.includes(list)) return "not_enabled";
    if (!row.value.confirmed) {
      const key = `${SUB}${list}:${subId}`;
      if (!(await this.storage.get(key)))
        await this.storage.put<Sub>(key, { email, at: this.host.now() });
      await this.storage.put<Held<Pend>>(`${PEND}${cmd.tokenHash}`, {
        exp: row.exp,
        value: { ...row.value, confirmed: true },
      });
    }
    return { list };
  }

  /** The unsubscribe link: deletes the address and everything pending for it. */
  async unsubscribe(cmd: UnsubscribeCommand): Promise<void> {
    await this.storage.delete(`${SUB}${cmd.list}:${cmd.subId}`);
    const addrKey = `${PENDADDR}${cmd.list}:${cmd.subId}`;
    const addr = await this.storage.get<Held<PendAddr>>(addrKey);
    if (addr) await this.storage.delete(`${PEND}${addr.value.tokenHash}`);
    await this.storage.delete(addrKey);
  }

  async count(list: string): Promise<number> {
    let n = 0;
    await this.eachSubscriber(list, async () => {
      n++;
    });
    return n;
  }

  private async eachSubscriber(
    list: string,
    fn: (subId: string, sub: Sub) => Promise<void>,
  ): Promise<void> {
    const prefix = `${SUB}${list}:`;
    let after: string | undefined;
    for (;;) {
      const page = await this.storage.list<Sub>({
        prefix,
        limit: PAGE,
        ...(after ? { startAfter: after } : {}),
      });
      for (const [k, v] of page) {
        await fn(k.slice(prefix.length), v);
        after = k;
      }
      if (page.size < PAGE) return;
    }
  }

  /**
   * A broadcast: one job per active address that this idempotency key has not
   * reached, as many as today's cap allows. Each address is marked BEFORE its
   * job is stored, so a retry can lose a message to a crash but never send one twice.
   */
  async send(cmd: ListSendCommand): Promise<
    ListAnswer<{
      active: number;
      accepted: number;
      alreadySent: number;
      deferred: number;
      retryAfter: number;
    }>
  > {
    const keyHash = (
      await sha256Hex(`${cmd.list}\u0000${cmd.idempotencyKey}`)
    ).slice(0, 32);
    const unsent: { subId: string; email: string }[] = [];
    let active = 0;
    let alreadySent = 0;
    await this.eachSubscriber(cmd.list, async (subId, sub) => {
      active++;
      if (await this.held(`${LSENT}${keyHash}:${subId}`)) alreadySent++;
      else unsent.push({ subId, email: sub.email });
    });
    const { granted, retryAfter } = await this.host.takeDay(
      cmd.clientId,
      cmd.limits.sendsPerDay,
      unsent.length,
    );
    if (granted > 0) {
      const now = this.host.now();
      await this.storage.put<Held<ListMessage>>(`${LMSG}${cmd.messageId}`, {
        exp: now + MESSAGE_KEEP_MS,
        value: {
          list: cmd.list,
          displayName: cmd.displayName,
          ...(cmd.replyTo ? { replyTo: cmd.replyTo } : {}),
          subject: cmd.subject,
          text: cmd.text,
          ...(cmd.html !== undefined ? { html: cmd.html } : {}),
          origin: cmd.origin,
          privacyUrl: cmd.privacyUrl,
          remaining: granted,
        },
      });
      const deliveries: Delivery[] = [];
      for (const { subId, email } of unsent.slice(0, granted)) {
        await this.storage.put<Held<1>>(`${LSENT}${keyHash}:${subId}`, {
          exp: now + SENT_REMEMBER_MS,
          value: 1,
        });
        deliveries.push({
          kind: "list",
          to: email,
          list: cmd.list,
          subId,
          msg: cmd.messageId,
        });
      }
      await this.host.expireAt(now + MESSAGE_KEEP_MS);
      await this.host.expireAt(now + SENT_REMEMBER_MS);
      await this.host.enqueue(cmd.clientId, deliveries, false);
    }
    return {
      ok: true,
      active,
      accepted: granted,
      alreadySent,
      deferred: unsent.length - granted,
      retryAfter,
    };
  }

  /** What a list job needs to be mailed, or why it must not be. */
  async forJob(
    list: string,
    subId: string,
    msg: string,
  ): Promise<ListMessage | "unsubscribed" | "missing"> {
    if (!(await this.storage.get(`${SUB}${list}:${subId}`)))
      return "unsubscribed";
    const m = await this.storage.get<Held<ListMessage>>(`${LMSG}${msg}`);
    return m ? m.value : "missing";
  }

  /** Jobs of one message ended (delivered or dropped): delete its text with the last. */
  async finish(msg: string, n: number): Promise<void> {
    const key = `${LMSG}${msg}`;
    const m = await this.storage.get<Held<ListMessage>>(key);
    if (!m) return;
    const remaining = m.value.remaining - n;
    if (remaining <= 0) await this.storage.delete(key);
    else
      await this.storage.put<Held<ListMessage>>(key, {
        exp: m.exp,
        value: { ...m.value, remaining },
      });
  }
}
