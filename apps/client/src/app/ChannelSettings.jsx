// src/app/ChannelSettings.jsx -- one channel's settings: who can read it (a channel is
// open to the whole board until it is made private, then only the people listed), and
// the apps that post into it through a secret address.
//
// The rules are src/access.js and src/incoming.js; the board decides what a person may
// change (a person who cannot manage the channel is told so and offered nothing). The
// list of readers is the board's grants, which only a person who manages the whole
// board may read: anyone else who manages this channel can still close and open it.
//
// This is a full page, so its two fields (a person's name, an app's name) are ordinary
// inputs and not a sheet over the keyboard.

import { useCallback, useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import { Input } from '@clankerlabs/common/ui';
import { Label } from '@clankerlabs/common/ui';
import { StatePanel } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.js';
import { applies } from '@/incoming.js';
import { CHAT, INCOMING, SHARING } from '@/copy.js';
import { ago, boardPath } from '@/view.js';
import { useChat } from '@/chat/ChatProvider.jsx';
import { Page, Screen, Section } from './Screen.jsx';

function Problem({ text, testID }) {
  return text ? (
    <p role="alert" className="border-l-2 border-destructive py-1 pl-3 text-xs text-destructive" data-testid={testID}>{text}</p>
  ) : null;
}

/** One action that asks first: a tap shows what will happen, a second tap does it. */
function Confirmed({ label, body, testID, busy, onConfirm, variant = 'secondary' }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button variant={variant} onClick={() => setAsking(true)} data-testid={testID} className="self-start">{label}</Button>
    );
  }
  return (
    <div className="flex flex-col gap-2" data-testid={`${testID}-ask`}>
      <p className="text-sm text-body">{body}</p>
      <span className="flex gap-2">
        <Button onClick={onConfirm} disabled={busy} data-testid={`${testID}-yes`}>{SHARING.confirm}</Button>
        <Button variant="ghost" onClick={() => setAsking(false)} disabled={busy}>{CHAT.cancel}</Button>
      </span>
    </div>
  );
}

function Readers({ channel, view, reload }) {
  const { actions } = useChat();
  const [login, setLogin] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);

  const run = async (call) => {
    setBusy(true);
    setProblem(null);
    try {
      await call();
      await reload();
      return true;
    } catch (e) {
      setProblem(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!view.manage) return <p className="text-sm text-muted-foreground" data-testid="access-not-yours">{SHARING.notYours}</p>;
  const rule = view.rule;
  const closeIt = (
    <Confirmed label={SHARING.makePrivate} body={SHARING.makePrivateBody} testID="access-close" busy={busy} onConfirm={() => run(() => actions.access.close(channel))} />
  );
  // A manager of this channel who may not read the board's grants: the controls, without the list.
  if (!rule) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground" data-testid="access-no-list">{SHARING.noList}</p>
        {closeIt}
        <Problem text={problem} testID="access-problem" />
      </div>
    );
  }
  if (!rule.private) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm" data-testid="access-state">{SHARING.open}</p>
        {closeIt}
        <Problem text={problem} testID="access-problem" />
      </div>
    );
  }
  const add = async (e) => {
    e.preventDefault();
    if (busy || !login.trim()) return;
    if (await run(() => actions.access.add(channel, login))) setLogin('');
  };
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm" data-testid="access-state">{SHARING.private}</p>
      {!rule.own ? <p className="text-sm text-muted-foreground" data-testid="access-inherited">{SHARING.inherited(rule.pattern.replace(/\/$/, ''))}</p> : null}
      <div className="flex flex-col" data-testid="access-people">
        <h3 className="eyebrow pb-1">{SHARING.people}</h3>
        {view.people.map((p) => (
          <div key={p.login} className="flex min-h-11 items-center gap-3 border-t border-border py-1" data-testid={`reader-${p.login}`}>
            <span className="min-w-0 flex-1 truncate text-sm">
              {`@${p.login}`}
              {p.me ? <span className="ml-2 text-xs text-muted-foreground">{SHARING.you}</span> : null}
            </span>
            {!p.me && rule.own ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => actions.access.remove(rule, p.login))} data-testid={`reader-remove-${p.login}`} className="pointer-coarse:h-11">
                {SHARING.remove}
              </Button>
            ) : null}
          </div>
        ))}
      </div>
      {rule.own ? (
        <>
          <form onSubmit={add} className="flex flex-col gap-1.5" data-testid="access-add">
            <Label htmlFor="access-login">{SHARING.loginLabel}</Label>
            <span className="flex gap-2">
              <Input id="access-login" data-testid="access-login" value={login} onChange={(e) => setLogin(e.target.value)} placeholder={SHARING.loginPlaceholder} autoCapitalize="none" autoCorrect="off" className="min-w-0 flex-1" />
              <Button type="submit" disabled={busy || !login.trim()} data-testid="access-add-submit">{SHARING.add}</Button>
            </span>
          </form>
          <Confirmed label={SHARING.makeOpen} body={SHARING.makeOpenBody} testID="access-open" busy={busy} onConfirm={() => run(() => actions.access.open(rule))} />
        </>
      ) : null}
      <Problem text={problem} testID="access-problem" />
    </div>
  );
}

