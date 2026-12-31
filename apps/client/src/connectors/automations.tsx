// src/connectors/automations.tsx -- You, Automations: everything that starts by itself for me, and the one place to start, pause
// or delete it. First what my own agent does at a time (made by asking it: chat/AutomationAsk.tsx), then the timers of the
// connectors, then the connectors' automations that a person starts, with their runs (workflow-runs.tsx).

import { useState } from "react";

import { Button, StatePanel, Switch } from "@clankerlabs/common/ui";
import type { AppSchedule, Automation } from "@/api/answers.ts";
import { whenOf, zoneHere } from "@/connectors/automation.ts";
import * as store from "@/chat/chat-store.ts";
import { firstLine } from "@/chat/chat-view.ts";
import { rowsOf } from "@/connectors/connect.ts";
import { AUTOMATION, RUNS } from "@/copy/index.ts";
import { timingOf, wordsOf } from "@/connectors/manage.ts";
import { managePath, YOU } from "@/app/places.ts";
import { integrationsOf } from "@/composer/run-workflow.ts";
import { boardPath } from "@/team/workspace.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { RunSheet, useOffered } from "@/composer/run-workflow-view.tsx";
import { useApp } from "../app/app-context.tsx";
import { Confirmed, Problem } from "../app/confirmed.tsx";
import { useNow } from "../app/hooks.ts";
import { Group, Page, Screen, Unread } from "../app/screen.tsx";
import { useAsk, useMyAgent } from "../chat/use-ask.ts";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";
import { WorkflowRuns } from "./workflow-runs.tsx";

interface RowProps {
  title: string;
  sub: string;
  on: boolean;
  /** Null: not mine to start or pause. */
  onFlip: ((on: boolean) => Promise<unknown>) | null;
  onOpen: () => void;
  expanded?: boolean;
  testID: string;
}

/** What it does and when, which opens more of it, and its switch. */
function Row({ title, sub, on, onFlip, onOpen, expanded, testID }: RowProps) {
  const flipping = useSubmit();
  return (
    <>
      <div className="flex items-center gap-3 pr-4">
        <button
          type="button"
          onClick={onOpen}
          aria-expanded={expanded}
          data-testid={testID}
          className="flex min-h-14 min-w-0 flex-1 flex-col justify-center py-2 pl-4 text-left hover:bg-accent/60"
        >
          <span className="w-full truncate text-sm text-foreground">
            {title}
          </span>
          <span className="w-full truncate text-xs text-muted-foreground">
            {sub}
          </span>
        </button>
        <Switch
          aria-label={title}
          checked={on}
          disabled={flipping.busy || !onFlip}
          onCheckedChange={(to) =>
            onFlip && void flipping.run(() => onFlip(to))
          }
          data-testid={`${testID}-on`}
        />
      </div>
      {flipping.error ? (
        <div className="px-4 pb-2">
          <Problem text={flipping.error} testID={`${testID}-problem`} />
        </div>
      ) : null}
    </>
  );
}

function Mine({
  a,
  board,
  onChanged,
}: {
  a: Automation;
  board: string;
  onChanged: () => void;
}) {
  const { api, navigate } = useApp();
  const { tell } = useAsk();
  const [open, setOpen] = useState(false);
  const id = `automation-${a.id}`;
  const flip = async (on: boolean) => {
    await api.setAutomation(board, a.id, on);
    onChanged();
  };
  return (
    <li className="flex flex-col">
      <Row
        title={firstLine(a.text) || a.text}
        sub={whenOf(a, zoneHere())}
        on={a.on}
        onFlip={flip}
        onOpen={() => setOpen(!open)}
        expanded={open}
        testID={id}
      />
      {a.stopped ? (
        <p
          className="px-4 pb-2 text-xs text-warning"
          data-testid={`${id}-stopped`}
        >
          {AUTOMATION.stopped}
        </p>
      ) : null}
      {open ? (
        <div
          className="flex flex-col gap-3 px-4 pb-4"
          data-testid={`${id}-more`}
        >
          <p className="text-sm break-words whitespace-pre-wrap text-body">
            {a.text}
          </p>
          <span className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              className="pointer-coarse:h-11"
              onClick={() =>
                tell(a.text, store.channelAgent(a.channel) ?? undefined)
              }
              data-testid={`${id}-now`}
            >
              {AUTOMATION.now}
            </Button>
            {a.last ? (
              <Button
                size="sm"
                variant="outline"
                className="pointer-coarse:h-11"
                onClick={() =>
                  navigate(
                    boardPath(board, { channel: a.channel, thread: a.last }),
                  )
                }
                data-testid={`${id}-last`}
              >
                {AUTOMATION.last}
              </Button>
            ) : null}
          </span>
          <Confirmed
            variant="ghost"
            label={AUTOMATION.remove}
            body={AUTOMATION.removeBody}
            testID={`${id}-remove`}
            onConfirm={async () => {
              await api.removeAutomation(board, a.id);
              onChanged();
            }}
          />
        </div>
      ) : null}
    </li>
  );
}

