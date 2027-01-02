// `hq agent run`: answers on the gateway's board on behalf of ONE agent of a pod.
//
// It follows the board's event feed as `<login>.<label>` (to the board: its owner's principal with the profile
// `<label>`) and answers the messages addressed to it: one that mentions its handle, or any message in its own
// channel (`agents/<handle>`). By default only its owner, and their own agents, may ask it; `--listen workspace` lets
// everyone on the board ask. Each such message becomes a turn (agent/turn.ts) of a coding agent (Claude Code, Codex,
// Antigravity) driven over the Agent Client Protocol (agent/acp.ts): the adapter is a child process in its own process
// group. One ACP session per thread, so a reply continues the same conversation; one turn at a time per thread; a few
// threads at once.
//
// SEVERAL AGENTS OF ONE POD are several processes of this runner, each its own identity (`<login>.<label>`,
// `<label>-codex`, `<label>-agy`), with its own token, handle, channel, saved sessions, sign-in card and login code.
// They share nothing but the working directory. A message is answered by the agent it is addressed to and by no other:
// one that mentions none, in a channel they all follow, is answered by nobody, so two agents never answer one message
// twice; one that mentions two handles is answered by both, each in its own run.
//
// THE RUN is a reply in that thread, with only the board's own primitives: posted when the turn starts, edited as the
// answer grows, labelled `run=running|done|failed|canceled`. A permission question is another reply, labelled
// `ask=permission`, and its answer is a reply to it.
//
// THE PERMISSION FLOW IS THE POINT: each coding agent has ONE mode this runner works in (agent/harnesses.ts), the one
// in which every question the agent raises goes to a person. A session that is in another mode is moved to it and is
// not run when it cannot be moved, because another mode can answer the questions for the owner or never ask them.
// Nothing here ever answers a question by itself, and an answer counts only from the agent's owner IN PERSON: a
// message whose author the board verified as the owner's principal with no profile. What an agent does WITHOUT asking
// in its mode is the agent's own rule, and it is bounded by that agent's sandbox, not by this runner.
//
// A RUNNER THAT DIES: a run is `running` on the board only while its runner is alive. The next start ends what the
// last one left (agent/leftovers.ts) before it reads anything, and it reads the feed from the place BEFORE the oldest
// message not yet handled (agent/feed.ts); every post it makes for a message has a key made of that message's id, so
// reading one again answers it once.
//
// SEVERAL SPACES: this process has one runner for each board its owner may use (agent/spaces.ts). The first follows the
// workspace's own board and is the one the gateway hears from; the others share its places, its sign-in and its
// workspace, and have a feed, saved sessions and questions of their own. What is said in a space stays in it: the
// workspace is told that the agent works, never on what.
//
// SIGNING IN: a harness that is not signed in refuses with ACP's authRequired. The turn then runs the harness's own
// login CLI and posts its URL for the owner (agent/sign-in.ts). Signed in, the turn runs again, once.
import type { Client } from "../client/client.ts";
import { messageOf, statusOf } from "../client/errors.ts";
import { isAgentIdentity } from "../client/identity.ts";
import {
  APPS,
  statusOf as reportOf,
  type StatusEmitter,
  type StatusEntry,
} from "./status-osc.ts";
import type {
  Answer,
  BoardEvent,
  BoardEvents,
  BoardMessage,
} from "../client/wire.ts";
import type { PromptCapabilities } from "./acp.ts";
import {
  addressedTo,
  answerOf,
  boardSelf,
  type BoardSelf,
  type Listen,
} from "./addressing.ts";
import { BoardPosts, OwedLabels, messagesOf, sleep } from "./board-posts.ts";
import { agentCard } from "./card.ts";
import { Feed } from "./feed.ts";
import {
  HARNESSES,
  agentEnv,
  gatewayServer,
  type HarnessName,
} from "./harnesses.ts";
import { Heartbeat } from "./heartbeat.ts";
import { closeLeftovers } from "./leftovers.ts";
import { RunnerLog } from "./log.ts";
import { loginSpec, type LoginSpec } from "./login.ts";
import { readModels, type Models } from "./models.ts";
import { Places } from "./places.ts";
import {
  podRecordPath,
  readPod,
  selectMember,
  type Pod,
  type Selected,
} from "./pod.ts";
import {
  chatFolder,
  contextText,
  filesOf,
  messagesBefore,
  promptText,
  type Identity,
} from "./prompt.ts";
import { Questions } from "./questions.ts";
import type { Run, Stopping } from "./run.ts";
import {
  inSpace,
  type Heads,
  type RunActivity,
  type RunWhere,
} from "./run-report.ts";
import { SavedState } from "./saved-state.ts";
import { readTeam } from "./team.ts";
import {
  AgentSession,
  type AgentProgram,
  type PromptBlock,
} from "./session.ts";
import { SignIn } from "./sign-in.ts";
import { showReview } from "../board/review.ts";
import { clip } from "./text.ts";
import { Thread } from "./thread.ts";
import { readTrials, tryChange, type Tried, type Trials } from "./trial.ts";
import { Turn } from "./turn.ts";
import { COPY, Workspace, type Place as WorkPlace } from "./workspace.ts";

