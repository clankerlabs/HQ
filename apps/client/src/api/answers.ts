// src/api/answers.ts -- what the gateway and the boards answer, as types (src/api/api.ts asks).

/** A file on a message, as the board lists it (and answers an upload). */
export interface Attachment {
  id: string;
  name: string;
  type: string;
  size: number;
}

/** Who wrote a message, as the board's actor. */
interface MessageBy {
  actor: string;
  principal: string;
  profile?: string | null;
}

/** The author as the board names them: `handle` is `ada` or `ada/pod`. */
interface MessageAuthor {
  kind?: string;
  handle: string;
  name?: string;
}

/** A message's labels (a run, an ask, an answer: the agent runner writes them) and reactions (name -> actors). */
export type Labels = Record<string, string>;
export type Reactions = Record<string, string[]>;

/** A task root's own record: its state and who holds it. */
export interface TaskInfo {
  state: string;
  owner?: string | null;
  for?: string | null;
  epoch?: number;
  claim?: { actor: string; until?: string } | null;
  needs?: string[];
  result?: string | null;
  reason?: string | null;
}

/** A message as the board gave it (the newest view known). Labels carry runs, asks and answers. */
export interface Message {
  id: string;
  channel: string;
  text: string;
  re?: string | null;
  replyTo?: string | null;
  labels?: Labels;
  reactions?: Reactions;
  by?: MessageBy;
  author?: MessageAuthor;
  attachments?: Attachment[];
  createdAt: string;
  editedAt?: string | null;
  deleted?: boolean;
  version?: number;
  /** Only a task's root carries it. */
  task?: TaskInfo;
}

/** A board of the gateway. */
export interface Board {
  name: string;
  url?: string;
  creator?: string;
  createdAt?: string;
  /** The one GitHub team it is for, `org/team-slug`; null when everyone here may use it. */
  team?: string | null;
  /** It is one channel of another company's HQ, which that company shares. */
  from?: { hq: string; channel: string; write: boolean };
}

/** One channel of a board that another company reads, by a link that was sent to it. */
export interface Share {
  id: string;
  channel: string;
  /** The other company, as the person who shared it wrote it. */
  partner: string;
  /** The company's name as its people carry it: `alice--beta`. */
  peer: string;
  write: boolean;
  /** `invited` until the link is used. */
  state: "invited" | "accepted";
}

/** A GitHub team a person is in. */
export interface GithubTeam {
  /** `org/team-slug`. */
  key: string;
  name: string;
}

/** A channel as the board lists it. */
export interface ChannelInfo {
  path: string;
  messages?: number;
  threads?: number;
  local?: boolean;
}

/** Everyone who has written on a board: a person or an agent. */
export interface ActorInfo {
  id: string;
  kind?: string;
  handle?: string;
  name?: string;
}

/** A task's root message: a board message that carries `task`. */
export type TaskRoot = Message & { task: TaskInfo };

/** One thread of a board with what is under it: the root, a count of replies and the newest reply. */
export interface BoardThread {
  message: Message;
  replies: number;
  last: Message | null;
}

/** One event of a board's feed. An event that concerns a message carries it as it is after the event. */
export interface BoardEvent {
  cursor: string;
  type: string;
  createdAt?: string;
  payload?: { channel?: string; [field: string]: unknown };
  message?: Message;
  actor?: ActorInfo;
}

/** A lease on a task: the token shows once, and every later call of the claim sends it back with its epoch. */
export interface Claim {
  epoch: number;
  token: string;
  until?: string;
}

/** Who a grant is for. */
export type Principal =
  | { kind: "user"; userId: string; email?: string | null }
  | { kind: "everyone" | "all-users" };

/** What a grant allows, by channel pattern: every verb, or a list of them. */
export type Can = Record<string, "all" | string[]>;

/** A grant of the board: which principals may do what at a channel pattern. */
export interface Grant {
  id: string;
  principals: Principal[];
  can: Can;
}

