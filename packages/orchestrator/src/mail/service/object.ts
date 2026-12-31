/**
 * One Durable Object per client (`idFromName(clientId)`): that client's rate
 * limits, daily caps, dedupe and idempotency records, and its delivery queue.
 * Nothing in here is shared between clients, so one client exhausting its
 * quota or flooding its queue leaves every other client untouched.
 *
 * The Worker decides WHAT to deliver (policy and content); this object decides
 * WHETHER (limits) and makes sure it is delivered (a stored job, an immediate
 * attempt, alarm retries with backoff, dropped after seven days).
 */
import {
  WEBHOOK_HEADERS,
  webhookCanonical,
  type ClientLimits,
  type MailErrorCode,
  type SendResult,
} from "../contract.ts";
import { sha256Hex, sign } from "../crypto.ts";
import { KeyRing } from "./keys.ts";
import {
  LIST_EXPIRING_PREFIXES,
  ListStore,
  listFooter,
  unsubscribeToken,
  type CountCommand,
  type SubscribeCommand,
} from "./list-store.ts";
import {
  providerFor,
  ProviderError,
  type MailProvider,
} from "./providers/index.ts";
import type {
  DurableStateLike,
  DurableStorageLike,
  MailDeps,
  MailEnv,
} from "./types.ts";
import {
  configOf,
  fetchOf,
  idOf,
  json,
  logEvent,
  nowOf,
  utcDay,
  utcHour,
} from "./util.ts";

/** One message the queue must get out. */
export type Delivery =
  | {
      kind: "mail";
      to: string;
      displayName: string;
      replyTo?: string;
      subject: string;
      text: string;
      /** Dropped, not retried, once this time (epoch ms) has passed. */
      until?: number;
    }
  /** One subscriber's copy of a list message; the shared text is `lmsg:{msg}`. */
  | { kind: "list"; to: string; list: string; subId: string; msg: string }
  | { kind: "webhook"; url: string; deliveryId: string; body: string };

export interface Job {
  id: string;
  clientId: string;
  createdAt: number;
  attempts: number;
  nextAt: number;
  delivery: Delivery;
}

export interface SubmitCommand {
  clientId: string;
  id: string;
  limits: ClientLimits;
  ipHash: string;
  /** sha256 of form + email: the same request twice within a day is accepted once. */
  dedupeKey?: string;
  deliveries: Delivery[];
}

export interface SendCommand {
  clientId: string;
  messageId: string;
  limits: ClientLimits;
  idempotencyKey?: string;
  /** Every recipient in request order; a skipped one carries its code. */
  recipients: { to: string; skipped?: MailErrorCode }[];
  /** One mail per recipient that is not skipped. */
  deliveries: Delivery[];
}

export interface InboundCommand {
  clientId: string;
  limits: ClientLimits;
  deliveries: Delivery[];
}

export type CommandAnswer =
  | { ok: true; id: string; duplicate?: boolean }
  | { ok: true; result: SendResult }
  | { ok: false; code: MailErrorCode; retryAfter: number };

/** The most jobs one alarm attempts: a long list is delivered over several alarms, within a Worker's subrequest budget. */
export const MAX_ATTEMPTS_PER_ALARM = 25;

/** Wait after the n-th failure (1-based): 1m, 5m, 30m, 2h, 12h, then daily. */
export const BACKOFF_MS = [
  60_000, 300_000, 1_800_000, 7_200_000, 43_200_000, 86_400_000,
];
/** A job older than this is dropped instead of retried. */
export const MAX_JOB_AGE_MS = 7 * 86_400_000;
/** How long a dedupe or idempotency record holds. */
const REMEMBER_MS = 86_400_000;
/** A new job's first alarm, should the immediate attempt never report back. */
const FIRST_RETRY_MS = BACKOFF_MS[0]!;

const DAY = "day:";
const IP = "ip:";
const JOB = "job:";
const DEDUPE = "dedupe:";
const IDEM = "idem:";
const SWEEP_AT = "meta:sweepAt";

interface DayCount {
  submissions: number;
  sends: number;
  inbound: number;
}

interface Remembered<T> {
  exp: number;
  value: T;
}

export function backoffFor(attempts: number): number {
  return BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]!;
}