function Timer({
  s,
  integration,
  now,
  onChanged,
}: {
  s: AppSchedule & { may: boolean };
  integration: string;
  now: number;
  onChanged: () => void;
}) {
  const { api, navigate } = useApp();
  const flip = async (on: boolean) => {
    await api.setSchedule(integration, s.app, s.name, {
      on,
      ...(s.shared ? {} : { ask: s.ask }),
    });
    onChanged();
  };
  return (
    <li className="flex flex-col">
      <Row
        title={wordsOf(s.name)}
        sub={`${s.appName} · ${timingOf(s, now)}`}
        on={s.on}
        onFlip={s.may ? flip : null}
        onOpen={() => navigate(managePath(integration, `apps/${s.app}`))}
        testID={`timer-${s.app}-${s.name}`}
      />
    </li>
  );
}

export function AutomationsPage() {
  const { api } = useApp();
  const { defaultBoard: board } = useChat();
  const { ask, available } = useAsk();
  const agent = useMyAgent().agent;
  const offered = useOffered(api);
  const now = useNow(60000);
  const [starting, setStarting] = useState(false);
  const mine = useRead(board ? () => api.automations(board) : null, [
    api,
    board,
  ]);
  const theirs = useRead(async () => {
    const rows = integrationsOf(rowsOf(await api.connections())).filter(
      (r) => r.connected,
    );
    const each = await Promise.all(
      rows.map(async (r) => {
        const { schedules, canManage } = await api
          .schedules(r.name)
          .catch(() => ({ schedules: [], canManage: false }));
        return schedules.map((s) => ({
          ...s,
          integration: r.name,
          may: !s.shared || canManage,
        }));
      }),
    );
    // One that waits for an account of mine is set up at its connector, not started here; one that is off and not mine to start says nothing.
    return each.flat().filter((s) => s.on || (s.may && !s.needsAccount));
  }, [api]);
  const list = mine.data ?? [];
  const timers = theirs.data ?? [];
  const add = available ? (
    <Button
      className="mx-4 self-start max-sm:self-stretch"
      onClick={() => ask(AUTOMATION.draft)}
      data-testid="automation-new"
    >
      {AUTOMATION.add}
    </Button>
  ) : null;
  return (
    <Screen deep title={RUNS.title} back={YOU} testID="automations">
      {!mine.data ? (
        <Unread read={mine} testID="automations-read" />
      ) : (
        <Page narrow flush>
          {list.length ? (
            <ul className="flex flex-col" data-testid="automations-mine">
              {list.map((a) => (
                <Mine
                  key={a.id}
                  a={a}
                  board={board ?? ""}
                  onChanged={mine.again}
                />
              ))}
            </ul>
          ) : available && !timers.length ? (
            <StatePanel
              title={RUNS.none}
              body={AUTOMATION.none}
              testID="automations-none"
            />
          ) : null}
          {add}
          {timers.length ? (
            <Group title={AUTOMATION.timers} testID="automations-timers">
              <ul className="flex flex-col">
                {timers.map((s) => (
                  <Timer
                    key={`${s.app}/${s.name}`}
                    s={s}
                    integration={s.integration}
                    now={now}
                    onChanged={theirs.again}
                  />
                ))}
              </ul>
            </Group>
          ) : null}
          {offered ? (
            <Group
              title={AUTOMATION.byHand}
              testID="automations-started"
              action={
                agent
                  ? {
                      label: AUTOMATION.start,
                      onPress: () => setStarting(true),
                      testID: "automation-start",
                    }
                  : null
              }
            >
              <WorkflowRuns />
            </Group>
          ) : null}
          {offered && agent ? (
            <RunSheet
              open={starting}
              onOpenChange={setStarting}
              channel={store.agentChannel(agent.id)}
              offered={offered}
            />
          ) : null}
        </Page>
      )}
    </Screen>
  );
}
