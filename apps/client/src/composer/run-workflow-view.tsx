// src/composer/run-workflow-view.tsx -- "Run on <integration>…": start one of my
// workflows at an integration from a board channel (or a thread).  The composer shows the action only when
// the team has an integration (GET /connect); with more than one, the sheet asks where first. The
// sheet (a dialog on a wide screen, a drawer on a phone) then
//   - sends a person who has not connected (or whose consent no longer allows
//     running) to Settings, under Apps, where its one card is, and
//   - otherwise lists their workflows, asks for the input the chosen one
//     takes and runs it.  gateway starts it with MY connection and posts the
//     "Started …" message on the board, as me, in this
//     channel (or as a reply in this thread); the message arrives through the
//     board's feed like any other, so this only says it started. How the run goes is in Work.
// The words are copy.ts's RUN; the rules (fields, input, errors) are
// run-workflow.ts's.  No credential is ever here: gateway holds the connection.

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { Play } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@clankerlabs/common/ui";
import { Input } from "@clankerlabs/common/ui";
import { Label } from "@clankerlabs/common/ui";
import {
  ResponsiveSheet,
  SheetSubmit,
  useSheetPage,
} from "@/app/responsive-sheet.tsx";
import { Textarea } from "@clankerlabs/common/ui";
import type { Api } from "@/api/api.ts";
import { rowsOf, type Row } from "@/connectors/connect.ts";
import { RUN, RUNS } from "@/copy/index.ts";
import { youPath } from "@/app/places.ts";
import { createOfferCache, type OfferResult } from "@/api/offer-cache.ts";
import {
  createRunFlows,
  type RunFlow,
  type RunFlowSnapshot,
} from "@/composer/run-flow.ts";
import {
  fieldsOf,
  integrationsOf,
  kindOf,
  workflowKey,
  type ConnectNeed,
  type WorkflowField,
} from "@/composer/run-workflow.ts";
import { useApp } from "@/app/app-context.tsx";
import { useChat } from "../chat/chat-provider.tsx";

