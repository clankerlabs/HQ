// src/connectors/workflow-runs.tsx -- on the Automations page: the runs at every integration of the team, newest
// first, each stopped from here while it goes. They are read from the integration, and read again every
// few seconds while one is going and the page is on screen. One is started there, or from a channel (chat/RunWorkflow.tsx).

import { useEffect, useState } from "react";

import { Badge, Button, StatePanel } from "@clankerlabs/common/ui";
import type { RunStatus, WorkflowRun } from "@/api/answers.ts";
import { rowsOf, type Row } from "@/connectors/connect.ts";
import { RUNS } from "@/copy/index.ts";
import { youPath } from "@/app/places.ts";
import { integrationsOf } from "@/composer/run-workflow.ts";
import { ago } from "@/team/workspace.ts";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import { useNow } from "../app/hooks.ts";
import { Stale, Unread } from "../app/screen.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const FOLLOW_MS = 5000;

const TONE: Record<
  RunStatus,
  "secondary" | "warning" | "success" | "destructive"
> = {
  queued: "warning",
  running: "warning",
  waiting: "warning",
  paused: "warning",
  complete: "success",
  errored: "destructive",
  terminated: "secondary",
};
const GOING: ReadonlySet<RunStatus> = new Set([
  "queued",
  "running",
  "waiting",
  "paused",
]);

function Run({
  integration,
  run,
  now,
  onStopped,
}: {
  integration: string;
  run: WorkflowRun;
  now: number;
  onStopped: () => void;
}) {
  const { api } = useApp();
  const stop = useSubmit();
  return (
    <li
      className="flex flex-col gap-1.5 border-b border-border px-4 py-3"
      data-testid={`run-${run.id}`}
    >
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {run.workflow}
        </span>
        <Badge variant={TONE[run.status]} data-testid={`run-status-${run.id}`}>
          {RUNS.status[run.status]}
        </Badge>
      </div>
      <div className="flex items-center gap-3">
        <time
          className="meta min-w-0 flex-1 text-muted-foreground"
          dateTime={run.createdAt}
        >
          {ago(now, Date.parse(run.createdAt))}
        </time>
        {GOING.has(run.status) ? (
          <Button
            variant="outline"
            size="sm"
            disabled={stop.busy}
            data-testid={`run-stop-${run.id}`}
            onClick={async () => {
              if (
                await stop.run(() => api.stopRun(integration, run.app, run.id))
              )
                onStopped();
            }}
          >
            {stop.busy ? RUNS.stopping : RUNS.stop}
          </Button>
        ) : null}
      </div>
      {run.error ? (
        <p className="text-xs break-words text-destructive">{run.error}</p>
      ) : null}
      <Problem text={stop.error} testID={`run-problem-${run.id}`} />
    </li>
  );
}

/** The runs of one connected integration; `titled` when there is more than one. */
function Runs({ row, titled }: { row: Row; titled: boolean }) {
  const { api } = useApp();
  const now = useNow(30000);
  const [tick, setTick] = useState(0);
  const read = useRead(() => api.runs(row.name), [api, row.name], [tick]);
  const going = (read.data?.runs ?? []).some((r) => GOING.has(r.status));
  useEffect(() => {
    if (!going) return undefined;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") setTick((n) => n + 1);
    }, FOLLOW_MS);
    return () => clearInterval(t);
  }, [going]);
  return (
    <section data-testid={`runs-${row.name}`}>
      {titled ? <h2 className="eyebrow px-4 pt-4 pb-1">{row.label}</h2> : null}
      {read.state === "stale" ? <Stale again={read.again} /> : null}
      {read.data === null ? (
        <Unread read={read} />
      ) : (
        <>
          {read.data.unread.length ? (
            <p
              className="px-4 py-2 text-xs text-warning"
              role="status"
              data-testid="runs-unread"
            >
              {RUNS.unread(read.data.unread)}
            </p>
          ) : null}
          {read.data.runs.length ? (
            <ul>
              {read.data.runs.map((run) => (
                <Run
                  key={`${run.app}/${run.id}`}
                  integration={row.name}
                  run={run}
                  now={now}
                  onStopped={read.again}
                />
              ))}
            </ul>
          ) : null}
        </>
      )}
    </section>
  );
}

export function WorkflowRuns() {
  const { api, navigate } = useApp();
  const read = useRead(
    async () => integrationsOf(rowsOf(await api.connections())),
    [api],
  );
  const rows = read.data;
  if (rows === null) return <Unread read={read} />;
  if (!rows.length) return null;
  return (
    <div>
      {rows.map((row) =>
        row.connected ? (
          <Runs key={row.name} row={row} titled={rows.length > 1} />
        ) : (
          <StatePanel
            key={row.name}
            title={RUNS.notConnected(row.hosted ? null : row.label)}
            testID={`runs-connect-${row.name}`}
            actions={[
              {
                label: RUNS.connect,
                onPress: () => navigate(youPath("connectors")),
              },
            ]}
          />
        ),
      )}
    </div>
  );
}