/** What a grant is made of (the board gives it an id). */
export interface GrantInput {
  principals: Principal[];
  can: Can;
}

/** Incoming hook of a channel: an app that posts there through a secret address. */
export interface Hook {
  id: string;
  name: string;
  channel: string;
  createdAt?: string;
  lastUsedAt?: string | null;
}

/** A person or agent as who-am-I answers. */
export interface WhoAmI {
  login: string;
  agent?: string;
}

/** The gateway's public defaults: whether sign-in is on and the workspace a client opens when it names none. */
export interface AuthConfig {
  workspace?: string;
  server?: string;
  github?: { web_flow?: boolean };
}

/** What an agent's heartbeat reports of one repository's checkout. */
interface AgentCheckout {
  head?: string | null;
  dirty?: boolean;
  status?: string | null;
  detail?: string | null;
  branch?: string | null;
}

/** A repository as the workspace state lists it. */
interface StateRepo {
  name: string;
  url?: string;
  branch?: string;
  head?: string | null;
  head_by?: string | null;
  head_at?: number | null;
}

/** A model an agent offers, in the agent's own words, and how hard it may think. */
export interface AgentModel {
  id: string;
  name: string;
  note: string;
  efforts: { id: string; name: string }[];
  /** How hard it thinks unless told. */
  effort: string | null;
}
export interface AgentModels {
  /** The one it uses unless told. */
  current: string;
  offered: AgentModel[];
}

/** An agent of the workspace as its feed lists it. */
/** What an agent's pod can try of the reviews at its dev address, and what it is trying (packages/coordinator/src/agent/trial.ts). */
export interface AgentTrial {
  repos: string[];
  hostname: string;
  now: {
    review: string;
    head: string;
    state: string;
    step: string;
  } | null;
}

export interface WorkspaceAgent {
  id: string;
  online?: boolean;
  info?: {
    working?: boolean;
    auth?: string;
    harness?: string | null;
    task?: string;
    copies?: "main" | "own" | null;
    models?: AgentModels | null;
    pod?: { project?: string } | null;
    trial?: AgentTrial | null;
  };
  card?: {
    name?: string;
    description?: string;
    iconUrl?: string;
    version?: string;
  } | null;
  last_seen?: number | string | null;
  repos?: Record<string, AgentCheckout | undefined> | null;
}

/** The workspace's state: its feed's position and its agents; the rest is read by the module that wants it. */
export interface WorkspaceState {
  seq?: number;
  agents?: WorkspaceAgent[];
  repos?: StateRepo[] | null;
  [field: string]: unknown;
}

/** One event of the workspace's live feed. */
export interface WorkspaceEvent {
  seq?: number | null;
  type?: string;
  [field: string]: unknown;
}

/** One line of an agent's own log. */
export interface AgentLogLine {
  id: number;
  [field: string]: unknown;
}

/** What an activity event carries, by what it says (all optional: a type reads its own). */
export interface ActivityData {
  agent?: string;
  by?: string;
  where?: string;
  asked_by?: string;
  kind?: string;
  state?: string;
  /** One person's decision on a review, when that is what happened. */
  decision?: string | null;
  duration_ms?: number;
  steps?: { status?: string; title?: string }[];
  files?: string[] | number;
  repos?: { repo: string; status: string; detail?: string }[];
  repo?: string;
  branch?: string;
  sha?: string;
  message?: string;
  name?: string;
  review?: string;
  title?: string;
  author?: string;
  author_agent?: string;
  added?: number;
  removed?: number;
  revision?: number;
  head?: string;
  resolved?: boolean;
  comments?: number;
}

/** One line of the workspace's feed (`GET /activity`). */
export interface ActivityEvent {
  seq: number;
  ts: number | string;
  type: string;
  data?: ActivityData;
}

