// src/composer/run-flow.ts -- "Run on <integration>…" from a channel or a thread, as the composer lives
// it: ONE flow per (integration, workspace, channel, thread), held above the sheet and driven by its
// lifecycle (workflow-run-lifecycle.ts). Plain TypeScript (run-flow.test.ts): the rules of the
// form (fields, input, errors) are run-workflow.ts's; the words are copy.ts's RUN; the
// rendering is chat/RunWorkflow.tsx.
//
//  - the state lives here, not in the sheet: closing it, opening it again, or crossing the
//    breakpoint (the dialog on a wide screen is a drawer on a phone, a different component)
//    cannot lose a run that is on its way or the form that was filled in;
//  - Run is one request at a time: a second tap is refused while it goes;
//  - every run request carries an `Idempotency-Key`. The key is made when the person presses
//    Run and kept while the outcome is UNKNOWN (no answer, a server error), so pressing it
//    again for the same run repeats the same request and the integration answers it
//    with the run the first one started: ONE run. A refusal, a success, or a change of what is to be run makes the next press a new key;
//  - the answer is said once, by `onDone`, whether or not the sheet is still on screen.

import {
  transition,
  type TransitionResult,
} from "@clankerlabs/common/core/lifecycle";
import { statusOf } from "../api/failure.ts";
import type { RunBody, Workflow } from "../api/answers.ts";
import type { Api } from "../api/api.ts";
import {
  buildInput,
  connectNeed,
  errorText,
  fieldsOf,
  workflowKey,
  type ConnectNeed,
} from "./run-workflow.ts";
import {
  workflowRun,
  type WorkflowRunContext,
  type WorkflowRunState,
} from "./workflow-run-lifecycle.ts";

const STALE_MS = 20_000;

/** What the flows call (src/api/api.ts): the person's workflows at an integration, and the start of one. */
type RunFlowsApi = Pick<Api, "workflows" | "startRun">;

/** One flow: the integration it runs on, and where the run is announced. */
interface RunPlace {
  integration: string;
  workspace: string;
  channel: string;
  threadRoot?: string | null;
}

/** What `onDone` is told. */
export interface RunDone {
  kind: "announced" | "started";
  name: string;
}

/** What the sheet reads of a flow. */
export interface RunFlowSnapshot {
  state: WorkflowRunState;
  list: readonly Workflow[] | null;
  /** The apps whose workflows could not be read: the list is shorter than it should be. */
  unread: readonly string[];
  /** The chosen workflow, by its `workflowKey`. */
  picked: string;
  values: Record<string, unknown>;
  error: string | null;
  need: ConnectNeed | null;
  service: string;
  busy: boolean;
}

/** What `submit` answers: the lifecycle's refusal, `invalid` (the form is not complete), or where it stands. */
type SubmitResult =
  | TransitionResult<WorkflowRunState>
  | { ok: false; reason: "invalid" }
  | { ok: true; state: WorkflowRunState };

/** One run flow: a channel's or thread's "Run on <integration>". */
export interface RunFlow {
  subscribe(fn: () => void): () => void;
  snapshot(): RunFlowSnapshot;
  setService(label?: string | null, serviceHost?: string | null): void;
  open(): Promise<TransitionResult<WorkflowRunState>>;
  select(next: string): void;
  setValue(name: string, value: unknown): void;
  submit(): Promise<SubmitResult>;
  close(): TransitionResult<WorkflowRunState>;
}

/** What the flows are made from. */
export interface RunFlowsOptions {
  api: RunFlowsApi;
  onDone?: (done: RunDone) => void;
  newKey?: () => string;
  now?: () => number;
  staleMs?: number;
}

