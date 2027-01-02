// One thread's conversation with its coding agent: the process that holds it, the session in it, and the one mode it
// may be in.
import { fieldOf, messageOf } from "../client/errors.ts";
import {
  AcpConnection,
  INVALID_PARAMS,
  METHOD_NOT_FOUND,
  PROTOCOL_VERSION,
  RESOURCE_NOT_FOUND,
  RpcRefusal,
  isAuthRequired,
  modeState,
  selectEntries,
  selectOption,
  type Initialized,
  type OpenedSession,
  type PermissionOutcome,
  type PermissionParams,
  type PromptCapabilities,
  type SessionMode,
  type SessionUpdate,
} from "./acp.ts";
import type { ModelChoice } from "./models.ts";
import { rejectOption } from "./permission.ts";
import type { SavedState } from "./saved-state.ts";
import type { Place as WorkPlace } from "./workspace.ts";

/** The program a session runs, and what it is started with. */
export interface AgentProgram {
  name: string;
  command: string;
  args: string[];
  /** The one mode its sessions are run in (agent/harnesses.ts). */
  mode: string;
}

/** What a session needs of the runner. */
export interface SessionHost {
  readonly program: AgentProgram;
  readonly version: string;
  readonly saved: SavedState;
  childEnv(place: WorkPlace): NodeJS.ProcessEnv;
  mcpServers(threadKey: string): object[];
  /** The session of a thread was opened or dropped: the saved state is written. */
  saveState(): void;
  log(line: string): void;
}

/** What the turn under way hears of its session. */
export interface SessionListener {
  onUpdate(update: SessionUpdate): void;
  /** The session is in another mode now. */
  onMode(mode: SessionMode): void;
  onPermission(params: PermissionParams): Promise<PermissionOutcome>;
}

/** The content of a prompt (ACP ContentBlock). */
export type PromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

export interface PromptResult {
  stopReason?: string;
  usage?: unknown;
}

/** The session cannot be run in the mode that asks its owner. */
class ModeRefused extends Error {}

export class AgentSession {
  /** Null while no process of the agent runs for this thread. */
  conn: AcpConnection | null = null;
  id: string | null;
  mode: SessionMode | null = null;
  /** Its config options, as the agent last said them. */
  options: unknown = null;
  /** What a prompt may carry besides text. */
  accepts: PromptCapabilities = {};
  /** Whose prompt it is answering. Between turns nobody listens, and no question is answered for anyone. */
  private listener: SessionListener | null = null;
  /** It was opened here and has answered nothing: it holds no conversation yet. */
  private blank = false;
  private readonly key: string;
  private readonly host: SessionHost;

  constructor(key: string, host: SessionHost) {
    this.key = key;
    this.host = host;
    this.id = host.saved.session(key);
  }

  get isOpen(): boolean {
    return this.conn !== null;
  }

  /** Ends the agent's process. The conversation stays saved, and the next turn loads it. */
  async close(): Promise<void> {
    const { conn } = this;
    this.conn = null;
    await conn?.kill();
  }

  /** Forgets the conversation: the next turn starts a new one. */
  forget(): void {
    this.id = null;
    this.host.saved.dropSession(this.key);
  }

  /** Forgets it unless it holds something. */
  forgetIfBlank(): void {
    if (this.blank) this.forget();
  }

  /** Tells the agent to stop the turn it is in. */
  cancel(): void {
    this.conn?.notify("session/cancel", { sessionId: this.id });
  }

  private async request<T>(
    method: string,
    params: object,
    onAnswered?: () => void,
  ): Promise<T> {
    if (!this.conn) throw new Error("the agent exited (it is gone)");
    return this.conn.request<T>(method, params, onAnswered);
  }

  /** Sends a prompt; `listener` hears the session until it is answered. */
  async prompt(
    prompt: PromptBlock[],
    listener: SessionListener,
  ): Promise<PromptResult> {
    this.listener = listener;
    const stopListening = () => {
      if (this.listener === listener) this.listener = null;
    };
    try {
      const result = await this.request<PromptResult>(
        "session/prompt",
        { sessionId: this.id, prompt },
        stopListening,
      );
      this.blank = false;
      return result;
    } finally {
      stopListening();
    }
  }

