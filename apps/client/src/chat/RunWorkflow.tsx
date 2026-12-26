// src/chat/RunWorkflow.tsx -- "Run on <service>…": start one of my
// workflows at a connected service from a board channel (or a thread).  The composer shows the action only when the
// server offers the app-only `clanker-chat` connection (GET /connect); the
// sheet (a dialog on a wide screen, a drawer on a phone) then
//   - sends a person who has not connected (or whose consent no longer allows
//     running) to Settings, under Connected services, where the one card for the service is, and
//   - otherwise lists their workflows, asks for the input the chosen one
//     takes and runs it.  gateway starts it with MY connection and posts the
//     "Started …" message with the run's link on the board, as me, in this
//     channel (or as a reply in this thread); the message arrives through the
//     board's feed like any other, so this only says it started.
// The words are copy.ts's RUN; the rules (fields, input, errors) are
// run-workflow.ts's.  No credential is ever here: gateway holds the connection.

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Play } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@clankerlabs/common/ui';
import { Input } from '@clankerlabs/common/ui';
import { Label } from '@clankerlabs/common/ui';
import { ResponsiveSheet, SheetSubmit, useSheetPage } from '@/components/ui/responsive-sheet.tsx';
import { Textarea } from '@clankerlabs/common/ui';
import type { Api } from '@/api.ts';
import { rowsOf } from '@/connect.ts';
import { RUN } from '@/copy.ts';
import { createOfferCache, type OfferResult } from '@/offer-cache.ts';
import { createRunFlows, runRequest, type RunFlow, type RunFlowSnapshot } from '@/run-flow.ts';
import { fieldsOf, kindOf, offeredBy, type ConnectNeed, type WorkflowField } from '@/run-workflow.ts';
import { useApp } from '@/app/AppContext.tsx';
import { useChat } from './ChatProvider.tsx';

// Whether the server offers the action, asked once per app client (a composer mounts per
// channel and thread; the answer does not change while the app is open). A failed ask is not
// an answer: it is asked again after a moment (src/offer-cache.ts), so one dropped request does
// not hide the action until the page is reloaded.
const offeredRow = (d: unknown) => offeredBy(rowsOf(d));
type Offered = NonNullable<ReturnType<typeof offeredRow>>;
const offers = createOfferCache<Offered>();
export function useOffered(api: Api | null | undefined): Offered | null {
  const [result, setResult] = useState<OfferResult<Offered> | undefined>(() => (api ? offers.peek(api) : undefined));
  useEffect(() => {
    if (!api) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      offers.get(api, () => api.connections().then(offeredRow)).then((r) => {
        if (cancelled) return;
        setResult(r);
        if (r.failed) timer = setTimeout(ask, offers.retryMs + 100);
      });
    };
    ask();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api]);
  return (result && result.offered) || null;
}

// The runs of this app client, held ABOVE any sheet: a run on its way, and the form that was
// filled in, outlive the dialog (wide screen) or drawer (phone) that shows them, and the
// composer too (src/run-flow.ts). What they say, they say once, here.
type RunFlows = ReturnType<typeof createRunFlows>;
const flowsByApi = new WeakMap<Api, RunFlows>();
function flowsOf(api: Api): RunFlows {
  let flows = flowsByApi.get(api);
  if (!flows) {
    flows = createRunFlows({
      api,
      run: (req) => runRequest({ fetch: globalThis.fetch.bind(globalThis), ...req }),
      onDone: ({ kind, name }) => toast(kind === 'started' ? RUN.startedNotPosted(name ?? '') : RUN.started(name ?? '')),
    });
    flowsByApi.set(api, flows);
  }
  return flows;
}

function useFlow(api: Api, workspace: string, channel: string, threadRoot: string | null | undefined, service: string, host: string | null | undefined): [RunFlow, RunFlowSnapshot] {
  const flow = flowsOf(api).flow({ workspace, channel, threadRoot: threadRoot || null });
  flow.setService(service, host);
  const snap = useSyncExternalStore(flow.subscribe, flow.snapshot);
  return [flow, snap];
}

function ConnectPrompt({ need, service, onClose }: { need: ConnectNeed; service: string; onClose: () => void }) {
  const { navigate } = useApp();
  const reconnect = need === 'reconnect';
  return (
    <div className="flex flex-col gap-3" data-testid="run-connect">
      <p className="text-sm font-medium">{reconnect ? RUN.reconnectTitle : RUN.connectTitle(service)}</p>
      <p className="text-sm text-subtle-foreground">{reconnect ? RUN.reconnectBody : RUN.connectBody(service)}</p>
      <Button asChild className="self-start">
        <a
          href="/settings"
          data-testid="run-connect-link"
          onClick={(e) => {
            // In the app: the sheet closes and Settings opens (a modified click keeps its own way).
            if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onClose();
            navigate('/settings');
          }}
        >
          {RUN.connect}
        </a>
      </Button>
    </div>
  );
}

function Field({ field, count, value, onChange }: { field: WorkflowField; count: number; value: unknown; onChange: (v: string | boolean) => void }) {
  const id = `run-field-${field.name}`;
  const kind = kindOf(field, count);
  const text = String(value || '');
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>
        {field.name}
        {field.required ? <span className="text-destructive"> *</span> : null}
      </Label>
      {field.description ? <span className="text-xs text-subtle-foreground">{field.description}</span> : null}
      {kind === 'boolean' ? (
        <input id={id} type="checkbox" className="size-5" checked={value === true || value === 'true'} onChange={(e) => onChange(e.target.checked)} data-testid={id} />
      ) : kind === 'area' ? (
        <Textarea id={id} rows={4} value={text} onChange={(e) => onChange(e.target.value)} data-testid={id} />
      ) : (
        <Input id={id} value={text} onChange={(e) => onChange(e.target.value)} data-testid={id} />
      )}
    </div>
  );
}

