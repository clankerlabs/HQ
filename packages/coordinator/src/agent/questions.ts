// What an agent asks its owner under a run, and waits on: who holds which question, what an answer does to it, and
// how the board is told that it is closed.
import { spawn, type ChildProcess } from "node:child_process";
import type { TransitionResult } from "../../../common/src/core/lifecycle.ts";
import { move } from "../board/move.ts";
import type { BoardMessage } from "../client/wire.ts";
import type { BoardPosts, OwedLabels } from "./board-posts.ts";
import {
  chooseOption,
  type Choice,
  type PermissionOption,
} from "./permission.ts";
import type { Run } from "./run.ts";
import { ANSWER_EVENT, askLifecycle } from "./run-lifecycle.ts";
import { PART_CHARS, clip } from "./text.ts";

/**
 * What a question that is open looks like in the pod's list of processes: the host's pod-sleep.sh looks for this name.
 * A question waits for its owner with no limit of time, so nothing but the owner answers it. It holds none of the
 * runner's places meanwhile (agent/places.ts), and the pod stays awake (`KeepAwake`).
 */
const WAITING = "read hq_waits_for_owner";
/** A reply to a question this runner has not registered yet (its post has not answered) waits this long. */
const EARLY_ANSWER_MS = 5000;

const NOT_AN_ANSWER = {
  permission:
    "That does not answer this question: reply with the number of one of its choices, or with `allow`, `always` or `deny` where it offers them.",
  login:
    "This is a sign-in, not a permission question: hand your agent the code and reply `sent`, or reply `cancel` to call it off.",
};
const NOT_ONE_CHOICE =
  "This question has more than one choice of that kind, and they differ in what they allow: reply with the number of the one you mean.";

/** Something asked of the owner: a permission, or a sign-in. */
export interface OwnerQuestion {
  readonly kind: "permission" | "login";
  readonly run: Run;
  readonly state: string;
  /** What the owner said: a word of the board's answers (allow, allow_session, deny, cancel, sent), or `#n`. */
  answer(said: string): TransitionResult;
  /** The runner stops, and nobody answers it now. */
  end(): void;
}

type AskEvent = (typeof askLifecycle)["events"][number];

/** A permission question (agent/run-lifecycle.ts askLifecycle). */
export class PermissionQuestion implements OwnerQuestion {
  readonly kind = "permission";
  readonly run: Run;
  readonly options: readonly PermissionOption[];
  state: (typeof askLifecycle)["initial"] = askLifecycle.initial;
  /** The word the board keeps of its answer; `expired` when the runner ended first. */
  word = "expired";
  /** The choice the answer names. */
  choice: Choice | null = null;
  /** Ends when the question is decided. */
  readonly decided: Promise<void>;
  private decide!: () => void;

  constructor(run: Run, options: readonly PermissionOption[]) {
    this.run = run;
    this.options = options;
    this.decided = new Promise((resolve) => (this.decide = resolve));
  }

  step(event: AskEvent): TransitionResult {
    return move(askLifecycle, this, event);
  }

  answer(said: string, choice: Choice | null = null): TransitionResult {
    const r = this.step((ANSWER_EVENT[said] ?? said) as AskEvent);
    if (r.ok) {
      this.word = said;
      this.choice = choice;
      this.decide();
    }
    return r;
  }

  end(): void {
    if (this.step("runner_restart").ok) this.decide();
  }
}

/**
 * Shows the host that a question is open, so that a pod that sleeps when idle does not end the run that waits: a shell
 * that reads from this process and is never written to, for as long as at least one question is open. It ends with
 * this process, however that ends, because what it reads from is then closed.
 */
class KeepAwake {
  child: ChildProcess | null = null;
  private open = 0;
  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void) {
    this.log = log;
  }

  async during(work: Promise<void>): Promise<void> {
    if (++this.open === 1) this.child = this.start();
    try {
      await work;
    } finally {
      if (--this.open === 0) {
        this.child?.stdin?.end();
        this.child = null;
      }
    }
  }

  private start(): ChildProcess {
    const child = spawn("sh", ["-c", WAITING], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", (e) =>
      this.log(
        `could not show the host that a question waits (${e.message}): a pod that sleeps when idle may stop before it is answered`,
      ),
    );
    child.stdin.on("error", () => {});
    child.unref();
    return child;
  }
}

/** A question that was decided, and its message. */
export interface Asked {
  id: string;
  question: PermissionQuestion;
}

interface EarlyAnswers {
  answers: { said: string; message: BoardMessage }[];
  timer: NodeJS.Timeout;
}

export class Questions {
  readonly keepAwake: KeepAwake;
  /** The asking message's id -> the question. */
  private readonly open = new Map<string, OwnerQuestion>();
  /** Answers to a message that is no question yet: its post may not have answered. */
  private readonly early = new Map<string, EarlyAnswers>();
  /** How many questions are being posted now. */
  private posting = 0;
  private asked = 0;
  private readonly posts: BoardPosts;
  private readonly owed: OwedLabels;
  private readonly log: (line: string) => void;

