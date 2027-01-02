// The Agent Client Protocol, client side: an agent's process and the JSON-RPC spoken with it, and how it reports
// the mode of a session.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fieldOf, messageOf } from "../client/errors.ts";
import { agentEnv } from "./harnesses.ts";
import type { PermissionOption } from "./permission.ts";
import { clip } from "./text.ts";

/** The version of the protocol this client speaks. An agent that answers another is not driven. */
export const PROTOCOL_VERSION = 1;
// JSON-RPC and ACP error codes this client reads or writes.
export const AUTH_REQUIRED = -32000;
export const RESOURCE_NOT_FOUND = -32002;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

// Every kind of `session/update` of ACP v1, accounted for: handled (agent/turn.ts), or ignored on purpose with the
// reason. One that is in neither list is new to this runner: it is said once in the log and otherwise ignored, as
// the protocol asks of an unknown notification. A test holds both lists to the official schema.
export const SESSION_UPDATES: {
  readonly handled: readonly string[];
  readonly ignored: Readonly<Record<string, string>>;
} = Object.freeze({
  handled: [
    "agent_message_chunk",
    "tool_call",
    "tool_call_update",
    "current_mode_update",
    "config_option_update",
    "usage_update",
    "notice",
  ],
  ignored: {
    user_message_chunk:
      "the conversation replayed when a saved session is loaded: the board already holds the thread",
    agent_thought_chunk:
      "the agent's reasoning is not its answer, and the board shows the answer",
    plan: "the board shows the steps of a run as they happen, not a plan",
    available_commands_update:
      "the agent's own slash commands are not offered on the board",
    session_info_update: "a thread of the board has no title of its own to set",
    compaction_update:
      "an agent compacting its context is its own housekeeping",
    compaction_summary_chunk:
      "an agent compacting its context is its own housekeeping",
  },
});

/** The fields this client reads of a `session/update`, whatever its kind. */
export interface SessionUpdate {
  sessionUpdate?: string;
  messageId?: string;
  content?: { type?: string; text?: string };
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  currentModeId?: string;
  configOptions?: unknown;
  used?: number;
  severity?: string;
}
export interface UpdateParams {
  sessionId?: string;
  update?: SessionUpdate;
}
export interface PermissionParams {
  sessionId?: string;
  options?: PermissionOption[];
  toolCall?: { title?: string; kind?: string; rawInput?: unknown };
}
export type PermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

/** What a session is opened with, or loaded: the parts of the answer this client reads. */
export interface OpenedSession {
  sessionId?: string;
  modes?: { currentModeId?: string; availableModes?: { id?: string }[] };
  configOptions?: unknown;
}
export interface PromptCapabilities {
  image?: boolean;
}
export interface Initialized {
  protocolVersion?: number;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: PromptCapabilities;
  };
}

/** An error the agent answered a request with. */
class AgentError extends Error {
  readonly code: number | undefined;
  constructor(error: { message?: string; code?: number }) {
    super(error.message ?? "agent error");
    this.code = error.code;
  }
}

/** An error that is this client's answer to a request of the agent. */
export class RpcRefusal extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export const isAuthRequired = (e: unknown): boolean =>
  fieldOf(e, "code") === AUTH_REQUIRED ||
  /authentication required|not logged in|please run \/login/i.test(
    messageOf(e),
  );

interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}
interface PendingRequest {
  resolve: (result: never) => void;
  reject: (e: Error) => void;
  onAnswered?: () => void;
}
interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface AcpOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onUpdate?: (params: UpdateParams) => void;
  onPermission?: (
    params: PermissionParams,
  ) => PermissionOutcome | Promise<PermissionOutcome>;
  log?: (line: string) => void;
}

export class AcpConnection {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<Exit>;
  private readonly onUpdate: AcpOptions["onUpdate"];
  private readonly onPermission: AcpOptions["onPermission"];
  private readonly log: (line: string) => void;
  private nextId = 1;
  private readonly pending = new Map<string | number, PendingRequest>();
  /** The process is gone, or its input is: nothing written reaches it. */
  private gone = false;