  private onUpdate(update: SessionUpdate): void {
    if (update.configOptions) this.options = update.configOptions;
    const now = this.modeIn(update);
    if (now) {
      this.mode = now;
      this.listener?.onMode(now);
    } else this.listener?.onUpdate(update);
  }

  /** The mode an update says the session is in; null when it says nothing of it. */
  private modeIn(update: SessionUpdate): SessionMode | null {
    if (update.sessionUpdate === "current_mode_update" && update.currentModeId)
      return {
        via: "modes",
        configId: null,
        available: [],
        legacy: null,
        ...this.mode,
        id: update.currentModeId,
      };
    if (update.sessionUpdate === "config_option_update") {
      const now = modeState({ configOptions: update.configOptions });
      return now && { ...now, legacy: this.mode?.legacy ?? now.legacy };
    }
    return null;
  }

  private onPermission(
    params: PermissionParams,
  ): PermissionOutcome | Promise<PermissionOutcome> {
    if (params.sessionId !== this.id)
      throw new RpcRefusal(INVALID_PARAMS, "this client holds no such session");
    if (this.listener) return this.listener.onPermission(params);
    // A question between turns: the answer is its own way to say no; when it has none, the session is told to stop.
    const no = rejectOption(params.options);
    if (no) return { outcome: "selected", optionId: no.optionId };
    this.cancel();
    return { outcome: "cancelled" };
  }

  /** Starts the agent for this thread and opens its session: the saved one, or a new one. */
  async open(place: WorkPlace): Promise<void> {
    const { program, log } = this.host;
    const conn = new AcpConnection({
      command: program.command,
      args: program.args,
      env: this.host.childEnv(place),
      cwd: place.workDir,
      onUpdate: ({ sessionId, update }) => {
        if (update && (!sessionId || sessionId === this.id))
          this.onUpdate(update);
      },
      onPermission: (params) => this.onPermission(params),
      log,
    });
    this.conn = conn;
    // An agent that exits between turns is not this thread's agent any more: the next turn opens a new one.
    void conn.exited.then(() => {
      if (this.conn === conn) this.conn = null;
    });
    try {
      const { agentCapabilities: can = {} } = await this.initialize(conn);
      this.accepts = can.promptCapabilities ?? {};
      const where = {
        cwd: place.workDir,
        mcpServers: this.host.mcpServers(this.key),
      };
      const opened =
        (can.loadSession && (await this.load(conn, where))) ||
        (await this.create(conn, where));
      // The answer that opened the session says what mode it is in now (updates that came before it were sent
      // before it).
      this.mode = modeState(opened);
      this.options = opened.configOptions;
      this.host.saveState();
      await this.ensureMode();
    } catch (e) {
      await this.close();
      throw e;
    }
  }

