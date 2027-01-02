// One turn: a message addressed to this agent, answered. The run is a reply in its thread, posted when the turn
// starts, edited as the answer grows, and labelled with where it stands; its id names the run everywhere.
import { StatusError, messageOf, statusOf } from "../client/errors.ts";
import { redactText } from "../board/diff-safety.ts";
import type { BoardMessage } from "../client/wire.ts";
import {
  SESSION_UPDATES,
  isAuthRequired,
  type PermissionOutcome,
  type PermissionParams,
  type SessionMode,
  type SessionUpdate,
} from "./acp.ts";
import { SPOKEN, withoutMention } from "./addressing.ts";
import { Answer } from "./answer.ts";
import { messagesOf } from "./board-posts.ts";
import { MAX_HOPS, hopsOf } from "./hops.ts";
import { interruptRun } from "./leftovers.ts";
import { choiceIn, type ModelChoice } from "./models.ts";
import {
  chooseOption,
  optionList,
  rejectOption,
  toolTitle,
} from "./permission.ts";
import type { Place } from "./places.ts";
import type { PermissionQuestion } from "./questions.ts";
import { Run, type RunLabel, type RunResult } from "./run.ts";
import {
  committedFiles,
  committedLines,
  usageOf,
  type Heads,
  type RunActivity,
  type RunStep,
  type TokenUsage,
} from "./run-report.ts";
import type { AgentRunner } from "./runner.ts";
import {
  onlyModeRun,
  type PromptBlock,
  type SessionListener,
} from "./session.ts";
import {
  PART_CHARS,
  WORKING,
  cardBlock,
  cardText,
  clip,
  redactLine,
} from "./text.ts";
import type { Thread } from "./thread.ts";

/** A message older than this is not answered the way it was asked: the agent was away or busy. */
const STALE_MS = 10 * 60 * 1000;
/** The sidebar hears of a new step at most this often. */
const STEP_BEAT_MS = 5000;
/** What a change that does not start said last. */
const TRY_CHARS = 3000;
const SKIPPED =
  "Skipped: this message waited too long for the agent (it was away or busy), so it was not run. Send it again to run it.";
const FRESH_SESSION =
  "Started a fresh session: what was said here before is not in my context any more.";
const GO_ON = [
  { optionId: "go-on", kind: "allow_once", name: "Keep going" },
  { optionId: "stop", kind: "reject_once", name: "Stop here" },
];
const CHAIN_STOPPED = `stopped after ${MAX_HOPS} turns in a row between agents: write to me to go on`;
const NO_WAY_TO_SAY_NO =
  "the agent offered no way to say no to its question, so the turn was stopped";

/** ACP's statuses of a tool call, as the feed's words for a step. */
const STEP_STATUS: Readonly<Record<string, RunStep["status"]>> = {
  pending: "running",
  in_progress: "running",
  completed: "done",
  failed: "failed",
};

const LABEL: Readonly<Record<RunResult, RunLabel>> = {
  done: "done",
  failed: "failed",
  cancelled: "canceled",
};

/** How a turn came to its end. */
interface Ending {
  result: RunResult;
  why?: string;
}

const choicesText = (options: unknown): string =>
  optionList(options)
    .map((o) => `${o.n}. ${o.name}`)
    .join("\n");

export class Turn implements SessionListener {
  private readonly runner: AgentRunner;
  private readonly thread: Thread;
  private readonly message: BoardMessage;
  private readonly place: Place;
  /** The message counts as handled: its run says where it stands, and the next start ends it if this one dies. */
  private readonly handled: () => void;
  private readonly asker: string;
  private readonly byOwner: boolean;
  /** What it asks, without the mention. */
  private readonly asked: string;
  private readonly startedAt = Date.now();
  private readonly steps = new Map<string, RunStep>();
  /** The last `usage_update`. */
  private lastUsage: SessionUpdate | null = null;
  private usage: TokenUsage | null = null;
  private headsBefore: Heads;
  private run!: Run;
  private answer!: Answer;

  constructor(
    runner: AgentRunner,
    thread: Thread,
    message: BoardMessage,
    place: Place,
    handled: () => void,
  ) {
    this.runner = runner;
    this.thread = thread;
    this.message = message;
    this.place = place;
    this.handled = handled;
    const { by, author } = message;
    this.asker = author?.handle ?? by?.actor ?? "someone";
    this.byOwner = by?.principal === runner.self.principal && !by.profile;
    this.asked = withoutMention(
      message.text ?? "",
      runner.self.handle,
      runner.self.actor,
    );
    this.headsBefore = runner.repos;
  }