/** How often a growing answer is written to the board: every write is an event in its log. */
const FLUSH_MS = 1500;
/**
 * How often the loop says the runner is alive, reads its repositories and tries again the labels the board refused
 * when a run or a question ended.
 */
const BEAT_MS = 60_000;
/** How long an agent has to stop after it is told to cancel a turn, before its process is closed. */
const CANCEL_GRACE_MS = 15_000;
/** How long a runner that is stopped waits for the last words of its turns. */
const LAST_WORDS_MS = 8000;
/**
 * Refused (401, 403) this many times in a row, the token is no good: the loop ends with an error and the pod's
 * supervisor starts the runner again with a fresh one.
 */
const AUTH_TRIES = 5;
/** How long an agent has to say which models it offers. */
const MODELS_MS = 60_000;
/** The place in a board's feed before its first event. */
const FIRST_CURSOR = "0";
const CLOSED_ASK =
  "That question is closed: it was answered, or the agent restarted. Ask again to start over.";
const CLOSED_RUN =
  "That run has already ended. Reply with what you want next to start another.";

export interface RunnerOptions {
  client: Client;
  harness?: HarnessName;
  /** Its program and arguments, instead of the harness's own. */
  command?: string;
  args?: string[];
  /** Where the pod's repositories are. */
  cwd?: string;
  /** The pod's HQ: where the coding agent works when it is one of the directories of `cwd`. */
  hq?: string;
  listen?: Listen;
  maxThreads?: number;
  /** Where the saved state is kept. */
  stateDir?: string;
  /** How the harness signs in, instead of its own way. */
  login?: LoginSpec;
  /** The pod's name (dev-alice), when it runs in one. */
  pod?: string;
  /** The pod's record, instead of the one it finds; null: none. */
  podFile?: string | null;
  selectCommand?: string;
  /** Where the pod's containers say which changes can be tried, and what is being tried (FACTORY_TRY_DIR). */
  tryDir?: string;
  /** The dev address, without a pod's record. */
  hostname?: string;
  version?: string;
  /** The terminal that is told where each thread stands (src/agent/status-osc.ts), or null when this process has none. */
  status?: (who: {
    label: string;
    app: string;
  }) => Promise<StatusEmitter | null> | StatusEmitter | null;
  log?: (line: string) => void;
  pollWaitMs?: number;
  flushMs?: number;
  cancelGraceMs?: number;
  beatMs?: number;
  retryMs?: number;
  writeRetryMs?: number;
  authTries?: number;
  /** The agent's first runner, when this one follows another space (agent/spaces.ts). */
  lead?: AgentRunner;
  /** A first start reads the board from its beginning, not from now. */
  fromStart?: boolean;
}

export class AgentRunner {
  // ---- what it was started with ----
  readonly client: Client;
  readonly harness: HarnessName;
  readonly program: AgentProgram;
  readonly version: string;
  readonly flushMs: number;
  readonly retryMs: number;
  readonly workspace: Workspace;
  /** What the harness's process also gets. */
  harnessEnv: Record<string, string>;
  private readonly listen: Listen;
  private readonly pod: string;
  private readonly options: RunnerOptions;
  /** The runner the gateway hears from: this one, or the one of the workspace's own board. */
  private readonly lead: AgentRunner;
  /** The runners of the other spaces, by board. */
  readonly others = new Map<string, AgentRunner>();

