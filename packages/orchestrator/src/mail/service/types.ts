/**
 * The service's view of the Worker runtime: the few methods it calls on each
 * binding, declared here so every module but `entry.ts` runs under Node (tests)
 * against in-memory fakes. Nothing here imports a `cloudflare:*` module.
 */

/** The registry: one KV namespace per service stage. The service only reads it. */
export interface KvLike {
  get(key: string): Promise<string | null>;
}

/** A Durable Object id, opaque to the service. */
type DurableIdLike = unknown;

interface DurableStubLike {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

interface DurableNamespaceLike {
  idFromName(name: string): DurableIdLike;
  get(id: DurableIdLike): DurableStubLike;
}

/** The KV-style storage API of a SQLite-backed Durable Object. */
export interface DurableStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: {
    prefix?: string;
    limit?: number;
    /** Keys after this one only (paging). */
    startAfter?: string;
  }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DurableStateLike {
  storage: DurableStorageLike;
}

/** The `send_email` binding. */
interface SendEmailLike {
  send(message: unknown): Promise<unknown>;
}

/** `cloudflare:email`'s `EmailMessage`, injected by the entry. */
type EmailMessageCtor = new (from: string, to: string, raw: string) => unknown;

/** What the runtime hands the `email()` handler (a ForwardableEmailMessage). */
export interface InboundMessageLike {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
  forward(rcptTo: string, headers?: Headers): Promise<unknown>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

/** The bindings and settings the `MailService` component gives the Worker. */
export interface MailEnv {
  REGISTRY: KvLike;
  CLIENTS: DurableNamespaceLike;
  SEND_EMAIL?: SendEmailLike;
  /** The sending address (`no-reply@mail.example`). */
  MAIL_FROM: string;
  /** `cloudflare` | `aws-ses` | `http` | `log`. */
  MAIL_PROVIDER?: string;
  /** What the provider can reach: `verified` (the notify lists only) or `any`. */
  MAIL_RECIPIENTS?: string;
  /** JSON `ClientLimits`: the most any client may set. */
  MAIL_MAXIMA?: string;
  /** `true` honours a record's `recipients: "any"`. */
  MAIL_ALLOW_OPEN_RECIPIENTS?: string;
  /** The shared receiving domain (`in.mail.example`), where the subaddress names the client. */
  MAIL_INBOUND_DOMAIN?: string;
  MAIL_SES_REGION?: string;
  MAIL_HTTP_URL?: string;
  /** `resend` | `postmark` | `generic`. */
  MAIL_HTTP_PRESET?: string;
  MAIL_SIGNING_SEED: string;
  MAIL_SEALING_SEED: string;
  MAIL_SES_ACCESS_KEY_ID?: string;
  MAIL_SES_SECRET_ACCESS_KEY?: string;
  MAIL_HTTP_TOKEN?: string;
}

/** One mail as a provider sees it: one recipient, nothing of any other client. */
export interface OutboundMessage {
  from: { name: string; address: string };
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  /** An HTML alternative of `text`. */
  html?: string;
  /** An https link that removes the recipient from a list: sent as `List-Unsubscribe` (RFC 8058 one-click). */
  unsubscribeUrl?: string;
  /** Without angle brackets: `{uuid}@{sending domain}`. */
  messageId: string;
  date: Date;
}

/** What the runtime-specific parts of the service are; tests replace each. */
export interface MailDeps {
  EmailMessage?: EmailMessageCtor;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  /** One JSON line per event. Defaults to `console.log`. */
  log?: (line: string) => void;
  randomId?: () => string;
  /** Where the `log` provider records messages (tests, local runs). */
  outbox?: OutboundMessage[];
}
