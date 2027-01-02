// What a gateway and its boards answer, as far as this client reads it. A field another program wrote may be
// missing or be something else: what is acted on is checked where it is used.

/** Whether `value` is an object with named fields: not null and not a list. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An answer of the server, read. */
export interface Answer<T = unknown> {
  ok: boolean;
  /** The HTTP status; 0 when the server could not be asked. */
  status: number;
  data: T;
}

/** A path's raw bytes (an attachment). */
export interface Bytes {
  ok: boolean;
  status: number;
  type: string;
  bytes: Buffer;
}

/** The body of a refusal, in any of the forms the server writes it. */
export interface Refusal {
  code?: string;
  detail?: string;
  hint?: string;
  error?: string | { code?: string; message?: string; hint?: string };
}

/** Who wrote something, as the board verified it: a principal, and the profile of one of its agents. */
export interface Writer {
  actor?: string;
  principal?: string;
  profile?: string;
}

export interface Attachment {
  id: string;
  name: string;
  type: string;
  size: number;
}

export interface Task {
  state: string;
  for?: string | null;
  result?: string;
  reason?: string;
}

export type Labels = Readonly<Record<string, string>>;

export interface BoardMessage {
  id: string;
  channel: string;
  text?: string;
  /** The root of the thread it is in; absent on a root. */
  re?: string | null;
  replyTo?: string | null;
  createdAt?: string;
  deleted?: boolean;
  author?: { handle?: string };
  by?: Writer;
  labels?: Labels;
  attachments?: Attachment[];
  task?: Task;
}

/** A message with the replies under it. */
export interface Thread {
  message?: BoardMessage;
  replies?: BoardMessage[];
}

export interface Threads {
  threads?: { message?: BoardMessage }[];
  older?: string | null;
}

export interface BoardEvent {
  type: string;
  cursor?: string;
  message?: BoardMessage;
}

export interface BoardEvents {
  events?: BoardEvent[];
  cursor?: string;
}

/** Who a board says its caller is (`/me`). */
export interface BoardCaller {
  actor: string;
  principal: string;
  handle: string;
  profile?: string;
}

/** A repository the workspace tracks. */
export interface Repository {
  name: string;
  url: string;
  branch: string;
  head?: string | null;
}

export interface WorkspaceState {
  repos: Repository[];
  seq?: number;
}

export interface WorkspaceEvent {
  type: string;
  data?: Record<string, unknown>;
}

export interface WorkspaceEvents {
  events: WorkspaceEvent[];
  seq: number;
}

export interface SignInConfig {
  mode: string;
  github?: { client_id?: string; url?: string; scope?: string };
}

/** A gateway token, as it is minted. */
export interface MintedToken {
  id: string;
  token: string;
  login: string;
  agent: string;
  expires_at?: string | number | null;
}

export interface ReviewComment {
  id: string;
  path: string;
  line: number;
  side: string;
  revision: number;
  author: string;
  body: string;
  resolved?: boolean;
}

export interface ReviewFile {
  path: string;
  status: string;
  added: number;
  removed: number;
}

export interface ReviewSummary {
  id: string;
  state: string;
  repo: string;
  title: string;
  /** What the change does, in plain words. */
  summary?: string | null;
  base: string;
  head: string;
  revision: number;
  /** How many files the latest revision touches. */
  files: number;
  added: number;
  removed: number;
  author: string;
  author_agent?: string;
  reviewers?: string[];
  /** What each person decided on the latest revision. */
  decisions?: { login: string; decision: string; note?: string | null }[];
  pr_url?: string;
  needs_me?: boolean;
}

export interface Review extends ReviewSummary {
  revisions?: {
    n: number;
    base: string;
    head: string;
    files: ReviewFile[];
    added: number;
    removed: number;
  }[];
  comments?: ReviewComment[];
}