  // ---- who it is, known once it has started ----
  /** `<login>.<label>` */
  me = "";
  self: BoardSelf = { actor: "", principal: "", handle: "", home: "" };
  saved!: SavedState;

  // ---- what it holds ----
  readonly lines = new RunnerLog();
  readonly posts: BoardPosts;
  readonly owed: OwedLabels;
  readonly questions: Questions;
  readonly signIn: SignIn;
  readonly feed: Feed;
  readonly beats: Heartbeat;
  readonly places: Places;
  readonly threads = new Map<string, Thread>();
  /** By the id of its message. */
  readonly runs = new Map<string, Run>();
  /** The step each run is on, the newest last. */
  readonly doing = new Map<string, string>();
  /** Where each repository under the working directory stands. */
  repos: Heads = {};
  /** What its program offers to choose from: null when it offers nothing, undefined (the heartbeat leaves it out) until it has said. */
  private models: Models | null | undefined;
  /** The session that is asked for them. */
  asking: AgentSession | null = null;
  status: StatusEmitter | null = null;
  stopped = false;
  private podInfo: Pod | null = null;
  private readonly turns = new Set<Promise<void>>();
  private readonly unknownUpdates = new Set<string>();

  constructor(options: RunnerOptions) {
    const {
      client,
      harness = "claude",
      flushMs = FLUSH_MS,
      retryMs = 4000,
      writeRetryMs = 250,
      maxThreads = 2,
    } = options;
    this.options = options;
    this.lead = options.lead ?? this;
    this.client = client;
    this.harness = harness;
    const { name, command, args, mode, env = {} } = HARNESSES[harness];
    this.harnessEnv = options.lead?.harnessEnv ?? env;
    this.program = {
      name,
      command: options.command ?? command,
      args: options.args ?? args,
      mode,
    };
    this.version = options.version ?? "0.0.0";
    this.flushMs = flushMs;
    this.retryMs = retryMs;
    this.workspace =
      options.lead?.workspace ??
      new Workspace(options.cwd ?? process.cwd(), options.hq ?? "");
    this.listen = options.listen ?? "owner";
    this.pod = options.pod ?? "";
    this.posts = new BoardPosts((...call) => client.board(...call), {
      send: (file) => client.uploadFile(file),
      retryMs: writeRetryMs,
      log: this.log,
    });
    this.owed = new OwedLabels(this.posts, this.log);
    this.questions = new Questions(this.posts, this.owed, this.log);
    this.signIn =
      options.lead?.signIn ??
      new SignIn(
        options.login ?? loginSpec(harness, this.program),
        this,
        () => {
          void this.heartbeat();
          // Signed in, it offers what its owner's plan has.
          if (this.signIn.state === "ok") void this.learnModels();
        },
      );
    this.feed = new Feed((event) => this.handle(event), this);
    this.beats = new Heartbeat(
      (body) => this.agentCall("POST", "/heartbeat", body),
      this.lines,
      this.log,
    );
    this.places =
      options.lead?.places ??
      new Places(maxThreads, () => {
        for (const runner of this.all) runner.startTurns();
      });
  }

  /** Every line goes to its owner's log, redacted. */
  readonly log = (line: string): void => {
    this.lines.add(line);
    this.options.log?.(line);
  };

  /** Every runner of this agent: the lead's own, and one for each other space. */
  private get all(): AgentRunner[] {
    return [this, ...this.others.values()];
  }
  private get isLead(): boolean {
    return this.lead === this;
  }

  get owner(): string {
    return this.me.split(".")[0]!;
  }
  /** What tells it from its owner's other agents. */
  get label(): string {
    return this.me.slice(this.owner.length + 1);
  }
  get actor(): string {
    return this.self.actor;
  }
  get workDir(): string {
    return this.workspace.workDir;
  }
  /** Where it works unless a conversation asked for a copy of its own. */
  get ownPlace(): WorkPlace {
    return this.workspace.ownPlace(this.label);
  }
  get identity(): Identity {
    const { me, owner, pod } = this;
    return { me, owner, program: this.program.name, pod };
  }