function Address({ url, onDone }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch (e) {
      /* the address is selectable below */
    }
  };
  return (
    <div className="flex flex-col gap-2 border border-primary/60 p-3" data-testid="hook-address">
      <h3 className="text-sm font-semibold">{INCOMING.addressTitle}</h3>
      <p className="text-xs text-muted-foreground">{INCOMING.addressBody}</p>
      <code className="block break-all bg-secondary p-2 font-mono text-xs select-all" data-testid="hook-url">{url}</code>
      <span className="flex gap-2">
        <Button variant="secondary" onClick={copy} data-testid="hook-copy">
          {copied ? <Check /> : <Copy />}
          {copied ? INCOMING.copied : INCOMING.copy}
        </Button>
        <Button variant="ghost" onClick={onDone} data-testid="hook-done">{INCOMING.done}</Button>
      </span>
    </div>
  );
}

function Apps({ channel }) {
  const { actions } = useChat();
  const [hooks, setHooks] = useState(null);
  const [name, setName] = useState('');
  const [made, setMade] = useState(null); // the one just made, with its address
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const [sure, setSure] = useState(null); // the id of the one a second tap would remove
  const incoming = actions.incoming;

  const load = useCallback(() => incoming.list(channel).then(setHooks), [incoming, channel]);
  useEffect(() => {
    setHooks(null);
    load().catch((e) => setProblem(e.message));
  }, [load]);

  const add = async (e) => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setProblem(null);
    try {
      const h = await incoming.create(channel, name);
      setMade(h);
      setName('');
      await load();
    } catch (err) {
      setProblem(err.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (h) => {
    if (sure !== h.id) {
      setSure(h.id);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await incoming.revoke(h.id);
      setSure(null);
      if (made && made.id === h.id) setMade(null);
      await load();
    } catch (err) {
      setProblem(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">{INCOMING.body}</p>
      {made ? <Address url={made.url} onDone={() => setMade(null)} /> : null}
      <div className="flex flex-col" data-testid="hook-list">
        {hooks && !hooks.length ? <p className="text-sm text-muted-foreground" data-testid="hook-none">{INCOMING.none}</p> : null}
        {(hooks || []).map((h) => (
          <div key={h.id} className="flex min-h-11 items-center gap-3 border-t border-border py-1" data-testid={`hook-${h.id}`}>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm">{h.name}</span>
              <span className="truncate text-xs text-muted-foreground">{h.lastUsedAt ? INCOMING.lastUsed(ago(Date.now(), Date.parse(h.lastUsedAt))) : INCOMING.neverUsed}</span>
            </span>
            <Button size="sm" variant={sure === h.id ? 'destructive' : 'ghost'} disabled={busy} onClick={() => remove(h)} data-testid={`hook-remove-${h.id}`} className="pointer-coarse:h-11">
              {sure === h.id ? INCOMING.removeSure : INCOMING.remove}
            </Button>
          </div>
        ))}
      </div>
      <form onSubmit={add} className="flex flex-col gap-1.5" data-testid="hook-add">
        <Label htmlFor="hook-name">{INCOMING.nameLabel}</Label>
        <span className="flex gap-2">
          <Input id="hook-name" data-testid="hook-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={INCOMING.namePlaceholder} autoCapitalize="none" autoCorrect="off" className="min-w-0 flex-1" />
          <Button type="submit" disabled={busy || !name.trim()} data-testid="hook-add-submit">{INCOMING.add}</Button>
        </span>
        <p className="text-xs text-muted-foreground">{INCOMING.nameHint}</p>
      </form>
      <Problem text={problem} testID="hook-problem" />
    </div>
  );
}

export function ChannelSettings({ channel }) {
  const { state, board, defaultBoard, actions } = useChat();
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const agent = store.channelAgent(channel);

  const reload = useCallback(async () => {
    if (!actions) return;
    setView(await actions.access.load(channel));
  }, [actions, channel]);
  useEffect(() => {
    if (!actions || agent) return undefined;
    let live = true;
    setView(null);
    setError(null);
    actions.access
      .load(channel)
      .then((v) => live && setView(v))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [actions, channel, agent]);

  return (
    <Screen title={store.titleOf(state, channel)} testID="channel-settings-page" back={boardPath(board, { channel })} loading={!agent && !view && !error} error={error}>
      <Page narrow>
        {agent ? (
          <StatePanel testID="access-agent" title={SHARING.agentChannel} />
        ) : view ? (
          <>
            <Section title={SHARING.access} testID="sec-access">
              <Readers channel={channel} view={view} reload={reload} />
            </Section>
            {/* The apps post to the workspace's own board and no other. */}
            <Section title={INCOMING.title} testID="sec-apps">
              {applies(board, defaultBoard) ? <Apps channel={channel} /> : <p className="text-sm text-muted-foreground" data-testid="apps-team-only">{INCOMING.teamOnly}</p>}
            </Section>
          </>
        ) : null}
      </Page>
    </Screen>
  );
}