export class ClientObjectCore {
  private readonly storage: DurableStorageLike;
  private readonly keys = new KeyRing();
  private readonly inFlight = new Set<string>();
  private provider?: MailProvider;
  private readonly lists: ListStore;

  private readonly env: MailEnv;
  private readonly deps: MailDeps;

  constructor(state: DurableStateLike, env: MailEnv, deps: MailDeps = {}) {
    this.env = env;
    this.deps = deps;

    this.storage = state.storage;
    this.lists = new ListStore({
      storage: this.storage,
      now: () => this.now(),
      expireAt: (exp) => this.expireAt(exp),
      enqueue: async (clientId, deliveries, attemptNow) => {
        await this.enqueue(clientId, deliveries, attemptNow);
      },
      takeDay: (clientId, cap, want) => this.takeDay(clientId, cap, want),
    });
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST") return json(405, { ok: false });
    const body = (await request.json()) as never;
    if (path.startsWith("/lists/"))
      return json(200, await this.listCommand(path, body));
    let answer: CommandAnswer;
    if (path === "/submit") answer = await this.submit(body);
    else if (path === "/send") answer = await this.send(body);
    else if (path === "/inbound") answer = await this.inbound(body);
    else return json(404, { ok: false });
    return json(200, answer);
  }

  /** The list commands; each answers JSON the Worker reads (see `lists.ts`). */
  private async listCommand(path: string, body: never): Promise<unknown> {
    switch (path) {
      case "/lists/subscribe": {
        const cmd = body as SubscribeCommand;
        const refused = await this.admit(cmd.clientId, cmd.limits, cmd.ipHash);
        if (refused) return refused;
        const day = await this.countDay(
          cmd.clientId,
          "submissions",
          cmd.limits.submissionsPerDay,
        );
        if (day) return day;
        await this.lists.subscribe(cmd);
        return { ok: true };
      }
      case "/lists/confirm":
        return { ok: true, confirmed: await this.lists.confirm(body) };
      case "/lists/unsubscribe":
        await this.lists.unsubscribe(body);
        return { ok: true };
      case "/lists/count":
        return {
          ok: true,
          active: await this.lists.count((body as CountCommand).list),
        };
      case "/lists/send":
        return this.lists.send(body);
      default:
        return { ok: false };
    }
  }

  /** The per-address hourly limit shared by every public post (forms and sign-ups). */
  private async admit(
    clientId: string,
    limits: ClientLimits,
    ipHash: string,
  ): Promise<CommandAnswer | null> {
    const now = this.now();
    const hour = utcHour(now);
    await this.dropStale(IP, `${IP}${hour}:`);
    const ipKey = `${IP}${hour}:${ipHash}`;
    const used = (await this.storage.get<number>(ipKey)) ?? 0;
    if (used >= limits.submissionsPerIpHour) {
      logEvent(this.deps, "mail.refused", clientId, "rate_limited");
      return {
        ok: false,
        code: "RATE_LIMITED",
        retryAfter: Math.ceil(((hour + 1) * 3_600_000 - now) / 1000),
      };
    }
    await this.storage.put(ipKey, used + 1);
    return null;
  }

  /** A form submission: per-address rate, dedupe, daily cap, then its deliveries. */
  async submit(cmd: SubmitCommand): Promise<CommandAnswer> {
    const limited = await this.admit(cmd.clientId, cmd.limits, cmd.ipHash);
    if (limited) return limited;

    if (cmd.dedupeKey) {
      const seen = await this.remembered<string>(`${DEDUPE}${cmd.dedupeKey}`);
      if (seen !== undefined) {
        logEvent(this.deps, "mail.refused", cmd.clientId, "duplicate");
        return { ok: true, id: seen, duplicate: true };
      }
    }

    const refused = await this.countDay(
      cmd.clientId,
      "submissions",
      cmd.limits.submissionsPerDay,
    );
    if (refused) return refused;

    if (cmd.dedupeKey) await this.remember(`${DEDUPE}${cmd.dedupeKey}`, cmd.id);
    await this.enqueueAndAttempt(cmd.clientId, cmd.deliveries);
    return { ok: true, id: cmd.id };
  }

