/**
 * In-memory stand-ins for the Worker runtime the mail service runs on: KV, a
 * Durable Object namespace with SQLite-style KV storage and alarms (fired by
 * the test, never by a timer), the `send_email` binding and `fetch`. The
 * service's own modules take these through `MailEnv` / `MailDeps`.
 */
import {
  aliasKey,
  registryKey,
  type ClientRecord,
} from "../../src/mail/contract.ts";
import { sha256Hex } from "../../src/mail/crypto.ts";
import {
  ClientObjectCore,
  createMailService,
} from "../../src/mail/service/service.ts";
import type {
  DurableStorageLike,
  InboundMessageLike,
  MailDeps,
  MailEnv,
  OutboundMessage,
} from "../../src/mail/service/types.ts";

class FakeKv {
  readonly data = new Map<string, string>();
  reads = 0;
  async get(key: string): Promise<string | null> {
    this.reads++;
    return this.data.get(key) ?? null;
  }
}

class FakeStorage implements DurableStorageLike {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
  async list<T>(
    options: { prefix?: string; limit?: number; startAfter?: string } = {},
  ) {
    const keys = [...this.data.keys()]
      .filter((k) => k.startsWith(options.prefix ?? ""))
      .filter((k) => options.startAfter === undefined || k > options.startAfter)
      .sort()
      .slice(0, options.limit ?? Infinity);
    return new Map(
      keys.map((k) => [k, structuredClone(this.data.get(k)) as T]),
    );
  }
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(t: number) {
    this.alarm = t;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

class FakeNamespace {
  readonly objects = new Map<
    string,
    { core: ClientObjectCore; storage: FakeStorage }
  >();
  private envOf: () => MailEnv;
  private deps: MailDeps;

  constructor(envOf: () => MailEnv, deps: MailDeps) {
    this.envOf = envOf;
    this.deps = deps;
  }
  idFromName(name: string) {
    return name;
  }
  get(id: unknown) {
    const name = id as string;
    return {
      fetch: (input: string, init?: RequestInit) =>
        this.object(name).core.fetch(new Request(input, init)),
    };
  }
  object(name: string) {
    let o = this.objects.get(name);
    if (!o) {
      const storage = new FakeStorage();
      o = {
        storage,
        core: new ClientObjectCore({ storage }, this.envOf(), this.deps),
      };
      this.objects.set(name, o);
    }
    return o;
  }
  /** Fire every alarm that is due at `now`, as the runtime would. */
  async runAlarms(now: number): Promise<number> {
    let fired = 0;
    for (const o of this.objects.values()) {
      if (o.storage.alarm !== null && o.storage.alarm <= now) {
        o.storage.alarm = null;
        fired++;
        await o.core.alarm();
      }
    }
    return fired;
  }
}

export interface FetchCall {
  url: string;
  init: RequestInit;
  body: string;
  headers: Record<string, string>;
}

export type FetchRoute = (call: FetchCall) => Response | Promise<Response>;

export class FakeFetch {
  readonly calls: FetchCall[] = [];
  routes: { match: (url: string) => boolean; answer: FetchRoute }[] = [];
  on(match: string | ((url: string) => boolean), answer: FetchRoute) {
    this.routes.unshift({
      match: typeof match === "string" ? (u) => u.startsWith(match) : match,
      answer,
    });
    return this;
  }
  readonly fn = async (url: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const call: FetchCall = {
      url,
      init,
      body: typeof init.body === "string" ? init.body : "",
      headers,
    };
    this.calls.push(call);
    const route = this.routes.find((r) => r.match(url));
    if (!route) throw new Error(`no fake route for ${url}`);
    return route.answer(call);
  };
  to(prefix: string) {
    return this.calls.filter((c) => c.url.startsWith(prefix));
  }
}

export const SIGNING_SEED = "test-signing-seed-0123456789";
export const SEALING_SEED = "test-sealing-seed-9876543210";
export const T0 = Date.parse("2026-11-21T10:00:00Z");

export interface Harness {
  env: MailEnv;
  kv: FakeKv;
  ns: FakeNamespace;
  fetch: FakeFetch;
  outbox: OutboundMessage[];
  logs: string[];
  clock: { now: number };
  deps: MailDeps;
  service: ReturnType<typeof createMailService>;
  register(record: ClientRecord): void;
  post(
    path: string,
    body: unknown,
    headers?: Record<string, string>,
  ): Promise<Response>;
  request(path: string, init?: RequestInit): Promise<Response>;
}

export function harness(envOver: Partial<MailEnv> = {}): Harness {
  const kv = new FakeKv();
  const fake = new FakeFetch();
  fake.on(
    () => true,
    () => new Response("ok", { status: 200 }),
  );
  const outbox: OutboundMessage[] = [];
  const logs: string[] = [];
  const clock = { now: T0 };
  let n = 0;
  const deps: MailDeps = {
    fetch: fake.fn,
    now: () => clock.now,
    log: (l) => logs.push(l),
    randomId: () => `id-${String(++n).padStart(4, "0")}`,
    outbox,
  };
  const env = {} as MailEnv;
  const ns = new FakeNamespace(() => env, deps);
  Object.assign(env, {
    REGISTRY: kv,
    CLIENTS: ns,
    MAIL_FROM: "no-reply@mail.example",
    MAIL_PROVIDER: "log",
    MAIL_RECIPIENTS: "verified",
    MAIL_ALLOW_OPEN_RECIPIENTS: "false",
    MAIL_INBOUND_DOMAIN: "in.mail.example",
    MAIL_SIGNING_SEED: SIGNING_SEED,
    MAIL_SEALING_SEED: SEALING_SEED,
    ...envOver,
  } satisfies MailEnv);
  const service = createMailService(deps);
  const request = (path: string, init?: RequestInit) =>
    service.fetch(new Request(`https://mail.example${path}`, init), env);
  return {
    env,
    kv,
    ns,
    fetch: fake,
    outbox,
    logs,
    clock,
    deps,
    service,
    register(record) {
      kv.data.set(registryKey(record.clientId), JSON.stringify(record));
      if (record.inboundAlias)
        kv.data.set(aliasKey(record.inboundAlias), record.clientId);
    },
    post(path, body, headers = {}) {
      const json = typeof body !== "string";
      return request(path, {
        method: "POST",
        headers: {
          "content-type": json
            ? "application/json"
            : "application/x-www-form-urlencoded",
          ...headers,
        },
        body: json ? JSON.stringify(body) : body,
      });
    },
    request,
  };
}

export const TOKEN = "mk_test-token-for-acme";

export async function clientRecord(
  over: Partial<ClientRecord> = {},
  token = TOKEN,
): Promise<ClientRecord> {
  const app = over.clientId?.split(".")[0] ?? "acme";
  return {
    v: 1,
    clientId: "acme.production",
    displayName: "Acme",
    tokenSha256: [await sha256Hex(token)],
    origins: [`https://${app}.example`],
    thanksUrl: `https://${app}.example/thanks`,
    privacyUrl: `https://${app}.example/privacy`,
    notify: [`team@${app}.example`],
    recipients: "notify",
    confirmations: false,
    inboundAlias: app,
    forms: {
      demo: {
        fields: [
          { name: "name", type: "text", label: "Name", required: true },
          { name: "email", type: "email", label: "Work email", required: true },
          { name: "company", type: "text" },
          { name: "size", type: "select", options: ["1-10", "11-50", "51+"] },
          { name: "message", type: "textarea", label: "Message" },
        ],
        workEmail: true,
      },
    },
    ...over,
  };
}

export const SUBMISSION = {
  name: "Ada Lovelace",
  email: "ada@analytical.example",
  company: "Engines Ltd",
  size: "11-50",
  message: "We would like a demo.\nThank you.",
};

/** An inbound mail the way the runtime hands it to `email()`. */
export function inboundMessage(
  to: string,
  raw: string,
  from = "sender@outside.example",
) {
  const forwarded: string[] = [];
  let rejected: string | null = null;
  const bytes = new TextEncoder().encode(raw);
  const message: InboundMessageLike = {
    from,
    to,
    headers: new Headers({ subject: "header subject" }),
    raw: new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 1000)
          c.enqueue(bytes.subarray(i, i + 1000));
        c.close();
      },
    }),
    rawSize: bytes.length,
    setReject(reason) {
      rejected = reason;
    },
    async forward(rcpt) {
      forwarded.push(rcpt);
    },
  };
  return {
    message,
    forwarded,
    rejected: () => rejected,
  };
}

/** A response body as the tests read it: its wire shape is what the assertions check. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyBody = any;
export const bodyOf = (r: Response): Promise<AnyBody> => r.json();