/** Something an app of an integration needs an account for, and whether it has one. */
export interface AccountNeed {
  requirement: string;
  name: string;
  /** One account everyone there uses; otherwise it is the person's own. */
  shared: boolean;
  connected: boolean;
}

/** An app at an integration, with the accounts connected to it. */
export interface IntegrationApp {
  id: string;
  /** It is there to work by itself: connecting its account turns its schedules on. */
  starts?: true;
  name: string;
  accounts: { id: string; label: string }[];
  needs: AccountNeed[];
}

/** An integration as the person sees it: who they are there, whether they may change what is shared, and its apps. */
export interface Integration {
  organization: { id: string; name: string };
  canManage: boolean;
  /** Its apps are managed here too (the pages under `/manage`); otherwise at the integration. */
  manages: boolean;
  /** The logins who may connect apps for the team, of the tools server beside the gateway. */
  managers?: string[];
  apps: IntegrationApp[];
}

/** Something the catalog of an integration can add. */
export interface CatalogEntry {
  id: string;
  name: string;
  description: string;
  /** How its account is connected, when the integration says. */
  way?: "sign-in" | "either" | "token" | "none";
  /** The service's own server, which people sign in to: added by this address and not as `id`. */
  url?: string;
}

/** Who may use an app: everyone, the people of some groups, or whoever added it. */
export interface Audience {
  who: "everyone" | "groups" | "creator";
  groups: string[];
  revision: string;
}

/** Something an app does at a set time. A `shared` one runs for everyone; otherwise it is the person's own. */
export interface Schedule {
  name: string;
  shared: boolean;
  on: boolean;
  ask: boolean;
  every?: number;
  cron?: string;
  timezone?: string;
  nextAt: string | null;
  running: boolean;
  /** The run that asks the person something now. */
  waiting: string | null;
  needsAccount: boolean;
  last?: { status: string; at: string | null };
}

/** One of any app's timers, as the list of all of them has it. */
export type AppSchedule = Schedule & { app: string; appName: string };

/** A run of a connector's schedule that waits for my yes. */
export interface WaitingRun {
  run: string;
  app: string;
  /** What the connector is called. */
  name: string;
  schedule: string;
}

/** What my own agent does for me on days of the week at a time (gateway's src/board/automations.js). */
/** What `GET /addresses` answers: whether I may allow a site at all, and the ones I did, each until then (ms). */
export interface Addresses {
  may: boolean;
  addresses: { host: string; until: number }[];
}

export interface Automation {
  id: string;
  channel: string;
  text: string;
  /** 1 is Monday. */
  days: number[];
  time: string;
  zone: string;
  on: boolean;
  next: string | null;
  /** The message it sent last: the conversation that began. */
  last: string | null;
  /** Why it went off by itself. */
  stopped: string | null;
}

/** Something a service tells an app, at one of its accounts. No `settings`: over, and still to be removed there. */
export interface Webhook {
  name: string;
  account: string;
  accountLabel: string;
  settings: { fields: FormField[] | null } | null;
  id?: string;
  status?: string;
  failed?: boolean;
}

/** An app as it is managed (gateway's src/integrations-manage.js). */
export interface ManagedApp {
  id: string;
  name: string;
  canManage: boolean;
  access: Audience;
  /** The team's groups, for a manager. */
  groups?: { id: string; name: string }[];
  schedules: Schedule[];
  webhooks: Webhook[];
}

/** The code of an app. A file with no `text` is not one a person reads. */
export interface AppCode {
  revision: string;
  canEdit: boolean;
  files: { path: string; text: string | null }[];
  versions: { id: string; at: string | null; live: boolean }[];
}

/** One call of a tool, as it is told afterwards. */
export interface ToolCall {
  id: string;
  at: string;
  app: string;
  tool: string;
  who: string;
  status: string;
}

export interface Group {
  id: string;
  name: string;
  people: string[];
  revision: string;
}
export interface Groups {
  groups: Group[];
  people: { id: string; name: string }[];
}