  /** A backend's `/v1/send`: idempotency, daily cap, then one mail per recipient. */
  async send(cmd: SendCommand): Promise<CommandAnswer> {
    const idemKey = cmd.idempotencyKey
      ? `${IDEM}${await sha256Hex(cmd.idempotencyKey)}`
      : undefined;
    if (idemKey) {
      const prior = await this.remembered<SendResult>(idemKey);
      if (prior) return { ok: true, result: prior };
    }
    const refused = await this.countDay(
      cmd.clientId,
      "sends",
      cmd.limits.sendsPerDay,
    );
    if (refused) return refused;

    const outcomes = await this.enqueueAndAttempt(cmd.clientId, cmd.deliveries);
    const byTo = new Map<string, "delivered" | "queued" | "dropped">();
    cmd.deliveries.forEach((d, i) => {
      if (d.kind === "mail") byTo.set(d.to, outcomes[i]!);
    });
    const result: SendResult = {
      messageId: cmd.messageId,
      results: cmd.recipients.map(({ to, skipped }) => {
        if (skipped) return { to, status: "skipped", code: skipped };
        const o = byTo.get(to);
        if (o === "delivered" || o === "queued") return { to, status: o };
        return { to, status: "skipped", code: "PROVIDER_FAILED" };
      }),
    };
    if (idemKey) await this.remember(idemKey, result);
    return { ok: true, result };
  }

  /** Inbound mail's webhook, capped per day like submissions (a mail flood cannot fill the queue). */
  async inbound(cmd: InboundCommand): Promise<CommandAnswer> {
    const refused = await this.countDay(
      cmd.clientId,
      "inbound",
      cmd.limits.submissionsPerDay,
    );
    if (refused) return refused;
    await this.enqueueAndAttempt(cmd.clientId, cmd.deliveries);
    return { ok: true, id: "" };
  }

  /** The alarm: attempt every due job, sweep expired records, set the next alarm. */
  async alarm(): Promise<void> {
    const now = this.now();
    const jobs = await this.storage.list<Job>({ prefix: JOB });
    const due = [...jobs.values()].filter(
      (j) => j.nextAt <= now && !this.inFlight.has(j.id),
    );
    const batch = due.slice(0, MAX_ATTEMPTS_PER_ALARM);
    const outcomes = await Promise.all(batch.map((j) => this.attempt(j)));
    // A list message's shared text goes with its last job, counted once per message after the batch.
    const finished = new Map<string, number>();
    batch.forEach((j, i) => {
      if (j.delivery.kind === "list" && outcomes[i] !== "queued")
        finished.set(j.delivery.msg, (finished.get(j.delivery.msg) ?? 0) + 1);
    });
    for (const [msg, n] of finished) await this.lists.finish(msg, n);
    const sweepAt = await this.storage.get<number>(SWEEP_AT);
    if (sweepAt !== undefined && sweepAt <= now) await this.sweep();
    await this.reschedule();
  }

  private now(): number {
    return nowOf(this.deps);
  }

  /** Take up to `want` sends from today's cap; the rest wait for tomorrow's. */
  private async takeDay(
    clientId: string,
    cap: number,
    want: number,
  ): Promise<{ granted: number; retryAfter: number }> {
    const now = this.now();
    const day = utcDay(now);
    await this.dropStale(DAY, `${DAY}${day}`);
    const key = `${DAY}${day}`;
    const count = (await this.storage.get<DayCount>(key)) ?? {
      submissions: 0,
      sends: 0,
      inbound: 0,
    };
    const granted = Math.max(0, Math.min(want, cap - count.sends));
    if (granted > 0) {
      count.sends += granted;
      await this.storage.put(key, count);
    }
    if (granted < want)
      logEvent(this.deps, "mail.refused", clientId, "quota_sends");
    const next = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
    return { granted, retryAfter: Math.ceil((next - now) / 1000) };
  }

  /** Make sure the sweep runs by `exp` (it deletes every record that has expired). */
  private async expireAt(exp: number): Promise<void> {
    const sweepAt = await this.storage.get<number>(SWEEP_AT);
    if (sweepAt === undefined || exp < sweepAt)
      await this.storage.put(SWEEP_AT, exp);
    await this.reschedule();
  }

