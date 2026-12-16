// src/run-flow.ts -- "Run on <service>…" from a channel or a thread, as the composer lives
// it: ONE flow per (workspace, channel, thread), held above the sheet and driven by its
// machine (workflow-run.machine.ts). Plain TypeScript (run-flow.test.ts): the rules of the
// form (fields, input, errors) are run-workflow.ts's; the words are copy.ts's RUN; the
// rendering is chat/RunWorkflow.tsx.
//
//  - the state lives here, not in the sheet: closing it, opening it again, or crossing the
//    breakpoint (the dialog on a wide screen is a drawer on a phone, a different component)
//    cannot lose a run that is on its way or the form that was filled in;
//  - Run is one request at a time: a second tap is refused while it goes;
//  - every run request carries an `Idempotency-Key`. The key is made when the person presses
//    Run and kept while the outcome is UNKNOWN (no answer, a server error), so pressing it
//    again for the same run repeats the same request and a service that honours the key
//    (gateway's `src/workflows.js`: a repeat within ten minutes answers the first run) starts
//    ONE run. A refusal, a success, or a change of what is to be run makes the next press a new key;
//  - the answer is said once, by `onDone`, whether or not the sheet is still on screen.

import { ApiError, type ChatWorkflow, type FetchLike } from './api.ts';
import { step, type StepResult } from '@clankerlabs/common/core/machine';
import { buildInput, connectNeed, errorText, fieldsOf, type ConnectNeed } from './run-workflow.ts';
import { workflowRun, type WorkflowRunContext, type WorkflowRunState } from './workflow-run.machine.ts';

const enc = encodeURIComponent;
const STALE_MS = 20_000;

/** The body of a run request. */
export interface RunBody {
  channel: string;
  threadId?: string;
  input?: Record<string, unknown>;
  name?: string;
  workspace?: string;
}

/** A run request: the workflow of `slug`, with the key that makes a repeat the same request. */
export interface RunRequest {
  workspace: string;
  slug: string;
  body: RunBody;
  key?: string;
}

/** What the service answers a run: `posted` is false when the channel could not be told. */
export interface RunResult {
  runId?: string;
  url?: string;
  posted?: boolean;
}

/** The read of the person's workflows (src/api.ts `chatWorkflows`). */
interface RunFlowsApi {
  chatWorkflows(workspace: string): Promise<{ workflows?: readonly ChatWorkflow[] } | null | undefined>;
}

/** What `onDone` is told. */
export interface RunDone {
  kind: 'announced' | 'started';
  name?: string;
}

/** What the sheet reads of a flow. */
export interface RunFlowSnapshot {
  state: WorkflowRunState;
  list: readonly ChatWorkflow[] | null;
  slug: string;
  values: Record<string, unknown>;
  error: string | null;
  need: ConnectNeed | null;
  service: string;
  busy: boolean;
}

/** What `submit` answers: the machine's refusal, `invalid` (the form is not complete), or where it stands. */
type SubmitResult = StepResult<WorkflowRunState> | { ok: false; reason: 'invalid' } | { ok: true; state: WorkflowRunState };

/** One run flow: a channel's or thread's "Run on <service>". */
export interface RunFlow {
  subscribe(fn: () => void): () => void;
  snapshot(): RunFlowSnapshot;
  setService(label?: string | null, serviceHost?: string | null): void;
  open(): Promise<StepResult<WorkflowRunState>>;
  select(next: string): void;
  setValue(name: string, value: unknown): void;
  submit(): Promise<SubmitResult>;
  close(): StepResult<WorkflowRunState>;
}

/** What the flows are made from. */
export interface RunFlowsOptions {
  api: RunFlowsApi;
  run: (request: RunRequest) => Promise<RunResult | null>;
  onDone?: (done: RunDone) => void;
  newKey?: () => string;
  now?: () => number;
  staleMs?: number;
}

/** A parsed answer body read as a plain record, or null. */
const recordOf = (x: unknown): Record<string, unknown> | null => (typeof x === 'object' && x !== null ? Object.fromEntries(Object.entries(x)) : null);

/** The body of a run request: what api.ts `runChatWorkflow` sends, written the same way. */
function runBody({ channel, threadId, input, name, workspace }: RunBody): RunBody {
  return {
    channel,
    ...(threadId ? { threadId } : {}),
    ...(input && Object.keys(input).length ? { input } : {}),
    ...(name ? { name } : {}),
    ...(workspace ? { workspace } : {}),
  };
}

/**
 * The run request, with its idempotency key. -> {runId, url, posted}, or an ApiError the way
 * api.ts gives one (the answer's envelope, or status 0 when nothing answered).
 */
export async function runRequest({ fetch: doFetch, workspace, slug, body, key }: { fetch: FetchLike; workspace: string; slug: string; body: RunBody; key?: string }): Promise<RunResult | null> {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
  if (key) headers['idempotency-key'] = key;
  let res: Response;
  try {
    res = await doFetch(`/w/${enc(workspace)}/connect/clanker-chat/workflows/${enc(slug)}/run`, { method: 'POST', headers, credentials: 'same-origin', body: JSON.stringify(body) });
  } catch (e) {
    throw new ApiError(0, 'offline', typeof e === 'object' && e !== null && 'message' in e ? e.message : undefined);
  }
  let data: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  // The answer's body is taken as the shape the route is known to answer (a boundary).
  if (res.ok) return data as RunResult | null;
  const body_ = recordOf(data);
  const env = body_ && typeof body_.error === 'object' && body_.error ? recordOf(body_.error) : null;
  const code = env ? env.code : body_ && body_.code;
  const detail = env ? env.message : body_ && (body_.detail || (typeof body_.error === 'string' ? body_.error : null));
  throw new ApiError(res.status, code, detail || `the server answered HTTP ${res.status}`);
}