/** The apps a person's agents may use at the tools server (gateway's src/tools-manage.js). */
export interface AgentsApps {
  limited: boolean;
  /** `ready` false: it still needs an account of the person's. */
  apps: { id: string; name: string; on: boolean; ready: boolean }[];
  /** What else signed in there as the person. */
  others: { id: string; name: string }[];
}

/** What is left to do at the service for a webhook. */
export type WebhookSetup =
  | { step: "done" }
  | { step: "remove"; address: string }
  | {
      step: "set";
      instructions: string;
      address: string;
      revision: string;
      fields: FormField[];
      secret?: string;
      asksSecret?: boolean;
    };

/** One field of a form an outside system asks for (gateway's src/fields.js). `value` is a suggestion of its own. */
export interface FormField {
  name: string;
  label: string;
  hint: string;
  kind:
    | "text"
    | "secret"
    | "number"
    | "integer"
    | "yesno"
    | "choice"
    | "choices";
  required: boolean;
  options?: { value: string | number | boolean; label: string }[];
  value?: unknown;
}

/** The team's own OAuth app at a service, for the manager who saves it: what to register there, and which one is saved. */
export interface SignInSetup {
  redirectUri: string;
  guide: string;
  clientId: string;
  /** How much of making it the service does itself; without it, it is all done by hand (src/connectors/team-app.tsx). */
  making?:
    | { by: "button"; owners: string[] }
    | { by: "file" | "form"; page: string };
  /** It is made, and still to be given what it may work with: where, and the team's own projects by name. */
  install?: { page: string; projects: string[] };
}

/** One way to connect an account: something to type in, or the service's own sign-in. */
export type AccountMethod =
  | { id: string; kind: "fields"; label: string; fields: FormField[] }
  | {
      id: string;
      kind: "sign-in";
      label: string;
      ready: boolean;
      setup?: SignInSetup;
    };

/** An account on its way to being connected: with `methods` here, or at `url` when the integration names none. */
export interface AccountConnection {
  id: string;
  status: "pending" | "completed" | "expired";
  app: string;
  /** What it is for: enough to start it again. */
  target?: { app: string; requirement: string };
  /** Whose account it is, once it is connected. */
  account?: string;
  methods?: AccountMethod[];
  url?: string;
}

/** The end of a sign-in at a service: the connection it was for, and how it ended. */
export interface SignInReturn {
  ended: "connected" | "cancelled" | "failed";
  integration: string | null;
  connection: string;
}

/** What an agent asks its person before it goes on: to allow a call, or for an answer. */
export type Approval =
  | { status: "answered" | "unavailable" }
  | {
      status: "pending";
      approval: boolean;
      app: string;
      tool: string;
      /** All of what the call was given, when it is a call to allow. */
      input?: unknown;
      message?: string;
      terms?: Record<string, unknown>;
      fields: FormField[];
      remember: string[];
      expiresAt: number | null;
    };

export type ApprovalAnswer =
  | { action: "accept"; content: Record<string, unknown>; remember?: string }
  | { action: "decline" };

/** A workflow the person may run at an integration. It is named within its app. */
export interface Workflow {
  app: string;
  appName: string;
  name: string;
  description?: string;
  input?: unknown;
}

/** Where a run of a workflow stands: the first four are still going. */
export type RunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "paused"
  | "complete"
  | "errored"
  | "terminated";

/** A run of a workflow at an integration. */
export interface WorkflowRun {
  id: string;
  app: string;
  workflow: string;
  status: RunStatus;
  createdAt: string;
  /** Why it failed, in the workflow's own words. */
  error?: string;
}

/** What a run is started with: the workflow, its input, and where it is announced. */
export interface RunBody {
  app: string;
  workflow: string;
  input?: Record<string, unknown>;
  channel: string;
  threadId?: string;
}

/** A started run; `posted` is false when the channel could not be told. */
export interface StartedRun {
  run: WorkflowRun;
  posted: boolean;
}
