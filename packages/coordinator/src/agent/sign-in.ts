// Signing the harness in from the board: its login CLI's URL becomes a message under the run that needs it, for the
// agent's owner. A code the page shows them is a secret and does not go on the board: they hand it to the gateway
// (`hq agent secret`, or the app), which this process reads once. One login CLI at a time, and each run that needs
// one waits its turn and signs in for ITSELF: a run that is stopped while it signs in drops its own sign-in, never
// another run's.
import { messageOf } from "../client/errors.ts";
import type { Answer } from "../client/wire.ts";
import { sleep, type BoardPosts } from "./board-posts.ts";
import {
  runLogin,
  signedIn,
  type CardPrompt,
  type LoginSpec,
} from "./login.ts";
import type { Questions } from "./questions.ts";
import type { Run } from "./run.ts";
import { SignInCard } from "./sign-in-card.ts";
import { redactLine } from "./text.ts";

const CODE_TRIES = 4;

/** What the heartbeat says of the harness's sign-in; `unknown`: its CLI cannot say. */
type SignedIn = "ok" | "needed" | "signing-in" | "unknown";

function howTo({ userCode, needsSecret }: CardPrompt): string {
  if (needsSecret)
    return "Open the page and approve. It shows you a code: hand it to your agent in the app, or with `hq agent secret <this message's id>` (it reads the code from its input). It goes to your pod and is not kept. Do not write it here.";
  return userCode
    ? `Open the page and enter the code \`${userCode}\`. The agent carries on when you approve.`
    : "Open the page and approve. The agent carries on when you do.";
}

/** The board of a run: where its sign-in card is posted. */
export interface SignInBoard {
  readonly posts: BoardPosts;
  readonly questions: Questions;
}

export interface SignInHost {
  readonly owner: string;
  /** Where the login CLI runs, and with what. */
  readonly workDir: string;
  childEnv(): NodeJS.ProcessEnv;
  /** A call about this agent to the gateway. */
  agentCall<T>(method: string, route: string): Promise<Answer<T>>;
  log(line: string): void;
}

export class SignIn {
  state: SignedIn = "unknown";
  readonly spec: LoginSpec;
  private readonly host: SignInHost;
  /** `state` changed. */
  private readonly changed: () => void;
  private line: Promise<unknown> = Promise.resolve();

  constructor(spec: LoginSpec, host: SignInHost, changed: () => void) {
    this.spec = spec;
    this.host = host;
    this.changed = changed;
  }

  private ask(): Promise<boolean | null> {
    return signedIn(this.spec, {
      env: this.host.childEnv(),
      cwd: this.host.workDir,
    });
  }

  /** Reads whether the harness is signed in. */
  async check(): Promise<void> {
    const signed = await this.ask();
    this.state = signed === null ? "unknown" : signed ? "ok" : "needed";
  }

  /** Signs the harness in for a run. -> whether it is */
  signIn(run: Run, board: SignInBoard): Promise<boolean> {
    const stopped = new Promise<void>((resolve) =>
      run.halt.signal.addEventListener("abort", () => resolve(), {
        once: true,
      }),
    );
    const before = this.line;
    const mine = (async () => {
      if (!run.stopping) await Promise.race([before, stopped]);
      if (run.stopping) return false;
      // A sign-in that finished while this one waited signed this one in.
      if (this.state === "ok" && (await this.ask()) !== false) return true;
      return !run.stopping && (await this.withCard(run, board));
    })();
    // The next in line waits for this one and for those before it.
    this.line = Promise.allSettled([before, mine]);
    return mine;
  }

  private async withCard(run: Run, board: SignInBoard): Promise<boolean> {
    this.state = "signing-in";
    this.changed();
    const card = new SignInCard(
      run,
      (asking) => this.readCode(asking, board),
      this.host.log,
    );
    run.signInCard = card;
    run.tell();
    let ok = false;
    try {
      const { ok: approved, detail } = await this.runCli(run, card, board);
      ok = approved && (await this.ask()) !== false;
      await this.closeCard(card, board, ok, detail);
      return ok;
    } finally {
      // Whatever happened, the harness is signed in or it is not: never `signing in` for good.
      this.state = ok ? "ok" : "needed";
      run.signInCard = null;
      run.tell();
      this.changed();
    }
  }

  private async runCli(run: Run, card: SignInCard, board: SignInBoard) {
    try {
      return await runLogin(this.spec, {
        env: this.host.childEnv(),
        cwd: this.host.workDir,
        signal: run.halt.signal,
        log: this.host.log,
        onPrompt: (prompt) => this.postCard(card, board, prompt),
        readSecret: () => card.waitForCode(),
      });
    } catch (e) {
      return {
        ok: false,
        detail: `the sign-in could not run: ${messageOf(e)}`,
      };
    }
  }

  private async postCard(
    card: SignInCard,
    { posts, questions }: SignInBoard,
    prompt: CardPrompt,
  ): Promise<void> {
    const { owner } = this.host;
    card.text = `**${this.spec.title}**\n\n${prompt.url}\n\n${howTo(prompt)}\n\nOnly ${owner} can do this. Reply to this message with \`cancel\` to call it off.`;
    card.id = await questions.post(card, {
      re: card.run.id,
      text: card.text,
      labels: {
        ask: "login",
        "login.provider": this.spec.provider,
        ...(prompt.needsSecret ? { "login.secret": "wanted" } : {}),
      },
      id: posts.key("login", card.run.id),
    });
    card.step("prompt_posted");
    await questions.catchUp(card.id);
  }

  private async closeCard(
    card: SignInCard,
    { posts, questions }: SignInBoard,
    ok: boolean,
    detail: string,
  ): Promise<void> {
    const { id, text } = card;
    if (!id) return;
    const { agentCall } = this.host;
    questions.forget(id);
    // The code is not needed any more: the gateway forgets it.
    agentCall("DELETE", `/login/${encodeURIComponent(id)}`).catch(() => {});
    card.step(ok ? "cli_done" : "cli_failed");
    const end = ok ? "Signed in." : redactLine(detail || "Not signed in.");
    await posts.wrote(`edit the sign-in card ${id}`, () =>
      posts.edit(id, `${text}\n\n**${end}**`),
    );
    await posts.wrote(`label the sign-in card ${id}`, () =>
      posts.label(id, { answer: ok ? "done" : "failed" }),
    );
  }

  /**
   * What the owner handed the gateway for a card: asked again while it is not there yet or the answer is lost (the
   * gateway keeps it for a short while after the first read).
   */
  private async readCode(
    { id }: SignInCard,
    { posts }: SignInBoard,
  ): Promise<string | null> {
    const { agentCall } = this.host;
    for (let i = 1; id && i <= CODE_TRIES; i++) {
      const r = await agentCall<{ secret?: string } | null>(
        "GET",
        `/login/${encodeURIComponent(id)}`,
      ).catch(() => null);
      if (r?.ok && r.data?.secret) return r.data.secret;
      if (r && r.status !== 404 && r.status < 500) break;
      await sleep(posts.retryMs * i);
    }
    return null;
  }
}