const randomKey = () => `run-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

// Did the request possibly start something? Nothing answered, or the service itself failed.
const outcomeUnknown = (e: unknown): boolean => {
  const status = typeof e === 'object' && e !== null && 'status' in e ? e.status : undefined;
  return !e || typeof status !== 'number' || !Number.isInteger(status) || status === 0 || status >= 500;
};

/**
 * `api.chatWorkflows(workspace)` reads the person's workflows; `run({workspace, slug, body, key})`
 * starts one; `onDone({kind: 'announced' | 'started', name})` says it started.
 */
export function createRunFlows({ api, run, onDone = () => {}, newKey = randomKey, now = Date.now, staleMs = STALE_MS }: RunFlowsOptions) {
  const flows = new Map<string, RunFlow>();

  function makeFlow({ workspace, channel, threadRoot }: { workspace: string; channel: string; threadRoot: string | null }): RunFlow {
    let state: WorkflowRunState = workflowRun.initial;
    let list: readonly ChatWorkflow[] | null = null;
    let slug = '';
    let values: Record<string, unknown> = {};
    let error: string | null = null;
    let need: ConnectNeed | null = null;
    let service = '';
    let host = '';
    let loadingSince = 0;
    let loads = 0; // counts the reads begun: an answer to an earlier one is let go
    let attempt: { signature: string; key: string; unknown: boolean } | null = null; // the run that may already be on its way
    let current: RunFlowSnapshot;
    const subscribers = new Set<() => void>();

    const make = (): RunFlowSnapshot => ({ state, list, slug, values, error, need, service, busy: state === 'submitting' || state === 'loading' });
    const emit = () => {
      current = make();
      for (const fn of Array.from(subscribers)) fn();
    };
    current = make();

    const move = (event: string, ctx?: WorkflowRunContext) => {
      const r = step(workflowRun, state, event, ctx);
      if (!r.ok) return r;
      state = r.state;
      return r;
    };
    const workflow = () => (list || []).find((w) => w.slug === slug) || null;

    async function load() {
      loads += 1;
      const mine = loads;
      loadingSince = now();
      error = null;
      need = null;
      emit();
      try {
        const d = await api.chatWorkflows(workspace);
        if (mine !== loads || state !== 'loading') return;
        const found = d ? d.workflows : undefined;
        const items: readonly ChatWorkflow[] = Array.isArray(found) ? found : [];
        list = items;
        const first = items[0];
        if (!items.some((w) => w.slug === slug)) slug = first ? first.slug : '';
        move('listed');
      } catch (e) {
        if (mine !== loads || state !== 'loading') return;
        const n = connectNeed(e);
        if (n) {
          need = n;
          move('need_connect');
        } else {
          error = errorText(e, service, host);
          move('list_failed');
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
        service = label || '';
        host = serviceHost || '';
      },

      /** The sheet opens: read the workflows (not again when they are here, nor while a read is going). */
      async open() {
        const r = move('open', { stale: state === 'loading' && now() - loadingSince > staleMs });
        if (!r.ok) return r;
        if (r.effects.includes('fetch-list')) await load();
        else emit();
        return r;
      },
      select(next) {
        if (state !== 'ready') return;
        slug = next;
        values = {};
        error = null;
        attempt = null;
        emit();
      },
      setValue(name, value) {
        if (state !== 'ready') return;
        values = { ...values, [name]: value };
        error = null;
        emit();
      },

      /** Run it. -> the machine's answer: refused while one is going or the sheet is not ready. */
      async submit() {
        const w = workflow();
        if (state !== 'ready' || !w) return { ok: false, reason: 'no-transition' };
        const built = buildInput(fieldsOf(w), values);
        if (built.error) {
          error = built.error;
          move('invalid');
          emit();
          return { ok: false, reason: 'invalid' };
        }
        const body = runBody({ channel, threadId: threadRoot || undefined, input: built.input, name: w.name });
        const signature = JSON.stringify([w.slug, body]);
        // The same run as one whose answer never came: the same key. Anything else: a new one.
        if (!attempt || attempt.signature !== signature || !attempt.unknown) attempt = { signature, key: newKey(), unknown: false };
        const mine = attempt;
        const r = move('submit');
        if (!r.ok) return r;
        error = null;
        emit();
        try {
          const out = await run({ workspace, slug: w.slug, body, key: mine.key });
          attempt = null;
          values = {};
          if (out && out.posted === false) {
            move('run_started');
            emit();
            onDone({ kind: 'started', name: w.name });
          } else {
            move('run_announced');
            emit();
            onDone({ kind: 'announced', name: w.name });
          }
        } catch (e) {
          const n = connectNeed(e);
          if (n) {
            attempt = null;
            need = n;
            move('need_connect');
          } else {
            // Not knowing whether it started keeps the key: pressing Run again is this request again.
            mine.unknown = outcomeUnknown(e);
            if (!mine.unknown) attempt = null;
            error = errorText(e, service, host);
            move('run_failed');
          }
          emit();
        }
        return { ok: true, state };
      },

      /** The sheet closes: a finished or failed one is forgotten (a run on its way, and a form being filled, are not). */
      close() {
        const r = move('dismiss');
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
    flow({ workspace, channel, threadRoot = null }: { workspace: string; channel: string; threadRoot?: string | null }): RunFlow {
      const key = `${workspace}\u0000${channel}\u0000${threadRoot || ''}`;
      let f = flows.get(key);
      if (!f) {
        f = makeFlow({ workspace, channel, threadRoot });
        flows.set(key, f);
      }
      return f;
    },
  };
}

;