  constructor(
    posts: BoardPosts,
    owed: OwedLabels,
    log: (line: string) => void,
  ) {
    this.posts = posts;
    this.owed = owed;
    this.log = log;
    this.keepAwake = new KeepAwake(log);
  }

  get(askId: string): OwnerQuestion | null {
    return this.open.get(askId) ?? null;
  }

  /**
   * Posts a question. While the post has not answered, a reply to the question it makes cannot be told from one to a
   * dead question: such a reply is kept, and given to the question here.
   */
  async post(
    question: OwnerQuestion,
    body: Parameters<BoardPosts["post"]>[0],
  ): Promise<string> {
    this.posting += 1;
    try {
      const id = await this.posts.post(body);
      this.open.set(id, question);
      return id;
    } finally {
      this.posting -= 1;
    }
  }

  /** Gives a question that is on the board the answers that came before it was known. */
  async catchUp(askId: string): Promise<void> {
    const early = this.early.get(askId);
    if (!early) return;
    clearTimeout(early.timer);
    this.early.delete(askId);
    for (const { said, message } of early.answers)
      await this.answer(askId, said, message);
  }

  /** A question is off the board's hands: nothing said to it is an answer any more. */
  forget(askId: string): void {
    this.open.delete(askId);
  }

  /**
   * Keeps an answer to a message that may be a question being posted right now; `late` is called when it turns out to
   * be none. False when no question is being posted.
   */
  keepEarly(
    askId: string,
    said: string,
    message: BoardMessage,
    late: () => void,
  ): boolean {
    if (!this.posting) return false;
    const early = this.early.get(askId);
    clearTimeout(early?.timer);
    const answers = [...(early?.answers ?? []), { said, message }];
    const timer = setTimeout(() => {
      this.early.delete(askId);
      late();
    }, EARLY_ANSWER_MS);
    timer.unref();
    this.early.set(askId, { answers, timer });
    return true;
  }

  /** What the owner said to a question: its lifecycle decides what that does. One that answers nothing is told so. */
  async answer(
    askId: string,
    said: string,
    message: BoardMessage,
  ): Promise<void> {
    const question = this.open.get(askId);
    if (!question) return;
    const refuse = async (text: string, why: string) => {
      this.log(
        `${question.kind} ${askId}: "${said}" refused in ${question.state} (${why})`,
      );
      await this.posts.wrote(`refuse "${said}" to ${askId}`, () =>
        this.posts.post({
          re: askId,
          text,
          id: this.posts.key("refused", message.id),
        }),
      );
    };
    let r: TransitionResult;
    // A permission question is answered by naming ONE of the choices the agent offered, or called off.
    if (
      question instanceof PermissionQuestion &&
      said !== "sent" &&
      said !== "cancel"
    ) {
      const { answer, option, ambiguous } = chooseOption(
        question.options,
        said,
      );
      if (ambiguous)
        return refuse(NOT_ONE_CHOICE, "more than one choice of that kind");
      if (!answer) return refuse(NOT_AN_ANSWER.permission, "no such choice");
      r = question.answer(answer, option);
    } else r = question.answer(said);
    if (!r.ok) return refuse(NOT_AN_ANSWER[question.kind], r.reason);
    question.run.tell();
  }

  /** Closes the open questions of a run that is being stopped: the agent's request behind each is answered now. */
  cancelOf(run: Run): void {
    for (const question of this.open.values())
      if (question.run === run) question.answer("cancel");
    run.tell();
  }

  /** Asks the owner to pick one of the choices under a run, and waits for as long as that takes. */
  async ask(
    run: Run,
    text: string,
    options: readonly PermissionOption[],
  ): Promise<Asked> {
    const question = new PermissionQuestion(run, options);
    const id = await this.post(question, {
      re: run.id,
      text: clip(text, PART_CHARS),
      labels: { ask: "permission" },
      id: this.posts.key("ask", run.id, ++this.asked),
    });
    await this.catchUp(id);
    // Stopped while it was being posted: nobody waits for an answer any more.
    if (run.stopping) question.answer("cancel");
    await this.keepAwake.during(question.decided);
    this.forget(id);
    return { id, question };
  }

  /**
   * Writes on a question how it ended. It is closed once its label is on the board; a label the board refused is
   * tried again on the heartbeat tick, never left for the next start to call expired.
   */
  async close({ id, question }: Asked): Promise<void> {
    const { word, choice } = question;
    const what = `label the question ${id}`;
    const write = () =>
      this.posts.label(id, {
        answer: word,
        ...(choice ? { "answer.option": String(choice.n) } : {}),
      });
    const landed = () => void question.step("labelled");
    if (await this.posts.wrote(what, write)) landed();
    else if (question.step("label_failed").ok)
      this.owed.owe(id, { what, write, landed });
  }

  /** The runner stops: a question nobody will answer now is a no, a sign-in nobody finishes is off. */
  stop(): void {
    for (const question of [...this.open.values()]) question.end();
    for (const { timer } of this.early.values()) clearTimeout(timer);
    this.early.clear();
  }
}