// The team's integrations, asked for once per app client (a composer mounts per
// channel and thread; the answer does not change while the app is open). A failed ask is not
// an answer: it is asked again after a moment (src/api/offer-cache.ts), so one dropped request does
// not hide the action until the page is reloaded.
export type Offered = readonly [Row, ...Row[]];
const offeredRows = (d: unknown): Offered | null => {
  const [first, ...rest] = integrationsOf(rowsOf(d));
  return first ? [first, ...rest] : null;
};
const offers = createOfferCache<Offered>();
/** The integrations a workflow may be run on; null when the team has none (or it is not known yet). */
export function useOffered(api: Api | null | undefined): Offered | null {
  const [result, setResult] = useState<OfferResult<Offered> | undefined>(() =>
    api ? offers.peek(api) : undefined,
  );
  useEffect(() => {
    if (!api) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      offers
        .get(api, () => api.connections().then(offeredRows))
        .then((r) => {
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
// composer too (src/composer/run-flow.ts). What they say, they say once, here.
type RunFlows = ReturnType<typeof createRunFlows>;
const flowsByApi = new WeakMap<Api, RunFlows>();
function flowsOf(api: Api): RunFlows {
  let flows = flowsByApi.get(api);
  if (!flows) {
    flows = createRunFlows({
      api,
      onDone: ({ kind, name }) =>
        toast(
          kind === "started" ? RUN.startedNotPosted(name) : RUN.started(name),
        ),
    });
    flowsByApi.set(api, flows);
  }
  return flows;
}

function useFlow(
  api: Api,
  at: Row,
  workspace: string,
  channel: string,
  threadRoot: string | null | undefined,
): [RunFlow, RunFlowSnapshot] {
  const flow = flowsOf(api).flow({
    integration: at.name,
    workspace,
    channel,
    threadRoot: threadRoot || null,
  });
  flow.setService(at.label, at.host);
  const snap = useSyncExternalStore(flow.subscribe, flow.snapshot);
  return [flow, snap];
}

function ConnectPrompt({
  need,
  service,
  onClose,
}: {
  need: ConnectNeed;
  service: string;
  onClose: () => void;
}) {
  const { navigate } = useApp();
  const reconnect = need === "reconnect";
  return (
    <div className="flex flex-col gap-3" data-testid="run-connect">
      <p className="text-sm font-medium">
        {reconnect ? RUN.reconnectTitle : RUN.connectTitle}
      </p>
      <p className="text-sm text-subtle-foreground">
        {reconnect ? RUN.reconnectBody : RUN.connectBody}
      </p>
      <Button asChild className="self-start">
        <a
          href={youPath("connectors")}
          data-testid="run-connect-link"
          onClick={(e) => {
            // In the app: the sheet closes and Settings opens (a modified click keeps its own way).
            if (
              e.defaultPrevented ||
              e.button ||
              e.metaKey ||
              e.ctrlKey ||
              e.shiftKey ||
              e.altKey
            )
              return;
            e.preventDefault();
            onClose();
            navigate(youPath("connectors"));
          }}
        >
          {RUN.connect}
        </a>
      </Button>
    </div>
  );
}

function Field({
  field,
  count,
  value,
  onChange,
}: {
  field: WorkflowField;
  count: number;
  value: unknown;
  onChange: (v: string | boolean) => void;
}) {
  const id = `run-field-${field.name}`;
  const kind = kindOf(field, count);
  const text = String(value || "");
  const name = (
    <>
      {field.name}
      {field.required ? <span className="text-destructive"> *</span> : null}
    </>
  );
  const about = field.description ? (
    <span className="text-xs text-subtle-foreground">{field.description}</span>
  ) : null;
  // The words are part of what a finger hits: the box alone is too small.
  if (kind === "boolean")
    return (
      <div className="flex flex-col">
        <Label className="flex min-h-11 items-center gap-3">
          <input
            id={id}
            type="checkbox"
            className="size-5"
            checked={value === true || value === "true"}
            onChange={(e) => onChange(e.target.checked)}
            data-testid={id}
          />
          <span>{name}</span>
        </Label>
        {about}
      </div>
    );
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{name}</Label>
      {about}
      {kind === "area" ? (
        <Textarea
          id={id}
          rows={4}
          value={text}
          onChange={(e) => onChange(e.target.value)}
          data-testid={id}
        />
      ) : (
        <Input
          id={id}
          value={text}
          onChange={(e) => onChange(e.target.value)}
          data-testid={id}
        />
      )}
    </div>
  );
}

const SELECT =
  "h-11 rounded-(--radius-control) border border-input bg-card px-3 text-base outline-none focus:border-primary md:text-sm";

interface SheetProps {
  channel: string;
  threadRoot?: string | null;
  offered: Offered;
}

function Body({
  channel,
  threadRoot,
  at,
  onClose,
}: Omit<SheetProps, "offered"> & { at: Row; onClose: () => void }) {
  const { api } = useApp();
  // The run is announced on the board named for the workspace in the route: this board's.
  const { boardWorkspace } = useChat();
  const workspace = boardWorkspace ?? "";
  const [flow, snap] = useFlow(api, at, workspace, channel, threadRoot);
  // On a phone the sheet is a full-screen page: Cancel and Run are in its header.
  const page = useSheetPage();

  // Opening reads the workflows (once; the form keeps what was typed when this is mounted again).
  useEffect(() => {
    flow.open();
  }, [flow]);
  // The run this sheet watched go has started: it was said once (a toast); the sheet is done. (A
  // sheet opened on a run that finished while it was closed did not watch it: it reads afresh.)
  const watched = useRef(false);
  if (snap.state === "submitting") watched.current = true;
  useEffect(() => {
    if (
      watched.current &&
      (snap.state === "announced" || snap.state === "started")
    ) {
      watched.current = false;
      onClose();
      flow.close();
    }
  }, [snap.state, flow, onClose]);

  const { state, list, unread, picked, values, error, need } = snap;
  const workflow = (list || []).find((w) => workflowKey(w) === picked) || null;
  const fields = fieldsOf(workflow);
  const busy = state === "submitting";
  const apps = new Set((list || []).map((w) => w.app)).size;

  const run = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    flow.submit();
  };

  if (state === "not_connected" && need)
    return <ConnectPrompt need={need} service={at.label} onClose={onClose} />;
  if (state === "idle" || state === "loading" || list === null) {
    if (state === "error")
      return (
        <div className="flex flex-col gap-3">
          <p
            className="text-sm text-destructive"
            role="alert"
            data-testid="run-error"
          >
            {error}
          </p>
          <Button
            type="button"
            variant="outline"
            className="self-start"
            onClick={() => flow.open()}
            data-testid="run-retry"
          >
            {RUN.retry}
          </Button>
        </div>
      );
    return (
      <p className="text-sm text-subtle-foreground" data-testid="run-loading">
        {RUN.loading}
      </p>
    );
  }
  const missed = unread.length ? (
    <p className="text-xs text-warning" data-testid="run-unread">
      {RUNS.unread(unread)}
    </p>
  ) : null;
  if (!list.length)
    return (
      <>
        <p className="text-sm text-subtle-foreground" data-testid="run-none">
          {RUN.none}
        </p>
        {missed}
      </>
    );
  return (
    <form
      id="run-form-el"
      onSubmit={run}
      className="flex flex-col gap-4"
      data-testid="run-form"
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="run-workflow">{RUN.pick}</Label>
        <select
          id="run-workflow"
          data-testid="run-workflow"
          value={picked}
          disabled={busy}
          onChange={(e) => flow.select(e.target.value)}
          className={SELECT}
        >
          {list.map((w) => (
            <option key={workflowKey(w)} value={workflowKey(w)}>
              {apps > 1 ? `${w.appName}: ${w.name}` : w.name}
            </option>
          ))}
        </select>
        {workflow && workflow.description ? (
          <span
            className="text-xs text-subtle-foreground"
            data-testid="run-description"
          >
            {workflow.description}
          </span>
        ) : null}
        {missed}
      </div>
      {fields.length ? (
        fields.map((f) => (
          <Field
            key={f.name}
            field={f}
            count={fields.length}
            value={values[f.name]}
            onChange={(v) => flow.setValue(f.name, v)}
          />
        ))
      ) : (
        <p className="text-xs text-subtle-foreground">{RUN.noInput}</p>
      )}
      {error ? (
        <p
          className="border-l-2 border-destructive py-1 pl-3 font-mono text-xs text-destructive"
          role="alert"
          data-testid="run-error"
        >
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        {page ? null : (
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            data-testid="run-cancel"
          >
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
export function RunSheet({
  open,
  onOpenChange,
  channel,
  threadRoot,
  offered,
}: SheetProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [where, setWhere] = useState(offered[0].name);
  const at = offered.find((r) => r.name === where) ?? offered[0];
  return (
    <ResponsiveSheet
      form
      open={open}
      onOpenChange={onOpenChange}
      title={RUN.title}
      description={RUN.intro}
    >
      {offered.length > 1 ? (
        <div className="mb-4 flex flex-col gap-1.5">
          <Label htmlFor="run-where">{RUN.where}</Label>
          <select
            id="run-where"
            data-testid="run-where"
            value={at.name}
            onChange={(e) => setWhere(e.target.value)}
            className={SELECT}
          >
            {offered.map((r) => (
              <option key={r.name} value={r.name}>
                {r.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <Body
        key={at.name}
        channel={channel}
        threadRoot={threadRoot}
        at={at}
        onClose={() => onOpenChange(false)}
      />
    </ResponsiveSheet>
  );
}

/** The action beside the composer's other buttons, and its sheet; nothing when the server does not offer it. */
export function RunWorkflow({
  channel,
  threadRoot,
  testID = "composer",
}: {
  channel: string;
  threadRoot?: string | null;
  testID?: string;
}) {
  const { api } = useApp();
  const offered = useOffered(api);
  const [open, setOpen] = useState(false);
  if (!offered) return null;
  const label = RUN.action;
  const button = (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      data-testid={`${testID}-run-workflow`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => setOpen(true)}
      aria-label={label}
      title={label}
      className="size-11 shrink-0"
    >
      <Play className="size-5" />
    </Button>
  );
  return (
    <>
      {button}
      <RunSheet
        open={open}
        onOpenChange={setOpen}
        channel={channel}
        threadRoot={threadRoot}
        offered={offered}
      />
    </>
  );
}
