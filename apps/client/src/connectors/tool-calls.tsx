// src/connectors/tool-calls.tsx -- what was used at an integration, newest first: everyone's for a manager, the person's own
// otherwise, as the integration decides.

import { useState } from "react";

import { Button, Segmented, StatePanel } from "@clankerlabs/common/ui";
import type { ToolCall } from "@/api/answers.ts";
import { MANAGE } from "@/copy/index.ts";
import { youPath } from "@/app/places.ts";
import { ago } from "@/team/workspace.ts";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import { useNow } from "../app/hooks.ts";
import { List, Screen, Unread } from "../app/screen.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const TICK_MS = 30_000;
const FILTERS = [
  { value: "", label: MANAGE.every },
  { value: "failed", label: MANAGE.failed },
  { value: "denied", label: MANAGE.denied },
];

function Row({ call, now }: { call: ToolCall; now: number }) {
  const bad = call.status === "failed" || call.status === "denied";
  return (
    <li
      className="flex flex-col gap-1 border-b border-border px-4 py-3"
      data-testid="tool-call"
      data-status={call.status}
    >
      <div className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {call.app}
        </span>
        <span className="text-xs text-subtle-foreground">
          {ago(now, Date.parse(call.at))}
        </span>
      </div>
      <code className="font-mono text-xs break-all text-body">{call.tool}</code>
      <span className="text-xs text-subtle-foreground">
        <span className={bad ? "text-destructive" : undefined}>
          {MANAGE.status[call.status] ?? call.status}
        </span>
        {call.who ? ` · ${call.who}` : ""}
      </span>
    </li>
  );
}

/** `/manage/<integration>/activity`. */
export function ToolCalls({ integration }: { integration: string }) {
  const { api } = useApp();
  const now = useNow(TICK_MS);
  const [status, setStatus] = useState("");
  const read = useRead(
    () => api.toolCalls(integration, { status }),
    [api, integration, status],
  );
  // The pages after the first, for the filter they were asked with.
  const [older, setOlder] = useState<{
    status: string;
    calls: ToolCall[];
    next: string | null;
  } | null>(null);
  const asking = useSubmit();
  const more = older?.status === status ? older : null;
  const calls = [...(read.data?.calls ?? []), ...(more?.calls ?? [])];
  const next = more ? more.next : (read.data?.next ?? null);
  const ask = () =>
    asking.run(async () => {
      const page = await api.toolCalls(integration, {
        status,
        cursor: next ?? "",
      });
      setOlder({
        status,
        calls: [...(more?.calls ?? []), ...page.calls],
        next: page.next,
      });
    });
  return (
    <Screen
      title={MANAGE.activity}
      back={youPath("connectors")}
      deep
      testID="tool-calls"
    >
      <div className="flex shrink-0 px-4 py-3">
        <Segmented
          label={MANAGE.activity}
          testID="tool-calls-of"
          value={status}
          onChange={setStatus}
          options={FILTERS}
        />
      </div>
      {read.data === null ? (
        <Unread read={read} />
      ) : calls.length ? (
        <List>
          {calls.map((c) => (
            <Row key={c.id} call={c} now={now} />
          ))}
          {next ? (
            <li className="flex flex-col items-start gap-2 p-4">
              <Problem text={asking.error} testID="tool-calls-problem" />
              <Button
                variant="outline"
                disabled={asking.busy}
                onClick={ask}
                data-testid="tool-calls-older"
              >
                {MANAGE.older}
              </Button>
            </li>
          ) : null}
        </List>
      ) : (
        <StatePanel title={MANAGE.noActivity} testID="tool-calls-none" />
      )}
    </Screen>
  );
}