  private log(line: string): void {
    this.runner.log(`${this.thread.key}: ${line}`);
  }

  async take(): Promise<void> {
    const runId = await this.start();
    if (!runId) return;
    // `/new`, `/select [name]` and `/try [review]` are the runner's to answer: the model is never asked.
    if (/^\/new\s*$/i.test(this.asked)) {
      await this.thread.startOver();
      this.log(`fresh session (/new from ${this.asker})`);
      return this.settle(runId, "done", FRESH_SESSION);
    }
    const select = /^\/select(?:\s+(\S+))?\s*$/i.exec(this.asked);
    if (select) {
      const { ok, text } = await this.runner.select(this.byOwner, select[1]);
      return this.settle(runId, ok ? "done" : "failed", text);
    }
    const trial = /^\/try(?:\s+(\S+))?\s*$/i.exec(this.asked);
    if (trial) {
      // It takes minutes, and no model: other threads go on meanwhile.
      this.leavePlace();
      const { ok, text } = await this.runner
        .tryChange(this.byOwner, trial[1])
        .catch((e) => ({ ok: false, text: messageOf(e) }));
      await this.runner.heartbeat();
      return this.settle(
        runId,
        ok ? "done" : "failed",
        cardBlock(redactText(text), TRY_CHARS),
      );
    }
    await this.work(runId);
  }

  /**
   * Posts the run. Null when there is nothing to run: the message has its run already (the post is idempotent by the
   * message it answers, and a runner that restarted reads the message again), or it is too old.
   */
  private async start(): Promise<string | null> {
    const { posts, log } = this.runner;
    const m = this.message;
    const key = posts.key("run", m.id);
    // A read that failed says nothing about a run: it is thrown and the turn is retried, never run twice on a guess.
    const prior = await posts.posted(key);
    if (prior) {
      log(
        `${m.id} has its run already (${prior.labels?.run ?? "?"}): it is not run again`,
      );
      if (prior.labels?.run === "running")
        await interruptRun(this.runner, prior);
      return null;
    }
    if (Date.now() - Date.parse(m.createdAt ?? "") > STALE_MS) {
      // The person who wrote it is not left waiting on silence.
      log(
        `skipping a message older than ${Math.round(STALE_MS / 60000)} min (${m.id})`,
      );
      await posts.post({
        re: m.id,
        text: SKIPPED,
        labels: { run: "failed", "run.reason": "skipped", "run.of": m.id },
        id: key,
      });
      return null;
    }
    this.hops = await hopsOf(posts, m);
    try {
      return await posts.post({
        re: m.id,
        text: WORKING,
        labels: {
          run: "running",
          "run.of": m.id,
          "run.hops": String(this.hops),
        },
        id: key,
      });
    } catch (e) {
      // The board's status goes with it: a refusal for good parks the message (agent/event-lifecycle.ts).
      throw new StatusError(
        `could not start a run under ${m.id}: ${messageOf(e)}`,
        statusOf(e),
      );
    }
  }
  /** How many turns in a row agents started to get here. */
  private hops = 0;

  /** Ends a run the runner answered itself. */
  private async settle(
    runId: string,
    state: RunLabel,
    text: string,
  ): Promise<void> {
    const { posts } = this.runner;
    await posts.wrote(`write the answer of ${runId}`, () =>
      posts.edit(runId, clip(text, PART_CHARS)),
    );
    await posts.wrote(`set the label of run ${runId} to ${state}`, () =>
      posts.label(runId, { run: state }),
    );
  }

  /** Runs the coding agent, and ends the run however that ends. */
  private async work(runId: string): Promise<void> {
    const { runner, thread, message } = this;
    const run = new Run(runId, (r) =>
      runner.showRun(message.re ?? message.id, r),
    );
    this.run = run;
    this.answer = new Answer(runId, runner.posts, runner.flushMs);
    run.step("dequeue");
    runner.runs.set(runId, run);
    void runner.activity({ kind: "run.started", ...this.activity() });
    void runner.heartbeat();
    thread.stayAwake();
    let ending: Ending;
    try {
      ending = await this.converse();
    } catch (e) {
      ending = run.stoppedAs ?? { result: "failed", why: messageOf(e) };
      // A stopped agent says why its prompt failed: the owner knows.
      if (ending.result === "cancelled") ending.why = messageOf(e);
      // A broken session is closed; the next message opens it again.
      await thread.session.close();
    }
    await this.end(ending);
    thread.sleepWhenIdle();
  }

