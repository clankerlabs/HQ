// src/app/AgentsApps.tsx -- which apps of the tools server a person's agents may use, on its card in Settings: every
// app, or only some (gateway's src/tools-manage.js). Going from one to the other needs the agents' connection made
// again, since the server ties a connection to what it was given for: it is ended first, so agents are never left
// with more than was chosen, then the choice is saved, and the person approves the connection once more.

import { useState } from 'react';

import { Button, Segmented } from '@clankerlabs/common/ui';
import type { AgentsApps as Held } from '@/api.ts';
import { ResponsiveSheet } from '@/components/ui/responsive-sheet.tsx';
import { startPath } from '@/connect.ts';
import { MANAGE } from '@/copy.ts';
import { toggled } from '@/form-fields.ts';
import { useApp } from './AppContext.tsx';
import { Confirmed, Problem } from './Confirmed.tsx';
import { CheckRow } from './FormFields.tsx';
import { messageOf } from './hooks.ts';
import { useRead } from './useRead.ts';
import { useSubmit } from './useSubmit.ts';

function Choose({ row, held, onDone }: { row: string; held: Held; onDone: () => void }) {
  const { api } = useApp();
  const [some, setSome] = useState(held.limited);
  const [chosen, setChosen] = useState<readonly string[]>(held.limited ? held.apps.filter((a) => a.on).map((a) => a.id) : []);
  const [missing, setMissing] = useState(false);
  const saving = useSubmit();
  const again = some !== held.limited;
  const save = () => {
    const none = some && !chosen.length;
    setMissing(none);
    if (none) return;
    void saving.run(async () => {
      if (again) await api.disconnect(row);
      await api.holdAgents(some ? chosen : null);
      if (again) globalThis.location.assign(startPath(row));
      else onDone();
    });
  };
  return (
    <div className="flex flex-col gap-4" data-testid="agents-choose">
      <Segmented
        label={MANAGE.agents}
        testID="agents"
        value={some ? 'some' : 'every'}
        onChange={(v) => setSome(v === 'some')}
        options={[
          { value: 'every', label: MANAGE.agentsEvery },
          { value: 'some', label: MANAGE.agentsSome },
        ]}
      />
      {some ? (
        <div className="flex flex-col">
          {held.apps.map((a) => (
            <div key={a.id} className="flex flex-col">
              <CheckRow testID={`agents-app-${a.id}`} label={a.name} disabled={!a.ready} on={chosen.includes(a.id)} onFlip={(yes) => setChosen(toggled(chosen, a.id, yes))} />
              {a.ready ? null : <span className="pb-2 pl-8 text-xs text-subtle-foreground">{MANAGE.agentsNotReady}</span>}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-body">{MANAGE.agentsEveryBody}</p>
      )}
      {again ? <p className="text-sm text-body" data-testid="agents-again">{MANAGE.agentsAgain}</p> : null}
      <Problem text={missing ? MANAGE.agentsPick : saving.error} testID="agents-problem" />
      <Button className="self-start" disabled={saving.busy} onClick={save} data-testid="agents-save">{saving.busy ? MANAGE.saving : MANAGE.save}</Button>
    </div>
  );
}

/** `row` is the agents' connection to the tools server, by the name its links carry. */
export function AgentsApps({ row }: { row: string }) {
  const { api } = useApp();
  const read = useRead(() => api.agentsApps(), [api, row]);
  const [open, setOpen] = useState(false);
  const held = read.data;
  if (held === null) return read.error ? <Problem text={messageOf(read.error)} testID="agents-apps-problem" /> : null;
  const on = held.apps.filter((a) => a.on).length;
  const done = () => {
    setOpen(false);
    read.again();
  };
  return (
    <div className="flex flex-col gap-3 rounded-(--radius-control) border border-border p-3" data-testid="agents-apps">
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="text-sm font-medium">{MANAGE.agents}</h3>
          <span className="text-xs text-subtle-foreground" data-testid="agents-apps-now">{held.limited ? MANAGE.agentsCount(on) : MANAGE.agentsEvery}</span>
        </div>
        <Button variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="agents-apps-change">{MANAGE.agentsChange}</Button>
      </div>
      {held.others.length ? (
        <div className="flex flex-col gap-2 border-t border-border pt-3" data-testid="agents-others">
          <span className="text-xs text-subtle-foreground">{MANAGE.others}</span>
          {held.others.map((o) => (
            <div key={o.id} className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <span className="min-w-0 text-sm break-words sm:pt-2">{o.name}</span>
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
      <ResponsiveSheet form open={open} onOpenChange={setOpen} title={MANAGE.agents}>
        <Choose row={row} held={held} onDone={done} />
      </ResponsiveSheet>
    </div>
  );
}