  private async countDay(
    clientId: string,
    what: keyof DayCount,
    cap: number,
  ): Promise<CommandAnswer | null> {
    const now = this.now();
    const day = utcDay(now);
    await this.dropStale(DAY, `${DAY}${day}`);
    const key = `${DAY}${day}`;
    const count = (await this.storage.get<DayCount>(key)) ?? {
      submissions: 0,
      sends: 0,
      inbound: 0,
    };
    if (count[what] >= cap) {
      logEvent(this.deps, "mail.refused", clientId, `quota_${what}`);
      const next = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
      return {
        ok: false,
        code: "QUOTA_EXCEEDED",
        retryAfter: Math.ceil((next - now) / 1000),
      };
    }
    count[what] += 1;
    await this.storage.put(key, count);
    return null;
  }

  /** Delete every key under `prefix` that does not start with `keep` (old hours, old days). */
  private async dropStale(prefix: string, keep: string): Promise<void> {
    const all = await this.storage.list({ prefix });
    for (const k of all.keys())
      if (!k.startsWith(keep)) await this.storage.delete(k);
  }

  private async remembered<T>(key: string): Promise<T | undefined> {
    const r = await this.storage.get<Remembered<T>>(key);
    if (!r) return undefined;
    if (r.exp <= this.now()) {
      await this.storage.delete(key);
      return undefined;
    }
    return r.value;
  }

  private async remember<T>(key: string, value: T): Promise<void> {
    const exp = this.now() + REMEMBER_MS;
    await this.storage.put<Remembered<T>>(key, { exp, value });
    const sweepAt = await this.storage.get<number>(SWEEP_AT);
    if (sweepAt === undefined || exp < sweepAt)
      await this.storage.put(SWEEP_AT, exp);
    await this.reschedule();
  }

  private async sweep(): Promise<void> {
    const now = this.now();
    let next = Infinity;
    for (const prefix of [DEDUPE, IDEM, ...LIST_EXPIRING_PREFIXES]) {
      const all = await this.storage.list<Remembered<unknown>>({ prefix });
      for (const [k, r] of all) {
        if (r.exp <= now) await this.storage.delete(k);
        else next = Math.min(next, r.exp);
      }
    }
    await this.dropStale(IP, `${IP}${utcHour(now)}:`);
    await this.dropStale(DAY, `${DAY}${utcDay(now)}`);
    if (next === Infinity) await this.storage.delete(SWEEP_AT);
    else await this.storage.put(SWEEP_AT, next);
  }

  private async reschedule(): Promise<void> {
    let next = Infinity;
    const jobs = await this.storage.list<Job>({ prefix: JOB });
    for (const j of jobs.values()) next = Math.min(next, j.nextAt);
    const sweepAt = await this.storage.get<number>(SWEEP_AT);
    if (sweepAt !== undefined) next = Math.min(next, sweepAt);
    const current = await this.storage.getAlarm();
    if (next === Infinity) {
      if (current !== null) await this.storage.deleteAlarm();
    } else if (current !== next) {
      await this.storage.setAlarm(next);
    }
  }

  /** Store every delivery as a job FIRST (so a crash still retries); due now when `attemptNow` is false (the alarm sends it), else due after the first backoff. */
  private async enqueue(
    clientId: string,
    deliveries: Delivery[],
    attemptNow: boolean,
  ): Promise<Job[]> {
    const now = this.now();
    const jobs: Job[] = deliveries.map((delivery) => ({
      id: idOf(this.deps),
      clientId,
      createdAt: now,
      attempts: 0,
      nextAt: attemptNow ? now + FIRST_RETRY_MS : now,
      delivery,
    }));
    for (const j of jobs) await this.storage.put(`${JOB}${j.id}`, j);
    if (jobs.length) await this.reschedule();
    return jobs;
  }

  /** Enqueue, then attempt every delivery now. */
  private async enqueueAndAttempt(
    clientId: string,
    deliveries: Delivery[],
  ): Promise<("delivered" | "queued" | "dropped")[]> {
    const jobs = await this.enqueue(clientId, deliveries, true);
    const out = await Promise.all(jobs.map((j) => this.attempt(j)));
    if (jobs.length) await this.reschedule();
    return out;
  }