  private activity() {
    return {
      run: this.run.id,
      where: this.runner.whereOf(this.message),
      conversation: null,
      asked_by: this.asker,
    };
  }

  /** From the first question to the last word of the agent. -> how the run ends */
  private async converse(): Promise<Ending> {
    if (!(await this.mayGoOn()))
      return {
        result: "cancelled",
        why: this.run.stopping ? undefined : CHAIN_STOPPED,
      };
    try {
      return await this.prompt();
    } catch (e) {
      if (!isAuthRequired(e) || this.run.stopping) throw e;
    }
    if (await this.signIn()) return this.prompt();
    return {
      result: this.run.stopping ? "cancelled" : "failed",
      why: `${this.runner.program.name} is not signed in`,
    };
  }

  /**
   * Agents have been starting each other for a while: whether to go on is the owner's to say, before anything is
   * opened. Yes starts the count over.
   */
  private async mayGoOn(): Promise<boolean> {
    if (this.hops <= MAX_HOPS) return true;
    const { runner, run } = this;
    const { owner, posts, questions } = runner;
    this.log(
      `${MAX_HOPS} turns in a row between agents; asking ${owner} whether to go on`,
    );
    this.leavePlace();
    const asked = await questions.ask(
      run,
      `**Keep going?** ${MAX_HOPS} turns in a row were started by agents, with no message from a person. The next is what ${cardText(this.asker, 100)} just asked me.\n\n${choicesText(GO_ON)}\n\nOnly ${owner} can answer. Reply to this message with the number of your choice (or \`allow\`, \`deny\`).`,
      GO_ON,
    );
    await questions.close(asked);
    if (asked.question.choice?.optionId !== "go-on") return false;
    await this.place.resume();
    await posts.wrote(`start the count of run ${run.id} over`, () =>
      posts.label(run.id, { "run.hops": "0" }),
    );
    return true;
  }

  /** The turn waits for its owner: other threads go on meanwhile, and its message counts as handled. */
  private leavePlace(): void {
    this.place.wait();
    this.handled();
    void this.runner.heartbeat();
  }

  /** Sends the message into the thread's session. Stop is honoured until the prompt goes out, and after. */
  private async prompt(): Promise<Ending> {
    const { run, runner, thread, answer } = this;
    const { session } = thread;
    if (run.stoppedAs) return run.stoppedAs;
    if (!thread.workPlace) {
      thread.workPlace = await runner.workPlaceOf(this.message, () => {
        answer.doing = "Making a copy of the code";
      });
      answer.doing = "";
      if (thread.workPlace.copy)
        this.headsBefore = await runner.headsOf(thread.workPlace);
      if (run.stoppedAs) return run.stoppedAs;
    }
    const isFresh = !session.isOpen;
    if (isFresh) await session.open(thread.workPlace);
    run.step("session_open");
    run.session = session;
    const blocks: PromptBlock[] = await runner.promptFor(this.message, {
      asker: this.asker,
      asked: this.asked,
      isFresh,
      accepts: session.accepts,
      workPlace: thread.workPlace,
    });
    const choice = await this.modelChoice(isFresh);
    if (choice) await session.choose(choice);
    // Read where nothing but a move comes between it and the prompt: between turns, or while the files and the prompt
    // were made, the session may have left the mode it is run in. It is moved back, and not run when it cannot be.
    await session.ensureMode();
    if (run.stoppedAs) return run.stoppedAs;
    if (!run.step("prompt_sent").ok)
      throw new Error(`the run cannot send its prompt while ${run.state}`);
    const result = await session.prompt(blocks, this);
    this.usage = usageOf(result, this.lastUsage);
    if (run.stoppedAs) return run.stoppedAs;
    if (result.stopReason === "end_turn") return { result: "done" };
    if (result.stopReason === "cancelled") return { result: "cancelled" };
    return {
      result: "failed",
      why: `the agent stopped: ${result.stopReason}`,
    };
  }

  /** The model the message asks for. A session just opened is put on the one its conversation last asked for. */
  private async modelChoice(isFresh: boolean): Promise<ModelChoice | null> {
    const { runner, message: m } = this;
    const thread =
      isFresh && m.re ? messagesOf(await runner.posts.thread(m.re)) : [];
    const earlier = thread.slice(
      0,
      Math.max(
        0,
        thread.findIndex((x) => x.id === m.id),
      ),
    );
    return choiceIn([...earlier, m], runner.self.principal);
  }

