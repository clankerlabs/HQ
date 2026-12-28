// src/app/Agents.tsx -- who works here: one card per agent (whose it is, what it is doing) and nothing that
// is somewhere else. A question an agent asks is answered in the Inbox: the card says one is waiting and goes
// there. What it made is in Work.
//
// Your own agent's card also opens a chat with it, and holds what only a developer needs, closed: its dev URL
// and its log. A project that is out of step stands on the card of the agent that has it, with "Ask about
// this". Under the cards: one line where your agents cannot use a service yet (src/app/Connections.tsx), and,
// closed, every repository.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Bot, ChevronRight, ExternalLink, Loader, TriangleExclamationPoint } from 'lucide-react';
import { toast } from 'sonner';

import { Badge, Button, Segmented, StatePanel } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import type { AgentRow } from '@/chat-store.ts';
import type { AgentLogLine, Message } from '@/api.ts';
import { attentionDraft } from '@/ask.ts';
import type { AskItem } from '@/inbox.ts';
import { attentionLine, headline, tzOffset, type AttentionLine, type Overview } from '@/overview.ts';
import { nextRead, unread, type ReadSnapshot } from '@/read.machine.ts';
import { ago, boardPath, reposOf } from '@/view.ts';
import { idleSwitch, nextSwitch } from '@/dev-switch.machine.ts';
import { singleFlight } from '@/single-flight.ts';
import { AGENTS, CHAT, DETAILS } from '@/copy.ts';
import { setupUrl } from '@/chat/FirstRun.tsx';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Who } from '@/chat/Identity.tsx';
import { RepoStatus } from '@/chat/Repos.tsx';
import { useApp } from './AppContext.tsx';
import { ConnectionsNotice } from './Connections.tsx';
import { boardAt, messageOf, useNow } from './hooks.ts';
import { Page, Screen } from './Screen.tsx';
import { useAsk } from './useAsk.ts';
import { useRead } from './useRead.ts';
import { useWaiting } from './useWaiting.ts';

const LOG_POLL_MS = 4000;

/** The dev containers of an agent's home: what its dev URL shows, and what it can show instead. */
interface Pod {
  hostname?: string;
  selected?: string;
  members: { slug: string; name: string }[];
}
/** My agent that reports dev containers. */
type MineAgent = AgentRow & { pod: Pod };

const hasMembers = (g: AgentRow): g is MineAgent => !!g.pod && 'members' in g.pod && Array.isArray(g.pod.members) && g.pod.members.length > 0;

/** One line of an agent's log, as the gateway answers it (`GET /w/<ws>/agents/<id>/log`). */
interface LogLine {
  id: number;
  at: number | string;
  line: string;
}

const logLine = (l: AgentLogLine): LogLine => ({
  id: l.id,
  at: typeof l.at === 'number' || typeof l.at === 'string' ? l.at : NaN,
  line: typeof l.line === 'string' ? l.line : '',
});