const randomKey = () =>
  `run-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

// Did the request possibly start something? Nothing answered, or the service itself failed.
const outcomeUnknown = (e: unknown): boolean => {
  const status = statusOf(e);
  return !e || status === undefined || status === 0 || status >= 500;
};

/**
 * `api` reads the person's workflows and starts one; `onDone({kind: 'announced' | 'started', name})` says it started.
 */
export function createRunFlows({
  api,
  onDone = () => {},
  newKey = randomKey,
  now = Date.now,
  staleMs = STALE_MS,
}: RunFlowsOptions) {
  const flows = new Map<string, RunFlow>();

  function makeFlow({
    integration,
    workspace,
    channel,
    threadRoot,
  }: RunPlace): RunFlow {
    let state: WorkflowRunState = workflowRun.initial;
    let list: readonly Workflow[] | null = null;
    let unread: readonly string[] = [];
    let picked = "";
    let values: Record<string, unknown> = {};
    let error: string | null = null;
    let need: ConnectNeed | null = null;
    let service = "";
    let host = "";
    let loadingSince = 0;
    let loads = 0; // counts the reads begun: an answer to an earlier one is let go
    let attempt: { signature: string; key: string; unknown: boolean } | null =
      null; // the run that may already be on its way
    let current: RunFlowSnapshot;
    const subscribers = new Set<() => void>();

    const make = (): RunFlowSnapshot => ({
      state,
      list,
      unread,
      picked,
      values,
      error,
      need,
      service,
      busy: state === "submitting" || state === "loading",
    });
    const emit = () => {
      current = make();
      for (const fn of Array.from(subscribers)) fn();
    };
    current = make();

    const move = (event: string, ctx?: WorkflowRunContext) => {
      const r = transition(workflowRun, state, event, ctx);
      if (!r.ok) return r;
      state = r.state;
      return r;
    };
    const workflow = () =>
      (list || []).find((w) => workflowKey(w) === picked) || null;

    async function load() {
      loads += 1;
      const mine = loads;
      loadingSince = now();
      error = null;
      need = null;
      emit();
      try {
        const d = await api.workflows(integration);
        if (mine !== loads || state !== "loading") return;
        list = d.workflows;
        unread = d.unread;
        const first = d.workflows[0];
        if (!workflow()) picked = first ? workflowKey(first) : "";
        move("listed");
      } catch (e) {
        if (mine !== loads || state !== "loading") return;
        const n = connectNeed(e);
        if (n) {
          need = n;
          move("need_connect");
        } else {
          error = errorText(e, service, host);
          move("list_failed");
        }
      }
      emit();
    }

    const flow: RunFlow = {
      subscribe(fn) {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
      snapshot: () => current,
      setService(label, serviceHost) {
        service = label || "";
        host = serviceHost || "";
      },

      /** The sheet opens: read the workflows (not again when they are here, nor while a read is going). */
      async open() {
        const r = move("open", {
          stale: state === "loading" && now() - loadingSince > staleMs,
        });
        if (!r.ok) return r;
        if (r.effects.includes("fetch-list")) await load();
        else emit();
        return r;
      },
      select(next) {
        if (state !== "ready") return;
        picked = next;
        values = {};
        error = null;
        attempt = null;
        emit();
      },
      setValue(name, value) {
        if (state !== "ready") return;
        values = { ...values, [name]: value };
        error = null;
        emit();
      },

      /** Run it. -> the lifecycle's answer: refused while one is going or the sheet is not ready. */
      async submit() {
        const w = workflow();
        if (state !== "ready" || !w)
          return { ok: false, reason: "no-transition" };
        const built = buildInput(fieldsOf(w), values);
        if (built.error) {
          error = built.error;
          move("invalid");
          emit();
          return { ok: false, reason: "invalid" };
        }
        const body: RunBody = {
          app: w.app,
          workflow: w.name,
          input: built.input,
          channel,
          ...(threadRoot ? { threadId: threadRoot } : {}),
        };
        const signature = JSON.stringify(body);
        // The same run as one whose answer never came: the same key. Anything else: a new one.
        if (!attempt || attempt.signature !== signature || !attempt.unknown)
          attempt = { signature, key: newKey(), unknown: false };
        const mine = attempt;
        const r = move("submit");
        if (!r.ok) return r;
        error = null;
        emit();
        try {
          const { posted } = await api.startRun(
            workspace,
            integration,
            body,
            mine.key,
          );
          attempt = null;
          values = {};
          if (!posted) {
            move("run_started");
            emit();
            onDone({ kind: "started", name: w.name });
          } else {
            move("run_announced");
            emit();
            onDone({ kind: "announced", name: w.name });
          }
        } catch (e) {
          const n = connectNeed(e);
          if (n) {
            attempt = null;
            need = n;
            move("need_connect");
          } else {
            // Not knowing whether it started keeps the key: pressing Run again is this request again.
            mine.unknown = outcomeUnknown(e);
            if (!mine.unknown) attempt = null;
            error = errorText(e, service, host);
            move("run_failed");
          }
          emit();
        }
        return { ok: true, state };
      },

      /** The sheet closes: a finished or failed one is forgotten (a run on its way, and a form being filled, are not). */
      close() {
        const r = move("dismiss");
        if (r.ok) {
          list = null;
          values = {};
          error = null;
          need = null;
          attempt = null;
          loads += 1;
          emit();
        }
        return r;
      },
    };
    return flow;
  }

  return {
    /** The flow of a channel or thread: the same one every time it is asked for. */
    flow({
      integration,
      workspace,
      channel,
      threadRoot = null,
    }: RunPlace): RunFlow {
      const key = [integration, workspace, channel, threadRoot || ""].join(
        "\u0000",
      );
      let f = flows.get(key);
      if (!f) {
        f = makeFlow({ integration, workspace, channel, threadRoot });
        flows.set(key, f);
      }
      return f;
    },
  };
}
