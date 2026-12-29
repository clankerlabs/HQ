// src/app/ReleaseChecks.tsx -- the release checks, behind their line among the connectors (ReleasesLine.tsx): turned on with a channel,
// connected to GitHub (AccountPage.tsx, which comes back here), and then looking once a day at what the projects are
// built on. What each state is called is src/releases.ts; what a check does is gateway's src/release-checks.js.

import { useEffect, useRef, useState } from 'react';

import { Button, Label } from '@clankerlabs/common/ui';
import type { ReleaseChecks as Checks } from '@/api.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { CONNECTORS, RELEASES } from '@/copy.ts';
import { toggled } from '@/form-fields.ts';
import { releasesPath } from '@/places.ts';
import { channelsFrom, nameOf, releasesAt } from '@/releases.ts';
import { ago } from '@/view.ts';
import { useApp } from './AppContext.tsx';
import { Confirmed, Problem } from './Confirmed.tsx';
import { useConnect } from './connecting-store.ts';
import { CheckRow, Select } from './FormFields.tsx';
import { useNow } from './hooks.ts';
import { Page, Screen, Section, Stale, Unread } from './Screen.tsx';
import { useRead } from './useRead.ts';
import { useSubmit } from './useSubmit.ts';

const TICK_MS = 30_000;
/** While a look is under way its end is asked for this often. */
const LOOKING_MS = 3000;
const ACCOUNT = 'github';

type On = Checks & { on: true };

function Channel({ value, onChange, now, disabled = false }: { value: string; onChange: (v: string) => void; now?: string; disabled?: boolean }) {
  const { sidebar } = useChat();
  const there = sidebar.channels.map((c) => c.path);
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="releases-channel">{RELEASES.channel}</Label>
      <Select id="releases-channel" value={value} onChange={onChange} disabled={disabled}>
        {channelsFrom(there, now).map((c) => <option key={c} value={c}>{there.includes(c) || c === now ? `#${c}` : RELEASES.newChannel(c)}</option>)}
      </Select>
    </div>
  );
}

function TurnOn({ integration, onChanged }: { integration: string; onChanged: (c: Checks) => void }) {
  const { api, workspace } = useApp();
  const [channel, setChannel] = useState(channelsFrom([])[0] ?? '');
  const turning = useSubmit();
  const connecting = useConnect(integration);
  const go = () =>
    turning.run(async () => {
      const on = await api.releaseChecksOn(workspace, integration, channel);
      onChanged(on);
      await connecting.connect(on.app, ACCOUNT, { page: releasesPath(integration) });
    });
  return (
    <Section title={RELEASES.title} testID="releases-off">
      <p className="text-sm">{RELEASES.body}</p>
      <Channel value={channel} onChange={setChannel} />
      <p className="text-sm text-body">{RELEASES.account}</p>
      <Problem text={turning.error ?? connecting.error} testID="releases-problem" />
      <Button className="self-start" disabled={turning.busy} onClick={go} data-testid="releases-on">{turning.busy ? CONNECTORS.opening : RELEASES.turnOn}</Button>
    </Section>
  );
}

function Follow({ integration, checks, onChanged }: { integration: string; checks: On; onChanged: (c: Checks) => void }) {
  const { api, workspace } = useApp();
  const changing = useSubmit();
  const on = checks.found.filter((f) => f.on).map((f) => f.key);
  const flip = (key: string, yes: boolean) => changing.run(async () => onChanged(await api.changeReleaseChecks(workspace, integration, { follow: toggled(on, key, yes) })));
  return (
    <Section title={RELEASES.follow} testID="releases-follow">
      <p className="text-sm text-body">{RELEASES.followBody}</p>
      {checks.found.length ? (
        <div className="flex flex-col">
          {checks.found.map((f) => (
            <CheckRow
              key={f.key}
              testID={`releases-follow-${f.key}`}
              disabled={changing.busy}
              on={f.on}
              onFlip={(yes) => void flip(f.key, yes)}
              label={
                <span className="flex flex-col py-1 font-normal">
                  <span className="text-sm font-medium break-all">{nameOf(f.key)}</span>
                  <span className="text-xs text-subtle-foreground">{[f.version, RELEASES.usedIn(f.projects)].filter(Boolean).join(' · ')}</span>
                </span>
              }
            />
          ))}
        </div>
      ) : (
        <p className="text-sm text-subtle-foreground">{RELEASES.nothing}</p>
      )}
      <Problem text={changing.error} testID="releases-follow-problem" />
    </Section>
  );
}