  /**
   * The harness is not signed in: the process that holds no credentials is closed, and its owner signs it in from the
   * board. The thread's conversation is kept: being signed out is not the session being gone.
   */
  private signIn(): Promise<boolean> {
    const { runner, run, thread } = this;
    this.log(
      `${runner.program.name} is not signed in; asking ${runner.owner} to sign it in`,
    );
    run.step("needs_login");
    return thread.session.close().then(() => {
      thread.session.forgetIfBlank();
      return runner.signIn.signIn(run, runner);
    });
  }

  /** Ends the turn for a reason of the runner's own: the session is told to stop, and every open question is closed. */
  private abort(why: string): void {
    const { run, runner } = this;
    if (!runner.stopRun(run, "abort", { by: "runner", why }))
      runner.log(`run ${run.id}: not ended for "${why}": it is ${run.state}`);
  }

  // ---- what the session says while the prompt is being answered (SessionListener) ----

  onMode(mode: SessionMode): void {
    // The turn ends the moment the session leaves the mode it is run in: what it did since may not have been asked.
    const want = this.runner.program.mode;
    if (mode.id === want || this.run.stopping) return;
    this.log(`the agent switched to mode ${mode.id}; ending the turn`);
    this.abort(`the agent switched to mode "${mode.id}"; ${onlyModeRun(want)}`);
  }