  // ---- its process ----

  async start(): Promise<void> {
    const me = await this.client.agentId();
    if (!isAgentIdentity(me))
      throw new Error(
        `${me} is a person, not an agent: run this with an agent's token (<login>.<label>)`,
      );
    this.me = this.posts.me = me;
    if (this.isLead) {
      // What an earlier process of this agent told the terminal is not true any more.
      this.status =
        (await this.options.status?.({
          label: this.label,
          app: APPS[this.harness],
        })) ?? null;
      this.status?.clear();
    }
    this.self = await boardSelf(this.client).catch((e) => {
      throw new Error(`${me}: ${messageOf(e)}`);
    });
    this.saved = new SavedState(
      this.isLead ? me : `${me}~${this.client.boardName()}`,
      this.options.stateDir,
    );
    // A first start answers what comes next, not the board's history.
    this.feed.cursor =
      this.saved.cursor ??
      (this.options.fromStart
        ? FIRST_CURSOR
        : (await this.client.board<BoardEvents>("GET", "/events?last=1"))
            .cursor) ??
      null;
    await closeLeftovers(this);
    if (!this.isLead) {
      this.log(`answering in the space ${this.client.boardName()} too`);
      return;
    }
    await this.signIn.check();
    await this.refreshRepos();
    await this.heartbeat();
    await this.publishCard();
    this.log(
      `answering as ${me} with ${this.program.name} (${this.program.command}) in ${this.workspace.cwd}`,
    );
    await this.heartbeat(); // the owner's log starts with that line
    void this.learnModels();
  }

  async loop(): Promise<void> {
    const {
      pollWaitMs = 25_000,
      beatMs = BEAT_MS,
      authTries = AUTH_TRIES,
    } = this.options;
    const wait = Math.max(1, Math.ceil(pollWaitMs / 1000));
    let beatAt = Date.now();
    let refusals = 0;
    while (!this.stopped) {
      let read: BoardEvents;
      try {
        read = await this.client.board<BoardEvents>(
          "GET",
          `/events?after=${encodeURIComponent(this.feed.cursor ?? "")}&wait=${wait}`,
        );
        refusals = 0;
      } catch (e) {
        if (this.stopped) break;
        const status = statusOf(e);
        refusals = status === 401 || status === 403 ? refusals + 1 : 0;
        this.log(`events: ${messageOf(e)}; retrying`);
        if (refusals >= authTries && !this.isLead) {
          this.log(
            `the space ${this.client.boardName()} is closed to this agent`,
          );
          await this.stop();
          break;
        }
        if (refusals >= authTries)
          await this.giveUp(
            `the board refuses this agent's token (${status}) ${refusals} times in a row`,
          );
        await sleep(this.retryMs);
        continue;
      }
      if (this.beats.refusals >= authTries)
        await this.giveUp(
          `the gateway refuses this agent's heartbeat ${this.beats.refusals} times in a row`,
        );
      this.feed.take(read.events ?? [], read.cursor);
      this.saveState();
      if (Date.now() - beatAt > beatMs) {
        beatAt = Date.now();
        void this.owed.settle();
        if (this.isLead) void this.refreshRepos().then(() => this.heartbeat());
      }
    }
  }