  private async attempt(job: Job): Promise<"delivered" | "queued" | "dropped"> {
    this.inFlight.add(job.id);
    try {
      let failure: ProviderError;
      try {
        await this.deliver(job);
        await this.storage.delete(`${JOB}${job.id}`);
        logEvent(this.deps, "mail.delivered", job.clientId, job.delivery.kind);
        return "delivered";
      } catch (e) {
        failure =
          e instanceof ProviderError ? e : new ProviderError("internal", false);
      }
      const now = this.now();
      const attempts = job.attempts + 1;
      const nextAt = now + backoffFor(attempts);
      if (failure.permanent || nextAt > job.createdAt + MAX_JOB_AGE_MS) {
        await this.storage.delete(`${JOB}${job.id}`);
        logEvent(
          this.deps,
          "mail.dropped",
          job.clientId,
          `${job.delivery.kind}:${failure.permanent ? failure.reason : "expired"}`,
        );
        return "dropped";
      }
      await this.storage.put(`${JOB}${job.id}`, { ...job, attempts, nextAt });
      logEvent(
        this.deps,
        "mail.deferred",
        job.clientId,
        `${job.delivery.kind}:${failure.reason}`,
      );
      return "queued";
    } finally {
      this.inFlight.delete(job.id);
    }
  }

  private async deliver(job: Job): Promise<void> {
    const d = job.delivery;
    if (d.kind === "list") return this.deliverList(job, d);
    if (d.kind === "mail") {
      if (d.until !== undefined && this.now() > d.until)
        throw new ProviderError("expired", true);
      const cfg = configOf(this.env);
      this.provider ??= providerFor(this.env, this.deps);
      const domain = cfg.from.split("@")[1] || "localhost";
      await this.provider.send({
        from: { name: d.displayName, address: cfg.from },
        to: d.to,
        ...(d.replyTo ? { replyTo: d.replyTo } : {}),
        subject: d.subject,
        text: d.text,
        messageId: `${job.id}@${domain}`,
        date: new Date(this.now()),
      });
      return;
    }
    await this.postWebhook(d);
  }

  /** One subscriber's copy: only while they are still subscribed, with the footer and one-click unsubscribe headers. */
  private async deliverList(
    job: Job,
    d: Extract<Delivery, { kind: "list" }>,
  ): Promise<void> {
    const m = await this.lists.forJob(d.list, d.subId, d.msg);
    if (m === "unsubscribed") throw new ProviderError("unsubscribed", true);
    if (m === "missing") throw new ProviderError("message_missing", true);
    const keys = await this.keys.of(this.env);
    const token = await unsubscribeToken(keys, job.clientId, d.list, d.subId);
    const url = `${m.origin}/v1/lists/unsubscribe?t=${token}`;
    const footer = listFooter(m, url);
    const cfg = configOf(this.env);
    this.provider ??= providerFor(this.env, this.deps);
    const domain = cfg.from.split("@")[1] || "localhost";
    await this.provider.send({
      from: { name: m.displayName, address: cfg.from },
      to: d.to,
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      subject: m.subject,
      text: `${m.text.replace(/\s+$/, "")}\n${footer.text}`,
      ...(m.html !== undefined ? { html: `${m.html}${footer.html}` } : {}),
      unsubscribeUrl: url,
      messageId: `${job.id}@${domain}`,
      date: new Date(this.now()),
    });
  }

  /** POST the stored body, signed at THIS attempt (a receiver refuses an old timestamp). */
  private async postWebhook(d: Extract<Delivery, { kind: "webhook" }>) {
    const keys = await this.keys.of(this.env);
    const ts = String(Math.floor(this.now() / 1000));
    const signature = await sign(
      keys.signing.privateKey,
      webhookCanonical(ts, d.deliveryId, await sha256Hex(d.body)),
    );
    let res: Response;
    try {
      res = await fetchOf(this.deps)(d.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "orchestrator-mail/1",
          [WEBHOOK_HEADERS.signature]: signature,
          [WEBHOOK_HEADERS.timestamp]: ts,
          [WEBHOOK_HEADERS.delivery]: d.deliveryId,
        },
        body: d.body,
        redirect: "manual",
      });
    } catch {
      throw new ProviderError("webhook_network", false);
    }
    // Any answer but 2xx is retried: a receiver mid-deploy must not lose a request.
    if (res.status < 200 || res.status > 299)
      throw new ProviderError(`webhook_http_${res.status}`, false);
  }
}
