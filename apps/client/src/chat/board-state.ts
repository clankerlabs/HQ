// src/chat/board-state.ts -- a board as the app holds it (src/chat/chat-store.ts changes it), as types.

import type {
  AgentTrial,
  AgentModels,
  ActorInfo,
  Attachment,
  Board,
  BoardThread,
  Can,
  ChannelInfo,
  Labels,
  Message,
  Share,
} from "../api/answers.ts";
import type { OutboxState } from "./outbox-lifecycle.ts";
import type { AskCardState, RunCardState } from "./run-card-lifecycle.ts";

/** Me, on this board. */
export interface Me {
  login: string;
  principal: string;
  actor: string;
  handle: string;
  /** What I may do, by channel pattern; null until the board has said. */
  can: Can | null;
}

/** An agent's state: where it stands, from the workspace's feed. */
export type AgentState = "offline" | "working" | "active";

/** An agent of the workspace, as the store keeps it. */
export interface AgentRow {
  id: string;
  member: string;
  state: AgentState;
  auth: string;
  harness: string | null;
  /** The code a conversation with it works on unless it asks for a new copy: the main one or the agent's own; null when it can make no copy. */
  copies: "main" | "own" | null;
  /** What it offers to choose from; null while it has not said, or has one model. */
  models: AgentModels | null;
  task: string;
  pod: { project?: string } | null;
  /** The changes its computer can try; null when none. */
  trial: AgentTrial | null;
  card: {
    name?: string;
    description?: string;
    iconUrl?: string;
    version?: string;
  } | null;
  last_seen: number | string | null;
  repos: Record<string, unknown>;
}

/** The root ids a channel lists, and where the next page starts. */
export interface ChannelList {
  ids: string[];
  older: string | null;
  loaded: boolean;
  epoch?: number;
}

/** A thread's replies, oldest first. */
export interface ReplyList {
  ids: string[];
  loaded: boolean;
  more?: boolean;
  walked?: boolean;
}

/** What the board counts of a thread: its replies and the newest of them. */
interface Summary {
  replies: number;
  last: string | null;
}

/** A post of mine on its way (src/chat/outbox-lifecycle.ts). */
export interface PendingPost {
  key: string;
  channel: string;
  re: string | null;
  text: string;
  readonly attachments: readonly Attachment[];
  readonly labels?: Labels;
  createdAt: string;
  state: OutboxState;
  failed: string | null;
  tries: number;
}

/** The whole state of a board as the app holds it. */
export interface ChatState {
  me: Me | null;
  boards: Board[] | null;
  board: string | null;
  agents: Record<string, AgentRow>;
  channels: Record<string, ChannelInfo>;
  channelsLoaded: boolean;
  actors: Record<string, ActorInfo>;
  /** The logins of the board's GitHub team; null when it is for everyone here. */
  people: string[] | null;
  /** The channels of the board that another company reads. */
  shares: readonly Share[];
  messages: Record<string, Message>;
  summaries: Record<string, Summary>;
  lists: Record<string, ChannelList>;
  replies: Record<string, ReplyList>;
  stale: Record<string, boolean>;
  pending: PendingPost[];
  baseline: number;
  handed: Record<string, boolean>;
  mentions: { ids: string[]; loaded: boolean };
  seen: Record<string, number> | null;
  since: number | null;
  threadsSeen: Record<string, number>;
}

/** The lists beside the channel. */
export interface SidebarLists {
  myAgents: AgentRow[];
  channels: ChannelInfo[];
  agentChannels: ChannelInfo[];
}

/** A channel's thread as its row: the root, what is under it, and the run answering there. */
export interface ThreadRow {
  root: Message;
  replies: number;
  last: Message | null;
  run: Message | null;
  at: number;
}

/** A question as its card reads it. */
export interface AskView {
  id: string;
  message: Message;
  kind: "login" | "permission";
  card: AskCardState;
  answer: string | null;
  pending: boolean;
  sent: boolean;
  mine: boolean;
  known: boolean;
  owner: string;
  agent: string;
  provider: string | null;
  providerName: string | null;
  secretWanted: boolean;
  url: string | null;
}

/** A run as its card reads it. */
export interface RunView {
  id: string;
  message: Message;
  label: string | undefined;
  state: RunCardState;
  running: boolean;
  stopping: boolean;
  partsMissing: boolean;
  text: string;
  files: Attachment[];
  asks: AskView[];
  mine: boolean;
  known: boolean;
  owner: string;
  agent: string;
  asked: Message | null;
}

/** What the thread answers read of a read of a board's threads: any may be missing. */
export type Threads =
  | readonly (BoardThread | null | undefined)[]
  | null
  | undefined;
export type Views = readonly (Message | null | undefined)[];
export type Id = string | null | undefined;
