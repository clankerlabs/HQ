// src/connectors/agents-may.tsx -- what a person's agents may use of the team's connectors: every one, some, or none (gateway's
// src/tools-manage.js keeps it, and signing in never changes it). Going between every one and a list needs the agents'
// link made again, since the server ties a link to what it was given for: it is ended first, so agents are never left
// with more than was chosen, then the choice is saved, then the link is made. A step that fails leaves less, never more,
// and the app makes a missing link by itself the next time it opens.

import { useState } from "react";

import { Button, Segmented } from "@clankerlabs/common/ui";
import type { AgentsApps } from "@/api/answers.ts";
import { ResponsiveSheet } from "@/app/responsive-sheet.tsx";
import { allowedOf, type Allowed } from "@/connectors/connectors.ts";
import { CHAT, MANAGE } from "@/copy/index.ts";
import { toggled } from "@/app/form-fields.ts";
import { useApp } from "../app/app-context.tsx";
import { Confirmed, Problem } from "../app/confirmed.tsx";
import { CheckRow } from "../app/form-fields-view.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const CHOICES: readonly Allowed[] = ["all", "some", "none"];

function Choose({
  row,
  held,
  onDone,
}: {
  row: string;
  held: AgentsApps;
  onDone: () => void;
}) {
  const { api } = useApp();
  const [may, setMay] = useState(allowedOf(held));
  const [chosen, setChosen] = useState<readonly string[]>(
    held.limited ? held.apps.filter((a) => a.on).map((a) => a.id) : [],
  );
  const [missing, setMissing] = useState(false);
  const saving = useSubmit();
  const limited = may !== "all";
  const save = async () => {
    const nothing = may === "some" && !chosen.length;
    setMissing(nothing);
    if (nothing) return;
    const took = await saving.run(async () => {
      if (limited !== held.limited) await api.disconnect(row);
      await api.holdAgents(may === "all" ? null : may === "none" ? [] : chosen);
      if (limited !== held.limited) await api.link();
    });
    if (took) onDone();
  };
  return (
    <div className="flex flex-col gap-4" data-testid="agents-choose">
      <Segmented
        grid
        label={MANAGE.agents}
        testID="agents"
        value={may}
        onChange={setMay}
        options={CHOICES.map((c) => ({ value: c, label: MANAGE.agentsMay[c] }))}
      />
      <p className="text-sm text-body">{MANAGE.agentsBody[may]}</p>
      {may === "some" ? (
        <div className="flex flex-col">
          {held.apps.map((a) => (
            <div key={a.id} className="flex flex-col">
              <CheckRow
                testID={`agents-app-${a.id}`}
                label={a.name}
                disabled={!a.ready}
                on={chosen.includes(a.id)}
                onFlip={(yes) => setChosen(toggled(chosen, a.id, yes))}
              />
              {a.ready ? null : (
                <span className="pb-2 pl-8 text-xs text-subtle-foreground">
                  {MANAGE.agentsNotReady}
                </span>
              )}
            </div>
          ))}
        </div>
      ) : null}
      <Problem
        text={missing ? MANAGE.agentsPick : saving.error}
        testID="agents-problem"
      />
      <Button
        className="self-start"
        disabled={saving.busy}
        onClick={save}
        data-testid="agents-save"
      >
        {saving.busy ? MANAGE.saving : MANAGE.save}
      </Button>
    </div>
  );
}

/** `row` is the agents' link to the tools server, by the name its calls carry. */
export function AgentsMay({ row }: { row: string }) {
  const { api } = useApp();
  const read = useRead(() => api.agentsApps(), [api, row]);
  const [open, setOpen] = useState(false);
  const held = read.data;
  if (held === null)
    return read.error ? (
      <div className="flex flex-col items-start gap-2 border-t border-border pt-4">
        <Problem text={MANAGE.agentsUnread} testID="agents-may-problem" />
        <Button variant="outline" size="sm" onClick={read.again}>
          {CHAT.tryAgain}
        </Button>
      </div>
    ) : null;
  // Nothing to choose from until there is a connector.
  if (!held.apps.length && !held.others.length) return null;
  const may = allowedOf(held);
  const done = () => {
    setOpen(false);
    read.again();
  };
  return (
    <div
      className="flex flex-col gap-3 border-t border-border pt-4"
      data-testid="agents-may"
    >
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="text-sm font-medium">{MANAGE.agents}</h3>
          <span
            className="text-xs text-subtle-foreground"
            data-testid="agents-may-now"
          >
            {may === "some"
              ? MANAGE.agentsCount(
                  held.apps.filter((a) => a.on).length,
                  held.apps.length,
                )
              : MANAGE.agentsNow[may]}
          </span>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setOpen(true)}
          data-testid="agents-may-change"
        >
          {MANAGE.agentsChange}
        </Button>
      </div>
      {held.others.length ? (
        <div
          className="flex flex-col gap-2 border-t border-border pt-3"
          data-testid="agents-others"
        >
          <span className="text-xs text-subtle-foreground">
            {MANAGE.others}
          </span>
          {held.others.map((o) => (
            <div
              key={o.id}
              className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between"
            >
              <span className="min-w-0 text-sm break-words sm:pt-2">
                {o.name}
              </span>
              <Confirmed
                variant="outline"
                label={MANAGE.endOther}
                body={MANAGE.endOtherBody(o.name)}
                testID={`agents-other-${o.id}`}
                onConfirm={async () => {
                  await api.endSignIn(o.id);
                  read.again();
                }}
              />
            </div>
          ))}
        </div>
      ) : null}
      <ResponsiveSheet
        form
        open={open}
        onOpenChange={setOpen}
        title={MANAGE.agents}
      >
        <Choose row={row} held={held} onDone={done} />
      </ResponsiveSheet>
    </div>
  );
}