  /** Every kind of update is in SESSION_UPDATES: handled here, or ignored there with its reason. */
  onUpdate(u: SessionUpdate): void {
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        // The answer on the board is text: anything else an agent sends as its message is left out.
        if (u.content?.type === "text" && u.content.text)
          this.answer.add(u.content.text, u.messageId);
        break;
      case "tool_call":
      case "tool_call_update":
        this.onStep(u);
        break;
      case "usage_update":
        this.lastUsage = u;
        break;
      case "notice":
        // Something the agent wants its user to know: it goes to the owner's log.
        this.log(
          `the agent says (${clip(u.severity ?? "notice", 16)}): ${clip(u.title ?? "", 300)}`,
        );
        break;
      default:
        if (
          u.sessionUpdate &&
          !SESSION_UPDATES.handled.includes(u.sessionUpdate) &&
          !(u.sessionUpdate in SESSION_UPDATES.ignored)
        )
          this.runner.logUnknownUpdate(u.sessionUpdate);
    }
  }

  /**
   * A tool call, or news of one: each field replaces the earlier value, and one that is absent stays. A call first
   * heard of in an update is a step all the same.
   */
  private onStep(u: SessionUpdate): void {
    const id = u.toolCallId ?? `${this.steps.size}`;
    const was = this.steps.get(id);
    const step: RunStep = {
      title: u.title || !was ? redactLine(toolTitle(u)) : was.title,
      status: STEP_STATUS[u.status ?? ""] ?? was?.status ?? "running",
    };
    this.steps.set(id, step);
    const { doing } = this.answer;
    const isShown = !!was && doing === was.title;
    if (step.status === "running") {
      if (!was || isShown || !doing) this.showStep(step.title);
    } else if (isShown || doing === step.title) {
      this.answer.doing = "";
      this.runner.doing.delete(this.run.id);
    }
  }
  private stepShownAt = 0;

  /** What it is doing now: under the answer while it grows, and in everyone's sidebar. */
  private showStep(title: string): void {
    const { doing } = this.runner;
    this.answer.doing = title;
    doing.delete(this.run.id); // the newest step goes last
    doing.set(this.run.id, title);
    if (Date.now() - this.stepShownAt <= STEP_BEAT_MS) return;
    this.stepShownAt = Date.now();
    void this.runner.heartbeat();
  }

  /** The agent asks for a permission: its owner answers, in person. An agent may ask several things at once. */
  async onPermission(params: PermissionParams): Promise<PermissionOutcome> {
    const { run } = this;
    if (run.stopping) return this.cancelled();
    // The run is `asking` while any question is open.
    if (run.asks === 0 && !run.step("ask_raised").ok)
      return this.refuse(params);
    run.asks += 1;
    run.tell();
    if (run.asks === 1) this.leavePlace();
    const question = await this.askOwner(params);
    if (run.asks === 0) await this.place.resume();
    if (run.stopping) return this.cancelled();
    return question?.choice
      ? { outcome: "selected", optionId: question.choice.optionId }
      : this.refuse(params);
  }

  /** null when the question could not be asked. */
  private async askOwner({
    options,
    toolCall = {},
  }: PermissionParams): Promise<PermissionQuestion | null> {
    const { run, answer } = this;
    const { owner, questions } = this.runner;
    const input = toolCall.rawInput
      ? `\n\n\`\`\`json\n${cardBlock(redactText(JSON.stringify(toolCall.rawInput, null, 2)), 3000).replaceAll("```", "'''")}\n\`\`\``
      : "";
    const words = ["allow", "always", "deny"].filter(
      (w) => chooseOption(options, SPOKEN[w]!).option,
    );
    const or = words.length ? ` (or \`${words.join("`, `")}\`)` : "";
    let asked;
    try {
      await answer.flush();
      asked = await questions.ask(
        run,
        `**Permission needed:** ${redactLine(toolTitle(toolCall))}${input}\n\n${choicesText(options)}\n\nOnly ${owner} can answer. Reply to this message with the number of your choice${or}.`,
        options ?? [],
      );
    } catch (e) {
      this.log(
        `could not ask for permission (${messageOf(e)}); the answer is no`,
      );
    }
    run.asks -= 1;
    if (run.asks === 0) run.step("answer");
    else run.tell();
    if (!asked) return null;
    await questions.close(asked);
    return asked.question;
  }

  /** ACP's answer to every question of a cancelled turn. */
  private cancelled(): PermissionOutcome {
    this.run.cancelSession();
    return { outcome: "cancelled" };
  }

  /** A no is the agent's own choice for it. A question that has none cannot be refused: the turn is stopped instead. */
  private refuse({ options }: PermissionParams): PermissionOutcome {
    const no = rejectOption(options);
    if (no) return { outcome: "selected", optionId: no.optionId };
    this.log(NO_WAY_TO_SAY_NO);
    this.abort(NO_WAY_TO_SAY_NO);
    return this.cancelled();
  }

  // ---- the end ----

  /**
   * The answer is written out a final time, the label says how the run ended, and the feed hears. The run is the
   * runner's until the board has the label: one it refused is owed, and the feed hears when it lands.
   */
  private async end({ result, why }: Ending): Promise<void> {
    const { runner, run } = this;
    const { posts } = runner;
    run.step(run.state === "starting" ? "adapter_error" : "adapter_end");
    // A step that was cut short did not finish.
    if (run.stopping || result === "cancelled")
      for (const step of this.steps.values())
        if (step.status === "running") step.status = "failed";
    let problem = why && redactLine(why);
    const truncated = await this.answer.finish(
      problem,
      (this.thread.workPlace ?? runner.ownPlace).workDir,
    );
    if (truncated) {
      runner.log(`run ${run.id}: the answer could not be written whole`);
      if (result === "done") result = "failed";
      problem ??= truncated;
    }
    const label = LABEL[result];
    const what = `set the label of run ${run.id} to ${label}`;
    const write = () =>
      posts.label(run.id, {
        run: label,
        ...(truncated ? { "run.reason": "truncated" } : {}),
      });
    const isLabelled = await posts.wrote(what, write);
    const finished = () => {
      runner.runs.delete(run.id);
      run.step("finished", { result: label });
    };
    if (isLabelled) finished();
    else run.step("label_failed");
    runner.doing.delete(run.id);
    const report: RunActivity = {
      kind: "run.finished",
      ...this.activity(),
      state: result,
      steps: [...this.steps.values()],
      duration_ms: Date.now() - this.startedAt,
      ...(await this.changes()),
      usage: this.usage,
      error: problem,
    };
    if (isLabelled) await runner.activity(report);
    else
      runner.owed.owe(run.id, {
        what,
        write,
        landed: () => {
          finished();
          return runner.activity(report);
        },
      });
  }

  /** What it committed, in each repository whose head moved: a working tree mid-edit is not reported. */
  private async changes() {
    const { runner, thread } = this;
    try {
      await runner.refreshRepos();
      const place = thread.workPlace ?? runner.ownPlace;
      const after = await runner.headsOf(place);
      const moved = [place.cwd, this.headsBefore, after] as const;
      const [files, lines] = await Promise.all([
        committedFiles(...moved),
        committedLines(...moved),
      ]);
      return { files, ...lines };
    } catch (e) {
      // The feed's line about the run is written all the same.
      runner.log(
        `run ${this.run.id}: could not tell what it changed: ${messageOf(e)}`,
      );
      return { files: [], added: 0, removed: 0 };
    }
  }
}