function TurnedOn({ integration, checks, onChanged, onOff }: { integration: string; checks: On; onChanged: (c: Checks) => void; onOff: () => void }) {
  const { api, workspace } = useApp();
  const now = useNow(TICK_MS);
  const at = releasesAt(checks);
  const connecting = useConnect(integration);
  const looking = useSubmit();
  const moving = useSubmit();
  const { run } = looking;
  const look = () => run(async () => onChanged(await api.runReleaseChecks(workspace, integration)));
  // Back from GitHub: turning it on was asked for, so the first look needs no further press. Once; the button is there when it fails.
  const began = useRef(false);
  useEffect(() => {
    if (at !== 'start' || !checks.canManage || began.current) return;
    began.current = true;
    void look();
  });
  const signIn = (
    <Button className="self-start" variant={at === 'sign-in' ? 'default' : 'outline'} disabled={connecting.busy} onClick={() => connecting.connect(checks.app, ACCOUNT, { page: releasesPath(integration) })} data-testid="releases-sign-in">
      {connecting.busy ? CONNECTORS.opening : at === 'sign-in' ? RELEASES.signIn : RELEASES.signInAgain}
    </Button>
  );
  return (
    <>
      <Section title={RELEASES.when} testID="releases-state">
        {at === 'sign-in' ? (
          <>
            <p className="text-sm text-body">{RELEASES.account}</p>
            {signIn}
          </>
        ) : at === 'stopped' ? (
          <p className="text-sm text-warning">{RELEASES.stopped(checks.by)}</p>
        ) : (
          <>
            <p className="text-sm" role="status" data-testid="releases-said">{at === 'looking' || looking.busy ? RELEASES.looking : checks.checkedAt ? RELEASES.looked(ago(now, checks.checkedAt)) : RELEASES.notYet}</p>
            {checks.problems.length ? (
              <div className="flex flex-col gap-3" role="alert" data-testid="releases-problems">
                <div className="flex flex-col gap-1 border-l-2 border-warning py-1 pl-3 text-sm text-warning">
                  <span>{RELEASES.problem}</span>
                  {checks.problems.map((p) => <span key={p} className="text-xs break-words">{p}</span>)}
                </div>
                {signIn}
              </div>
            ) : null}
            {at === 'looking' || !checks.canManage ? null : <Button variant="outline" className="self-start" disabled={looking.busy} onClick={look} data-testid="releases-look">{RELEASES.lookNow}</Button>}
          </>
        )}
        <Problem text={looking.error ?? connecting.error} testID="releases-problem" />
        <Channel value={checks.channel} now={checks.channel} disabled={!checks.canManage || moving.busy} onChange={(channel) => void moving.run(async () => onChanged(await api.changeReleaseChecks(workspace, integration, { channel })))} />
        <Problem text={moving.error} testID="releases-channel-problem" />
      </Section>
      {checks.checkedAt !== null && checks.canManage ? <Follow integration={integration} checks={checks} onChanged={onChanged} /> : null}
      {checks.canManage ? (
        <Confirmed
          variant="outline"
          label={RELEASES.turnOff}
          body={RELEASES.turnOffBody}
          testID="releases-turn-off"
          onConfirm={async () => {
            await api.releaseChecksOff(workspace, integration);
            onOff();
          }}
        />
      ) : null}
    </>
  );
}

/** `/manage/<integration>/releases`. */
export function ReleaseChecks({ integration }: { integration: string }) {
  const { api, navigate, workspace } = useApp();
  const [changed, setChanged] = useState<Checks | null>(null);
  const read = useRead(workspace ? () => api.releaseChecks(workspace, integration) : null, [api, integration, workspace]);
  const checks = changed ?? read.data;
  const looking = checks !== null && releasesAt(checks) === 'looking';
  useEffect(() => {
    if (!looking) return undefined;
    // A read that fails is asked again: what is shown stays.
    const t = setInterval(() => void api.releaseChecks(workspace, integration).then(setChanged, () => null), LOOKING_MS);
    return () => clearInterval(t);
  }, [api, integration, looking, workspace]);
  return (
    <Screen title={RELEASES.title} back="/settings" deep testID="releases-screen">
      {read.state === 'stale' ? <Stale again={read.again} /> : null}
      {checks === null ? (
        <Unread read={read} />
      ) : (
        <Page narrow>{checks.on ? <TurnedOn integration={integration} checks={checks} onChanged={setChanged} onOff={() => navigate('/settings', { replace: true })} /> : <TurnOn integration={integration} onChanged={setChanged} />}</Page>
      )}
    </Screen>
  );
}