interface SheetProps {
  channel: string;
  threadRoot?: string | null;
  service: string;
  host: string | null | undefined;
}

function Body({ channel, threadRoot, service, host, onClose }: SheetProps & { onClose: () => void }) {
  const { api } = useApp();
  // The run is announced on the board named for the workspace in the route: this board's.
  const { boardWorkspace } = useChat();
  const workspace = boardWorkspace ?? '';
  const [flow, snap] = useFlow(api, workspace, channel, threadRoot, service, host);
  // On a phone the sheet is a full-screen page: Cancel and Run are in its header.
  const page = useSheetPage();

  // Opening reads the workflows (once; the form keeps what was typed when this is mounted again).
  useEffect(() => {
    flow.open();
  }, [flow]);
  // The run this sheet watched go has started: it was said once (a toast); the sheet is done. (A
  // sheet opened on a run that finished while it was closed did not watch it: it reads afresh.)
  const watched = useRef(false);
  if (snap.state === 'submitting') watched.current = true;
  useEffect(() => {
    if (watched.current && (snap.state === 'announced' || snap.state === 'started')) {
      watched.current = false;
      onClose();
      flow.close();
    }
  }, [snap.state, flow, onClose]);

  const { state, list, slug, values, error, need } = snap;
  const workflow = (list || []).find((w) => w.slug === slug) || null;
  const fields = fieldsOf(workflow);
  const busy = state === 'submitting';

  const run = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    flow.submit();
  };

  if (state === 'not_connected' && need) return <ConnectPrompt need={need} service={service} onClose={onClose} />;
  if (state === 'idle' || state === 'loading' || list === null) {
    if (state === 'error')
      return (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-destructive" role="alert" data-testid="run-error">{error}</p>
          <Button type="button" variant="outline" className="self-start" onClick={() => flow.open()} data-testid="run-retry">{RUN.retry}</Button>
        </div>
      );
    return <p className="text-sm text-subtle-foreground" data-testid="run-loading">{RUN.loading}</p>;
  }
  if (!list.length)
    return (
      <p className="text-sm text-subtle-foreground" data-testid="run-none">
        {RUN.none}
      </p>
    );
  return (
    <form id="run-form-el" onSubmit={run} className="flex flex-col gap-4" data-testid="run-form">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="run-workflow">{RUN.pick}</Label>
        <select
          id="run-workflow"
          data-testid="run-workflow"
          value={slug}
          disabled={busy}
          onChange={(e) => flow.select(e.target.value)}
          className="h-11 border border-input bg-card px-3 text-base outline-none focus:border-primary md:text-sm"
        >
          {list.map((w) => (
            <option key={w.slug} value={w.slug}>
              {w.name}
            </option>
          ))}
        </select>
        {workflow && workflow.description ? <span className="text-xs text-subtle-foreground" data-testid="run-description">{workflow.description}</span> : null}
      </div>
      {fields.length ? (
        fields.map((f) => <Field key={f.name} field={f} count={fields.length} value={values[f.name]} onChange={(v) => flow.setValue(f.name, v)} />)
      ) : (
        <p className="text-xs text-subtle-foreground">{RUN.noInput}</p>
      )}
      {error ? (
        <p className="border-l-2 border-destructive py-1 pl-3 font-mono text-xs text-destructive" role="alert" data-testid="run-error">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        {page ? null : (
          <Button type="button" variant="ghost" onClick={onClose} data-testid="run-cancel">
            {RUN.cancel}
          </Button>
        )}
        <SheetSubmit form="run-form-el" disabled={busy} testID="run-submit">
          {busy ? RUN.running : RUN.run}
        </SheetSubmit>
      </div>
    </form>
  );
}

/** The sheet itself (the composer's + sheet on a phone opens it too); a form, so a full-screen page on a phone. */
export function RunSheet({ open, onOpenChange, channel, threadRoot, service, host }: SheetProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <ResponsiveSheet form open={open} onOpenChange={onOpenChange} title={RUN.title(service)} description={RUN.intro}>
      <Body channel={channel} threadRoot={threadRoot} service={service} host={host} onClose={() => onOpenChange(false)} />
    </ResponsiveSheet>
  );
}

/** The action beside the composer's other buttons, and its sheet; nothing when the server does not offer it. */
export function RunWorkflow({ channel, threadRoot, testID = 'composer' }: { channel: string; threadRoot?: string | null; testID?: string }) {
  const { api } = useApp();
  const offered = useOffered(api);
  const [open, setOpen] = useState(false);
  if (!offered) return null;
  const service = offered.label;
  const button = (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      data-testid={`${testID}-run-workflow`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => setOpen(true)}
      aria-label={RUN.action(service)}
      title={RUN.action(service)}
      className="size-11 shrink-0"
    >
      <Play className="size-5" />
    </Button>
  );
  return (
    <>
      {button}
      <RunSheet open={open} onOpenChange={setOpen} channel={channel} threadRoot={threadRoot} service={service} host={offered.host} />
    </>
  );
}