  constructor({
    command,
    args = [],
    cwd,
    env = agentEnv(),
    onUpdate,
    onPermission,
    log = () => {},
  }: AcpOptions) {
    this.onUpdate = onUpdate;
    this.onPermission = onPermission;
    this.log = log;
    this.child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
      this.child.once("error", (error) =>
        resolve({ code: null, signal: null, error }),
      );
    });
    // A write to a process that is gone (killed by /new or Stop, or crashed) fails LATER, as an 'error' event on
    // stdin, not as a throw from write(). Unheard, that EPIPE would take the whole runner down.
    this.child.stdin.on("error", (e: NodeJS.ErrnoException) => {
      this.gone = true;
      if (e.code !== "EPIPE" && e.code !== "ERR_STREAM_DESTROYED")
        log(`agent stdin: ${e.message}`);
    });
    void this.exited.then((x) => {
      this.gone = true;
      const why = new Error(
        `the agent exited (${x.error?.message ?? x.code ?? x.signal})`,
      );
      for (const p of this.pending.values()) p.reject(why);
      this.pending.clear();
    });
    // ACP's messages are UTF-8, one a line. The stream decodes across chunks: a character whose bytes arrive in two
    // reads is still that character.
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on(
      "line",
      (line) => {
        // Whatever a line does to its handler, it does not end this process.
        if (line.trim())
          this.receive(line).catch((e) =>
            log(`agent line not handled: ${messageOf(e)}`),
          );
      },
    );
    this.child.stderr.on("data", (d: string) => log(`agent: ${d.trimEnd()}`));
  }

  private send(message: object): void {
    if (this.gone || this.child.stdin.destroyed) return; // `exited` rejects what is pending
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
    );
  }

  /**
   * `onAnswered` runs as the answer is read, before the line after it: a promise is only heard of once every line of
   * the same read was.
   */
  request<T = unknown>(
    method: string,
    params: object,
    onAnswered?: () => void,
  ): Promise<T> {
    // Nothing answers a request made after the process is gone, and `exited` has already run.
    if (this.gone)
      return Promise.reject(new Error("the agent exited (it is gone)"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onAnswered });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: object): void {
    this.send({ method, params });
  }

  private async receive(line: string): Promise<void> {
    let message: RpcMessage;
    try {
      message = JSON.parse(line);
    } catch {
      this.log(`agent wrote a line that is not JSON: ${clip(line, 120)}`);
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.log(`agent wrote a line that is not a message: ${clip(line, 120)}`);
      return;
    }
    const { id, method, params } = message;
    if (method === "session/update") this.onUpdate?.((params ?? {}) as object);
    else if (id === undefined) return;
    else if (method === "session/request_permission")
      await this.answerPermission(id, (params ?? {}) as PermissionParams);
    else if (method)
      // No file system or terminal capability is advertised: the rest is refused.
      this.send({
        id,
        error: {
          code: METHOD_NOT_FOUND,
          message: `method not supported by this client: ${method}`,
        },
      });
    else this.settle(id, message);
  }

  /** The agent's answer to a request of this client. */
  private settle(id: string | number, { result, error }: RpcMessage): void {
    const request = this.pending.get(id);
    if (!request || (result === undefined && error === undefined)) return;
    this.pending.delete(id);
    request.onAnswered?.();
    if (error) request.reject(new AgentError(error));
    else request.resolve(result as never);
  }

  /**
   * The handler's answer is the outcome. When it fails there is no outcome to give: the request is answered with an
   * error, never with a `cancelled` nobody decided (ACP keeps `cancelled` for a turn the client cancelled).
   */
  private async answerPermission(
    id: string | number,
    params: PermissionParams,
  ): Promise<void> {
    try {
      if (!this.onPermission) throw new Error("nobody answers questions here");
      this.send({ id, result: { outcome: await this.onPermission(params) } });
    } catch (e) {
      this.log(`permission: ${messageOf(e)}`);
      const { code, message } =
        e instanceof RpcRefusal
          ? e
          : {
              code: INTERNAL_ERROR,
              message: "this client could not handle the request",
            };
      this.send({ id, error: { code, message } });
    }
  }

  /** Ends the process and everything it started: asked first, then made to. */
  async kill(): Promise<void> {
    const signal = (name: NodeJS.Signals) => {
      if (!this.child.pid) return;
      try {
        process.kill(-this.child.pid, name);
      } catch {
        /* nothing left in the group */
      }
    };
    signal("SIGTERM");
    const hard = setTimeout(() => signal("SIGKILL"), 2000);
    await this.exited;
    clearTimeout(hard);
    signal("SIGKILL");
  }
}

// ---- session config options ----

interface ConfigOption {
  id: string;
  currentValue: string;
  options?: unknown;
}
interface SelectEntry {
  value: string;
  name: string;
  description: string;
}

/** The first select of a session's config options that is of a category of ACP's, or null. */
export function selectOption(
  configOptions: unknown,
  category: "mode" | "model" | "thought_level",
): ConfigOption | null {
  if (!Array.isArray(configOptions)) return null;
  return (
    configOptions.find(
      (o) =>
        o?.category === category &&
        o.type === "select" &&
        typeof o.id === "string" &&
        typeof o.currentValue === "string",
    ) ?? null
  );
}

const isString = (v: unknown): v is string => typeof v === "string";

/** The choices of a select, which lists them plainly or in groups. */
export function selectEntries({ options }: ConfigOption): SelectEntry[] {
  if (!Array.isArray(options)) return [];
  return options
    .flatMap((o) => o?.options ?? [o])
    .filter((o) => isString(o?.value))
    .map(({ value, name, description }) => ({
      value,
      name: isString(name) ? name : value,
      description: isString(description) ? description : "",
    }));
}

/**
 * The mode of a session as the agent reports it. ACP has two carriers. Its session config options are the current one
 * ("clients SHOULD use them instead of the `modes` field"), so the mode is read from them first; the older `modes`
 * field is read when there is no such option.
 */
export interface SessionMode {
  id: string;
  /** Which carrier it was read from. */
  via: "config" | "modes";
  /** The config option's id. */
  configId: string | null;
  /** What the carrier read offers. */
  available: string[];
  /**
   * What the `modes` field offers, or null when the session has none: the request that moves a session is
   * `session/set_mode` when this lists the mode, else the option's own.
   */
  legacy: string[] | null;
}

/** null when the agent names no mode. */
export function modeState(
  opened: OpenedSession | null | undefined,
): SessionMode | null {
  const modes = opened?.modes;
  const legacy = Array.isArray(modes?.availableModes)
    ? modes.availableModes.map((x) => x?.id).filter(isString)
    : null;
  const option = selectOption(opened?.configOptions, "mode");
  if (option)
    return {
      id: option.currentValue,
      via: "config",
      configId: option.id,
      available: selectEntries(option).map((o) => o.value),
      legacy,
    };
  if (isString(modes?.currentModeId))
    return {
      id: modes.currentModeId,
      via: "modes",
      configId: null,
      available: legacy ?? [],
      legacy,
    };
  return null;
}