function AgentLog({ id }: { id: string }) {
  const { api, workspace } = useApp();
  const [snap, setSnap] = useState<ReadSnapshot<LogLine[]>>(unread);
  const lines = snap.data ?? [];
  const last = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let stopped = false;
    last.current = 0;
    setSnap(unread);
    // One read at a time: a slow answer is not asked for again by the next tick.
    const read = singleFlight(async () => {
      setSnap((s) => nextRead(s, { type: 'read' }));
      try {
        const r = await api.agentLog(workspace, id, last.current);
        if (stopped) return;
        const fresh = ((r && r.lines) || []).map(logLine);
        const tail = fresh.at(-1);
        if (tail) last.current = tail.id;
        setSnap((s) => nextRead(s, { type: 'succeeded', data: (s.data ?? []).concat(fresh).slice(-300) }));
      } catch (e) {
        if (!stopped) setSnap((s) => nextRead(s, { type: 'thrown', error: e }));
      }
    });
    read();
    const t = setInterval(read, LOG_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [api, workspace, id]);
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines.length]);
  return (
    <div className="flex flex-col gap-2">
      <div ref={box} className="max-h-80 overflow-y-auto rounded-(--radius-control) border border-border bg-code p-2 font-mono text-[11px] leading-5" data-testid={`pod-log-${id}`}>
        {lines.length ? (
          lines.map((l) => (
            <div key={l.id} className="flex gap-2">
              <span className="shrink-0 text-dim tabular-nums">{new Date(l.at).toTimeString().slice(0, 8)}</span>
              <span className="min-w-0 break-words whitespace-pre-wrap text-body">{l.line}</span>
            </div>
          ))
        ) : (
          <span className="text-muted-foreground">{snap.state === 'failed' || snap.state === 'missing' ? messageOf(snap.error) : DETAILS.logEmpty}</span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{snap.state === 'stale' ? CHAT.outOfDate : DETAILS.logOwner}</p>
    </div>
  );
}

// The dev URL of my agent's home: what it shows, and the dev containers it can
// show instead. A switch is `/select <name>` written in that agent's own
// channel: the runner calls the pod's own factory-select, and its next
// heartbeat carries the new selection here.
function DevUrl({ agent }: { agent: MineAgent }) {
  const { state, askAgent, withdrawAgent } = useChat();
  const pod = agent.pod;
  // The switch is a machine (src/dev-switch.machine.ts): asked, waiting for the pod to show it, and after
  // 90 seconds "no change yet" with Cancel, which takes the queued request back.
  const [sw, setSw] = useState(idleSwitch);
  const now = useNow(2000);
  useEffect(() => {
    setSw((s) => nextSwitch(s, 'tick', { selected: pod.selected, now }));
  }, [pod.selected, now]);
  const going = sw.state === 'sending' || sw.state === 'waiting' ? sw.slug : null;
  const shown = pod.members.find((m) => m.slug === pod.selected);
  const online = agent.state !== 'offline';
  const withdraw = (request: Message | null | undefined) => {
    if (request) withdrawAgent(request).catch(() => {});
  };
  const pick = async (slug: string) => {
    const m = pod.members.find((x) => x.slug === slug);
    if (!m || m.slug === pod.selected) return;
    const next = nextSwitch(sw, 'pick', { slug: m.slug, now: Date.now() });
    if (next === sw) return; // already going
    withdraw(next.withdraw);
    setSw(next);
    try {
      const request = await askAgent(agent.member, `/select ${m.name}`);
      setSw((s) => nextSwitch(s, 'sent', { request, now: Date.now() }));
      toast(DETAILS.switching(pod.hostname || 'the dev URL', m.name));
    } catch (e) {
      setSw((s) => nextSwitch(s, 'send_failed'));
      toast(CHAT.actionFailed(messageOf(e) || String(e)));
    }
  };
  const cancel = () => {
    const next = nextSwitch(sw, 'cancel');
    withdraw(next.withdraw);
    setSw(next);
  };
  return (
    <div className="flex flex-col gap-3" data-testid={`pod-devurl-${agent.member}`}>
      <div className="flex flex-wrap items-center gap-2">
        {pod.hostname ? (
          <a href={`https://${pod.hostname}`} target="_blank" rel="noopener noreferrer" className="tap-row flex min-w-0 items-center gap-1.5 font-mono text-sm text-primary hover:underline" data-testid="pod-devurl-link">
            <span className="truncate">{pod.hostname}</span>
            <ExternalLink className="size-3.5 shrink-0" />
          </a>
        ) : null}
      </div>
      <div className="flex items-baseline gap-2">
        <span className="label text-muted-foreground">{DETAILS.devUrlShows}</span>
        <span className="font-mono text-sm font-semibold" data-testid="pod-devurl-shown">{shown ? shown.name : pod.selected || '—'}</span>
      </div>
      {pod.members.length > 1 ? (
        <Segmented
          grid
          label={DETAILS.devUrl}
          testID="pod-select"
          value={pod.selected ?? ''}
          onChange={pick}
          disabled={!online}
          options={pod.members.map((m) => ({ value: m.slug, label: m.name, testID: m.name, title: m.slug, busy: going === m.slug, disabled: (!!going && going !== m.slug) || sw.state === 'no_change' }))}
        />
      ) : null}
      {sw.state === 'waiting' || sw.state === 'no_change' ? (
        <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="pod-switch-state" data-state={sw.state}>
          <span className={sw.state === 'no_change' ? 'text-warning' : 'text-muted-foreground'}>{sw.state === 'no_change' ? DETAILS.switchNoChange : DETAILS.switchWaiting}</span>
          <Button size="sm" variant="ghost" data-testid="pod-switch-cancel" onClick={cancel}>{CHAT.cancel}</Button>
        </div>
      ) : null}
      <p className="text-xs text-subtle-foreground">{online ? DETAILS.devUrlHint : `${DETAILS.devUrlHint} ${store.nameOf(state, agent.member)} is offline, so it cannot switch now.`}</p>
    </div>
  );
}

/** A closed panel. Its body is mounted only while open: the log polls, and nobody reads a closed one. */
function Folded({ title, count, testID, children }: { title: string; count?: number; testID: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="group overflow-clip rounded-(--radius-control) border border-border" data-testid={testID} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="label flex min-h-11 cursor-pointer items-center gap-2 px-3 text-muted-foreground select-none hover:bg-accent">
        <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" />
        {title}
        {count ? <span className="count">{count}</span> : null}
      </summary>
      {open ? <div className="flex flex-col gap-6 border-t border-border p-3">{children}</div> : null}
    </details>
  );
}

/** One part of an open panel: a heading, and no box inside the box. */
function Part({ title, testID, children }: { title: string; testID: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3" data-testid={testID}>
      <h3 className="eyebrow">{title}</h3>
      {children}
    </section>
  );
}

/** A project that is out of step for an agent, and what to do about it. */
function Look({ a }: { a: AttentionLine }) {
  const { ask, mine, available } = useAsk();
  return (
    <div className="flex items-start gap-3" data-testid="overview-attention-item">
      <TriangleExclamationPoint className="mt-0.5 size-4 shrink-0 text-warning" />
      <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
        <span className="text-sm">{a.title}</span>
        {a.detail ? <span className="text-xs break-words text-muted-foreground">{a.detail}</span> : null}
        {a.next ? <span className="text-xs text-muted-foreground" data-testid="overview-next">{a.next}</span> : null}
        {mine(a.agent) && available ? (
          <button type="button" onClick={() => ask(attentionDraft(a), a.agent)} className="link-action" data-testid="overview-ask-item">{CHAT.askAbout}</button>
        ) : null}
      </span>
    </div>
  );
}

interface AgentCardProps {
  g: AgentRow;
  mine: boolean;
  now: number;
  /** How many of its questions wait for me. */
  waiting: number;
  looks: AttentionLine[];
}

function AgentCard({ g, mine, now, waiting, looks }: AgentCardProps) {
  const { state, me, board, defaultBoard } = useChat();
  const { navigate } = useApp();
  const card = store.cardOf(state, g.member);
  return (
    <div className="flex flex-col gap-3 rounded-(--radius-panel) border border-border bg-card p-4" data-testid={`pod-agent-${g.member}`}>
      <div className="flex items-start gap-3">
        <Who id={g.member} size="size-10" status={g.state} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{store.nameOf(state, g.member)}</span>
            <Badge variant={g.state === 'active' ? 'success' : g.state === 'working' ? 'warning' : 'secondary'}>{CHAT.agentStatus[g.state] || g.state}</Badge>
            {mine && g.auth === 'needed' ? <Badge variant="warning">{CHAT.signInNeeded}</Badge> : null}
          </div>
          <span className="meta text-muted-foreground">
            {[store.whoseOf(g.member, me), store.harnessName(g.harness) !== store.nameOf(state, g.member) ? store.harnessName(g.harness) : null, card && card.version ? `v${card.version}` : null, g.last_seen ? ago(now, g.last_seen) : null].filter(Boolean).join(' · ')}
          </span>
        </div>
        {mine && defaultBoard ? (
          <Button size="sm" variant="outline" onClick={() => navigate(boardPath(defaultBoard, { channel: store.agentChannel(g.member) }))} data-testid={`agent-message-${g.member}`}>{AGENTS.message}</Button>
        ) : null}
      </div>
      {g.state === 'working' && g.task ? (
        <div className="flex items-center gap-1.5 font-mono text-xs text-warning" data-testid={`pod-agent-${g.member}-task`}>
          <Loader className="size-3.5 shrink-0 animate-spin" />
          <span className="truncate">{g.task}</span>
        </div>
      ) : null}
      {card && card.description ? <p className="text-xs text-subtle-foreground">{card.description}</p> : null}
      {waiting ? (
        <div className="flex items-center gap-3 border-l-2 border-l-primary bg-primary/5 p-3" data-testid={`agent-waiting-${g.member}`}>
          <span className="min-w-0 flex-1 text-sm font-medium">{AGENTS.waiting(waiting)}</span>
          <Button size="sm" onClick={() => navigate(boardAt(board, { page: 'inbox' }))} data-testid={`agent-inbox-${g.member}`}>{AGENTS.toInbox}</Button>
        </div>
      ) : null}
      {looks.map((a) => <Look key={a.key} a={a} />)}
      {mine ? (
        <Folded title={DETAILS.title} testID={`agent-details-${g.member}`}>
          {hasMembers(g) ? (
            <Part title={DETAILS.devUrl} testID="pod-devurl">
              <DevUrl agent={g} />
            </Part>
          ) : null}
          <Part title={DETAILS.log} testID="pod-log">
            <AgentLog id={g.member} />
          </Part>
        </Folded>
      ) : null}
    </div>
  );
}

const isAsk = (i: { kind: string }): i is AskItem => i.kind === 'ask' || i.kind === 'login';

export function Agents() {
  const { api, workspace } = useApp();
  const { state, me, snapshot, workTick } = useChat();
  const { mine } = useAsk();
  const now = useNow(15000);
  const asks = useWaiting().here.filter(isAsk);
  // The gateway's numbers, read field by field by src/overview.ts: the answer is that module's `Overview`.
  const overview = useRead(async () => (await api.overview(workspace, { days: 7, tz: tzOffset() })) as Overview, [api, workspace], [workTick]).data;
  // Mine first, then whoever is working, then online, then the rest.
  const rank = (g: AgentRow) => (mine(g.member) ? 0 : g.state === 'working' ? 1 : g.state === 'offline' ? 3 : 2);
  const team = Object.values(state.agents).filter((g) => store.isAgent(g.member)).sort((a, b) => rank(a) - rank(b) || a.member.localeCompare(b.member));
  const repos = reposOf(snapshot);
  // A run that failed is in the Inbox and in History: here only what is about an agent's projects.
  const looks = ((overview && overview.attention) || []).filter((a) => a.kind !== 'failed').map((a) => attentionLine(a, { name: (id) => store.nameOf(state, id), me })).filter((a): a is AttentionLine => a !== null);
  const of = (agent: string, member: string) => store.handleOf(agent) === store.handleOf(member);
  const elsewhere = looks.filter((a) => !team.some((g) => of(a.agent, g.member)));

  return (
    <Screen title={AGENTS.title} back={null} testID="agents">
      <Page>
        {overview && overview.totals && overview.totals.runs ? <p className="text-sm text-muted-foreground" data-testid="agents-headline">{headline(overview)}</p> : null}
        <div className="flex flex-col gap-3" data-testid="pod-agents">
          {team.length ? (
            team.map((g) => <AgentCard key={g.member} g={g} mine={mine(g.member)} now={now} waiting={asks.filter((i) => of(i.agent, g.member)).length} looks={looks.filter((a) => of(a.agent, g.member))} />)
          ) : (
            <StatePanel
              testID="agents-empty"
              className="h-auto flex-none py-8"
              icon={<Bot className="size-8 text-muted-foreground" />}
              title={AGENTS.empty}
              body={AGENTS.emptyBody}
              actions={setupUrl() ? [{ label: CHAT.startPod, variant: 'default', testID: 'agents-setup', onPress: () => globalThis.open(setupUrl(), '_blank', 'noopener') }] : []}
            />
          )}
        </div>
        {me ? <ConnectionsNotice /> : null}
        {elsewhere.map((a) => <Look key={a.key} a={a} />)}
        <Folded title={DETAILS.repos} count={repos.length} testID="repos-details">
          <div className="flex flex-col gap-4" data-testid="pod-repos">
            {repos.length ? repos.map((r) => <RepoStatus key={r.name} r={r} testID={`pod-repo-${r.name}`} />) : <p className="text-sm text-muted-foreground">{DETAILS.noRepos}</p>}
          </div>
        </Folded>
      </Page>
    </Screen>
  );
}