  /**
   * The token is the broker's, minted when the runner started, and it expired or was revoked: this process can only
   * go on refusing. It leaves with an error, so what started it (images/bin/factory-start) gives it a fresh one.
   */
  private async giveUp(why: string): Promise<never> {
    this.log(
      `${why}: stopping so the runner is started again with a new token`,
    );
    await this.stop();
    throw new Error(`${why}; restart this runner for a fresh token`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.questions.stop();
    await Promise.all([
      this.asking?.close(),
      ...[...this.others.values()].map((runner) => runner.stop()),
      ...[...this.threads.values()].map((t) => t.close()),
    ]);
    // The turns that ended with their agents write their last words before this returns, and a label the board refused
    // is tried once more, so a runner that is stopped does not leave a run `running` behind.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(this.turns).then(() => this.owed.settle()),
      new Promise((resolve) => (timer = setTimeout(resolve, LAST_WORDS_MS))),
    ]);
    clearTimeout(timer);
    // Nothing of this agent is at work any more: its records leave the terminal with it.
    if (this.isLead) this.status?.clear();
  }

  saveState(): void {
    this.saved.save(this.feed.safeCursor, (key) => this.threads.has(key));
  }

  // ---- what the workspace is told ----

  /** A call about this agent to the gateway: its answer, a refusal and a server that is away included. */
  readonly agentCall = async <T>(
    method: string,
    route: string,
    body?: unknown,
  ): Promise<Answer<T>> => {
    // On an open server the caller is who it says.
    const as = this.client.options.token
      ? ""
      : `?as=${encodeURIComponent(this.me)}`;
    try {
      return await this.client.api<T>(
        method,
        `/agents/${encodeURIComponent(this.me)}${route}${as}`,
        body,
      );
    } catch (e) {
      return { ok: false, status: 0, data: { detail: messageOf(e) } as T };
    }
  };

  heartbeat(): Promise<void> {
    if (!this.isLead) return this.lead.heartbeat();
    const working = this.all.some((runner) => runner.turns.size > 0);
    const step = [...this.doing.values()].at(-1);
    return this.beats.beat({
      info: {
        harness: this.harness,
        working,
        task: working ? (step ?? "answering on the board") : "",
        auth: this.signIn.state,
        pod: this.podInfo,
        trial: this.trials(),
        copies: this.workspace.copiesOf(this.label),
        models: this.models,
      },
      repos: this.repos,
    });
  }

  /** Asks the program which models it offers, in a session of its own that is sent nothing and is forgotten. */
  private async learnModels(): Promise<void> {
    if (this.asking || this.stopped) return;
    const session = new AgentSession("models", this);
    this.asking = session;
    const late = setTimeout(() => void session.close(), MODELS_MS);
    try {
      await session.open(this.ownPlace);
      this.models = await readModels(session, this.log);
    } catch (e) {
      this.log(`could not read the models it offers: ${messageOf(e)}`);
    } finally {
      clearTimeout(late);
      await session.close();
      session.forget();
      this.saveState();
      this.asking = null;
    }
    await this.heartbeat();
  }

  /** Who this agent is, for everyone who meets it. */
  private async publishCard(): Promise<void> {
    const { cwd } = this.workspace;
    const { ok, status, data } = await this.agentCall<{
      detail?: string;
      error?: string;
    } | null>(
      "PUT",
      "/card",
      agentCard(this.identity, {
        listen: this.listen,
        cwd,
        repositories: this.workspace.repositories(),
        version: this.version,
      }),
    );
    if (!ok)
      this.log(
        `could not publish the card (${status}): ${data?.detail ?? data?.error ?? ""}`,
      );
  }

  /** A run started or finished, for the workspace's feed. */
  async activity(a: RunActivity): Promise<void> {
    const { ok, status } = await this.agentCall(
      "POST",
      "/activity",
      this.isLead ? a : inSpace(a, this.client.boardName()),
    );
    if (!ok) this.log(`could not post activity (${status || "offline"})`);
  }

  whereOf(m: BoardMessage): RunWhere {
    return m.channel === this.self.home ? "a direct message" : "a board thread";
  }

  /** Reads where each repository stands, and the pod's record. */
  async refreshRepos(): Promise<void> {
    if (!this.isLead) {
      await this.lead.refreshRepos();
      this.repos = this.lead.repos;
      return;
    }
    try {
      const { cwd, branch } = this.ownPlace;
      this.repos = await this.client.repoStatus(cwd, { ownBranch: branch });
    } catch (e) {
      this.log(`repository status: ${messageOf(e)}`);
    }
    const { podFile = podRecordPath() } = this.options;
    this.podInfo = readPod(podFile);
  }

  /** Where each repository of a place stands. */
  async headsOf({ copy, cwd, branch }: WorkPlace): Promise<Heads> {
    return copy
      ? this.client.repoStatus(cwd, { ownBranch: branch })
      : this.repos;
  }

  // ---- what the terminal is told ----

  /** Where a thread stands: its sign-in card, its open question, or the run itself. */
  showRun(thread: string, run: Run): void {
    this.showStatus(
      thread,
      reportOf({
        run: run.state,
        ask: run.asks > 0 ? "raised" : null,
        login: run.signInCard?.state ?? null,
      }),
    );
  }

  showStatus(thread: string, entry: StatusEntry | null | undefined): void {
    // A thread's id is its board's.
    this.lead.status?.set(
      this.isLead ? thread : `${this.client.boardName()}-${thread}`,
      entry ?? null,
    );
  }

  // ---- what the board says ----

  /**
   * Three things matter to a runner, all of them a message someone posted: an answer to something this agent asked, a
   * word to stop a run, and a message addressed to this agent.
   */
  private handle({ type, message: m }: BoardEvent): Promise<void> | null {
    if (type !== "message.posted" || !m || m.deleted) return null;
    const by = m.by ?? {};
    if (by.actor === this.self.actor) return null; // what this agent wrote itself
    // Its owner, in person: the principal this agent belongs to, writing with no profile. The board verifies
    // authorship, and an agent's token cannot write without its profile, so nobody else, and no other agent of the
    // same person, can pass for them.
    const inPerson = by.principal === this.self.principal && !by.profile;
    const target = m.replyTo ?? "";
    const question = this.questions.get(target);
    // A run that has ended while the board refused its end label is not running: what is said to it is said to an
    // ended run.
    const held = this.runs.get(target);
    const run = held?.state === "unsettled" ? undefined : held;
    const said = answerOf(m);
    if (question || run) {
      // An answer word from someone else answers nothing and asks nothing.
      if (said && !inPerson && !by.profile) return null;
      if (said && inPerson) {
        const stopping = run ?? question?.run;
        if (said === "cancel" && stopping) {
          this.stopByOwner(stopping, m.author?.handle ?? by.actor ?? "");
          return null;
        }
        if (question) return this.questions.answer(target, said, m);
      }
      // A reply to a question this agent asked is about that question: whoever wrote it, and whatever it says, it
      // never starts a run. One under a run may be a message for it.
      return question ? null : this.consider(m);
    }
    if (target && said && inPerson) return this.answerLate(m, target, said);
    return this.consider(m);
  }

  /** A message for this agent becomes a turn. (Who may ask is `addressedTo`'s rule.) */
  private consider(m: BoardMessage): Promise<void> | null {
    return addressedTo(m, { ...this.self, listen: this.listen })
      ? this.enqueue(m)
      : null;
  }

  /**
   * The owner said an answer word to a message that is neither a question being waited on nor a run under way. If it
   * is one of this agent's own that has ended, they are told so. If it is anyone else's, it is an ordinary message.
   */
  private answerLate(
    m: BoardMessage,
    target: string,
    said: string,
  ): Promise<void> | null {
    const late = () => this.answerClosed(m, target, said);
    const isKept = this.questions.keepEarly(target, said, m, () => {
      late().catch((e) =>
        this.log(`"${said}" to ${target} not handled: ${messageOf(e)}`),
      );
    });
    return isKept ? null : late();
  }

  private async answerClosed(
    m: BoardMessage,
    target: string,
    said: string,
  ): Promise<void> {
    const thread = await this.posts.threadIfThere(target);
    const there = messagesOf(thread).find((x) => x.id === target);
    const isMine = there?.by?.actor === this.self.actor;
    const isAsk = there?.labels?.ask !== undefined;
    // Under a question, any answer word is too late. Under a run, only a Stop is: a "yes" under an answer is the
    // conversation going on.
    const isStop = there?.labels?.run !== undefined && said === "cancel";
    if (!isMine || !(isAsk || isStop))
      return (await this.consider(m)) ?? undefined;
    await this.posts.wrote(`say that ${target} is closed`, () =>
      this.posts.post({
        re: target,
        text: isAsk ? CLOSED_ASK : CLOSED_RUN,
        id: this.posts.key("closed", m.id),
      }),
    );
  }

  // ---- stopping a run ----

  private stopByOwner(run: Run, by: string): void {
    this.log(`stop asked for ${run.id} by ${by}`);
    if (!this.stopRun(run, "stop", { by: "owner" }))
      this.log(`${run.id} is ${run.state}: nothing to stop`);
  }

  /**
   * Stops a run: its lifecycle says what that means where it is (the session is told, a sign-in is dropped, an open
   * question is closed, a prompt not yet sent is never sent). False when there is nothing to stop.
   */
  stopRun(run: Run, event: "stop" | "abort", stopping: Stopping): boolean {
    const r = run.step(event);
    if (!r.ok) return false;
    run.stopping = stopping;
    if (r.effects.includes("session-cancel")) {
      run.cancelSession();
      this.killIfIgnored(run);
    }
    if (r.effects.includes("abort-login")) run.halt.abort();
    // The agent's request behind a question that was open is answered `cancelled`, as ACP asks.
    this.questions.cancelOf(run);
    return true;
  }

  /** A stop an agent ignores ends with the agent: after a grace its process is killed, and its prompt fails as a stopped one. */
  killIfIgnored(run: Run): void {
    const { cancelGraceMs = CANCEL_GRACE_MS } = this.options;
    setTimeout(() => {
      if (!this.runs.has(run.id) || run.state === "unsettled") return;
      this.log(
        `run ${run.id}: the agent did not stop within ${cancelGraceMs} ms of being told to; it is closed`,
      );
      void run.session?.close();
    }, cancelGraceMs).unref();
  }

  // ---- the turns ----

  /** Queues a message for its thread's turn. Ends when the message has been handled to a recorded state. */
  private enqueue(message: BoardMessage): Promise<void> {
    const key = `${message.channel}:${message.re ?? message.id}`;
    let thread = this.threads.get(key);
    if (!thread) {
      thread = new Thread(key, this, (t) => this.closeThread(t));
      this.threads.set(key, thread);
    }
    this.saved.touchSession(key);
    const { queue } = thread;
    return new Promise((handled, failed) => {
      queue.push({ message, handled, failed });
      this.startTurns();
    });
  }

  private startTurns(): void {
    for (const thread of this.threads.values()) {
      if (thread.isBusy || !thread.queue.length) continue;
      const place = this.places.take();
      if (!place) return;
      const { message, handled, failed } = thread.queue.shift()!;
      thread.isBusy = true;
      const turn = new Turn(this, thread, message, place, handled)
        .take()
        .then(handled, (e) => {
          this.log(`turn ${thread.key}: ${messageOf(e)}`);
          failed(e);
        })
        .finally(() => {
          this.turns.delete(turn);
          thread.isBusy = false;
          place.end();
          this.startTurns();
          void this.heartbeat();
        });
      this.turns.add(turn);
    }
  }

  /** A thread nobody writes in: its agent is closed, and the next message opens it again. */
  private closeThread(thread: Thread): void {
    void thread.close();
    this.threads.delete(thread.key);
    const copy = thread.workPlace?.copy;
    // A copy that holds nothing the trunk lacks is taken away; one that holds work is refused and stays.
    if (copy)
      this.workspace.removeCopy(copy).then(
        () => this.log(`${thread.key}: removed its copy ${copy}`),
        (e) => this.log(`${thread.key}: kept its copy (${messageOf(e)})`),
      );
  }

  /**
   * Where the conversation of a message works: the agent's own place, or, when its first message carries the label
   * `copy=new`, git worktrees made for it alone. The label on the board is the record, so a restart finds the same
   * copy again. `onMake` is told when one has to be made.
   */
  async workPlaceOf(m: BoardMessage, onMake: () => void): Promise<WorkPlace> {
    const root = m.re ? (await this.posts.thread(m.re)).message : m;
    if (root?.labels?.[COPY.label] !== COPY.own) return this.ownPlace;
    onMake();
    return this.workspace.copyFor(
      this.label,
      this.isLead ? root.id : `${this.client.boardName()}/${root.id}`,
    );
  }

  /** What the coding agent is sent for a message. */
  async promptFor(
    m: BoardMessage,
    {
      asker,
      asked,
      isFresh,
      accepts,
      workPlace,
    }: {
      asker: string;
      asked: string;
      /** Its session was just opened: it is told what it is, and what was said before. */
      isFresh: boolean;
      accepts: PromptCapabilities;
      workPlace: WorkPlace;
    },
  ): Promise<PromptBlock[]> {
    const { lines, images } = await filesOf(m, asker, {
      cwd: this.workspace.cwd,
      accepts,
      read: (route) => this.client.boardBytes(route),
    });
    const thread =
      isFresh && m.re ? await this.posts.thread(m.re).catch(() => null) : null;
    if (isFresh) chatFolder(workPlace.workDir);
    // A conversation goes on without it when it cannot be read.
    const team = isFresh
      ? await readTeam(this.posts.call).catch((e) => {
          this.log(`could not read what the team does: ${messageOf(e)}`);
          return null;
        })
      : null;
    const text = promptText({
      asker,
      where:
        m.channel === this.self.home
          ? "your own channel on the board"
          : `#${m.channel} on the board`,
      asked,
      files: lines,
      context: isFresh
        ? contextText(this.identity, this.workspace, workPlace)
        : null,
      team,
      earlier: messagesBefore(thread, m.id),
    });
    return [{ type: "text", text }, ...images];
  }

  /** `/select [name]`: switches, or says, what the pod's public name shows. */
  async select(byOwner: boolean, name: string | undefined): Promise<Selected> {
    await this.refreshRepos();
    const selected = await selectMember(this.lead.podInfo, {
      name,
      byOwner,
      owner: this.owner,
      command: this.options.selectCommand ?? "factory-select",
      log: this.log,
    });
    if (name && selected.ok) {
      await this.refreshRepos();
      await this.heartbeat();
    }
    return selected;
  }

  private get devHost(): string {
    return this.podInfo?.hostname || this.options.hostname || "";
  }
  private trials(): Trials | null {
    const { tryDir } = this.options;
    return tryDir ? readTrials(tryDir, this.devHost) : null;
  }

  /** `/try <review>` and `/try stop`: runs a change at the dev address, on a copy of the data. */
  tryChange(byOwner: boolean, what: string | undefined): Promise<Tried> {
    return tryChange({
      dir: this.options.tryDir ?? "",
      hostname: this.devHost,
      what,
      byOwner,
      owner: this.owner,
      readReview: (id) => showReview({ client: this.client, id }),
      onMove: () => void this.heartbeat(),
    });
  }

  /** A kind of session update this runner does not know is said once. */
  logUnknownUpdate(kind: string): void {
    if (this.unknownUpdates.has(kind)) return;
    this.unknownUpdates.add(kind);
    this.log(
      `the agent sent a kind of session update this runner does not know (${clip(kind, 60)}); it is ignored`,
    );
  }

  // ---- what a session is started with (SessionHost) ----

  /**
   * The environment the harness and its login CLI run in: this process's, less what is the pod's own. The agent's
   * label is in it, so a tool the coding agent starts from its own settings (the pod's entry for the board's tool
   * server) acts as this agent and not as another one of the pod.
   */
  childEnv(place: WorkPlace = this.ownPlace): NodeJS.ProcessEnv {
    // An agent that works in worktrees of its own runs the board's tools (sync, publish) on them: the workspace root
    // of its tools is the folder that holds them, never the pod's shared checkouts.
    const isApart =
      place.copy !== null || this.workspace.worktreesOf(place).length > 0;
    return agentEnv(process.env, {
      ...this.harnessEnv,
      ...(this.label ? { FACTORY_GATEWAY_LABEL: this.label } : {}),
      GATEWAY_BOARD: this.client.boardName(),
      ...(isApart ? { GATEWAY_ROOT: place.cwd } : {}),
    });
  }

  /** The servers a thread's session is handed (ACP `mcpServers`): the board's own, as this agent. */
  mcpServers(threadKey: string): object[] {
    const { home } = this.self;
    const { workspace, server } = this.client.options;
    return [
      gatewayServer({
        label: this.label,
        workspace,
        board: this.client.boardName(),
        server,
        // A review is the workspace's, and the thread it names is one of the workspace's own board.
        thread:
          this.isLead && threadKey.startsWith(`${home}:`)
            ? threadKey.slice(home.length + 1)
            : "",
      }),
    ];
  }
}