  private async initialize(conn: AcpConnection): Promise<Initialized> {
    const { program, version } = this.host;
    const answer = await conn.request<Initialized | null>("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: {
        name: "gateway-agent",
        title: "Gateway agent runner",
        version,
      },
    });
    // What an agent that speaks another version of the protocol means by a message is not what this client means.
    if (answer?.protocolVersion !== PROTOCOL_VERSION)
      throw new Error(
        `${program.name} speaks version ${JSON.stringify(answer?.protocolVersion ?? null)} of the Agent Client Protocol and this runner speaks version ${PROTOCOL_VERSION}: it was closed`,
      );
    return answer;
  }

  /** Loads the saved session. null when there is none, or the agent no longer has it. */
  private async load(
    conn: AcpConnection,
    where: object,
  ): Promise<OpenedSession | null> {
    if (!this.id) return null;
    try {
      const opened = await conn.request<OpenedSession | null>("session/load", {
        sessionId: this.id,
        ...where,
      });
      this.host.saved.keepSession(this.key, this.id);
      return opened ?? {};
    } catch (e) {
      // Only "there is no such session" starts a new one. Signed out is the sign-in's to mend, and anything else may
      // pass: the saved session, and the conversation it is, stay.
      if (fieldOf(e, "code") === RESOURCE_NOT_FOUND) {
        this.host.log(
          `${this.key}: the agent no longer has session ${this.id}; starting a new one`,
        );
        return null;
      }
      if (isAuthRequired(e)) throw e;
      throw new Error(
        `this thread's saved session could not be loaded (${messageOf(e)}). It is kept: write again to try once more, or send /new to start a fresh one`,
      );
    }
  }

  private async create(
    conn: AcpConnection,
    where: object,
  ): Promise<OpenedSession> {
    this.id = null;
    const opened = await conn.request<OpenedSession | null>(
      "session/new",
      where,
    );
    if (!opened?.sessionId) throw new Error("the agent opened no session");
    this.id = opened.sessionId;
    this.blank = true;
    this.host.saved.keepSession(this.key, this.id);
    return opened;
  }

  /**
   * Puts the session in the mode this agent is run in. Throws when it is in another mode and cannot be moved, or
   * names no mode at all: it is then not run, and its process is closed.
   */
  async ensureMode(): Promise<void> {
    const want = this.host.program.mode;
    const from = this.mode;
    if (from?.id === want) return;
    try {
      const now = await this.moveTo(want, from);
      if (now !== want)
        throw new ModeRefused(`it stayed in "${now}" when asked to move`);
    } catch (e) {
      await this.close();
      const why =
        e instanceof ModeRefused
          ? e.message
          : `could not be moved (${messageOf(e)})`;
      throw new Error(
        `the agent's session is in mode "${from?.id ?? "unknown"}" and ${why}; ${onlyModeRun(want)}`,
      );
    }
    this.host.log(
      `${this.key}: moved the session from mode "${from?.id}" to "${want}"`,
    );
  }

  /** Asks the agent to move the session, with ACP's own request for the carrier it reports its mode in. -> its mode then */
  private async moveTo(
    want: string,
    from: SessionMode | null,
  ): Promise<string> {
    // A session that says nothing of its mode cannot be shown to be in the one that asks.
    if (!from) throw new ModeRefused("the agent names no mode for it");
    if (from.available.length && !from.available.includes(want))
      throw new ModeRefused(`the agent offers no mode "${want}"`);
    // `session/set_mode`; a session that lists no such mode in its `modes` field, or an agent that has no such
    // request, is moved with the config option that is its mode.
    if (from.legacy?.includes(want)) await this.setMode(want, from);
    // The option is the agent's own account of its mode: when there is one, it has the last word.
    if (from.configId && (this.mode === from || this.mode?.id === want))
      await this.setOption(from.configId, want);
    else if (this.mode === from)
      throw new ModeRefused("the agent offers no way to move it");
    return this.mode?.id ?? from.id;
  }

  private async setMode(want: string, from: SessionMode): Promise<void> {
    try {
      await this.request("session/set_mode", {
        sessionId: this.id,
        modeId: want,
      });
    } catch (e) {
      if (fieldOf(e, "code") === METHOD_NOT_FOUND) return;
      throw e;
    }
    // The answer carries nothing: the session is in the mode asked for unless the agent has said otherwise since.
    if (this.mode === from) this.mode = { ...from, id: want };
  }

  private async setOption(configId: string, value: string): Promise<void> {
    const answer = await this.request<OpenedSession | null>(
      "session/set_config_option",
      { sessionId: this.id, configId, value },
    );
    // The answer is the session's options as they now are, its mode among them.
    if (!answer?.configOptions) return;
    this.options = answer.configOptions;
    const now = modeState(answer);
    if (now) this.mode = { ...now, legacy: this.mode?.legacy ?? now.legacy };
  }

  /** Puts the session on the model a message asks for. Throws when the agent does not offer it: no other is used in its place. */
  async choose({ model, effort }: ModelChoice): Promise<void> {
    await this.select("model", model);
    if (effort) await this.select("thought_level", effort);
  }

  private async select(
    category: "model" | "thought_level",
    want: string,
  ): Promise<void> {
    const option = selectOption(this.options, category);
    if (option?.currentValue === want) return;
    if (!option || !selectEntries(option).some((o) => o.value === want))
      throw new Error(
        `${this.host.program.name} does not offer the ${category === "model" ? "model" : "effort"} "${want}": choose another and send it again`,
      );
    await this.setOption(option.id, want);
  }
}

/** Why only one mode is run. */
export const onlyModeRun = (mode: string): string =>
  `only "${mode}" is run, because in any other mode its questions may never reach its owner`;
