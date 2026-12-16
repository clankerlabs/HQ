// src/app/Agents.tsx -- the agents, in one screen of three views (a tab root):
//
//   Now      each agent as a card: who it is, what it is doing, a question
//            waiting on you (answered right there), and for your own agent the
//            dev URL; one line where your agents cannot use a service yet
//            (src/app/Connections.tsx; the card is on You, under Permissions); what needs a look; and, closed,
//            the repositories and your agent's log.
//   Reviews  the reviews of the workspace: what needs you, the open ones, the
//            closed ones (src/review/Reviews.tsx); a row opens /reviews/:id.
//   History  what happened: runs, pushes and reviews, newest first and live
//            (gateway GET /activity), the system events only when asked for.
//            A review's line opens the review.
//
// `?tab=now|reviews|history` picks the view (the old /pod, /overview, /review and
// /activity addresses land here; `?tab=changes`, the view the reviews replaced, lands on Reviews).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearch } from 'wouter';
import { Bot, CircleCheck, ChevronDown, ChevronRight, ExternalLink, GitBranch, GitPullRequest, Loader, Play, TriangleExclamationPoint, Upload, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';

import { Badge } from '@clankerlabs/common/ui';
import { Button } from '@clankerlabs/common/ui';
import { Label } from '@clankerlabs/common/ui';
import { Segmented } from '@clankerlabs/common/ui';
import { StatePanel } from '@clankerlabs/common/ui';
import { Switch } from '@clankerlabs/common/ui';
import { cn } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import type { AgentRow } from '@/chat-store.ts';
import { HEADLINE_TYPES, feed, foldFiles, type FeedLine } from '@/activity.ts';
import type { ActivityEvent, AgentLogLine, Message } from '@/api.ts';
import { attentionDraft } from '@/ask.ts';
import { inboxItems, type AskItem } from '@/inbox.ts';
import { attentionLine, headline, tzOffset, type AttentionLine, type Overview } from '@/overview.ts';
import { ago, reposOf } from '@/view.ts';
import { idleSwitch, nextSwitch } from '@/dev-switch.machine.ts';
import { singleFlight } from '@/single-flight.ts';
import { AGENTS, CHAT, DETAILS } from '@/copy.ts';
import { setupUrl, useStartAction } from '@/chat/FirstRun.tsx';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Who } from '@/chat/Identity.tsx';
import { RepoStatus } from '@/chat/Repos.tsx';
import { ReviewsList } from '@/review/Reviews.tsx';
import { useApp } from './AppContext.tsx';
import { ConnectionsNotice } from './Connections.tsx';
import { Decide } from './Decide.tsx';
import { messageOf, useNow } from './hooks.ts';
import { Page, Screen, List, Section } from './Screen.tsx';
import { useAsk } from './useAsk.ts';
import { useWorkData } from './useWorkData.ts';

const TABS = ['now', 'reviews', 'history'] as const;
type Tab = (typeof TABS)[number];
const isTab = (v: string | null): v is Tab => TABS.some((t) => t === v);
const LOG_POLL_MS = 4000;
const linkCls = 'link-action';
const TONE: Record<string, string> = { bad: 'text-destructive', warn: 'text-warning', good: 'text-success' };

/** The dev containers of an agent's home: what its dev URL shows, and what it can show instead. */
interface Pod {
  hostname?: string;
  selected?: string;
  members: { slug: string; name: string }[];
}
/** My agent that reports dev containers. */
type MineAgent = AgentRow & { pod: Pod };

const hasMembers = (g: AgentRow): g is MineAgent => !!g.pod && 'members' in g.pod && Array.isArray(g.pod.members) && g.pod.members.length > 0;


// ---- Now ---------------------------------------------------------------------------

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
  const [lines, setLines] = useState<LogLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const last = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let stopped = false;
    last.current = 0;
    setLines([]);
    // One read at a time: a slow answer is not asked for again by the next tick.
    const read = singleFlight(async () => {
      try {
        const r = await api.agentLog(workspace, id, last.current);
        if (stopped) return;
        const fresh = ((r && r.lines) || []).map(logLine);
        const tail = fresh.at(-1);
        if (tail) {
          last.current = tail.id;
          setLines((prev) => prev.concat(fresh).slice(-300));
        }
        setError(null);
      } catch (e) {
        if (!stopped) setError(messageOf(e));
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
      <div ref={box} className="max-h-80 overflow-y-auto border border-border bg-code p-2 font-mono text-[11px] leading-5" data-testid={`pod-log-${id}`}>
        {lines.length ? (
          lines.map((l) => (
            <div key={l.id} className="flex gap-2">
              <span className="shrink-0 text-dim tabular-nums">{new Date(l.at).toTimeString().slice(0, 8)}</span>
              <span className="min-w-0 break-words whitespace-pre-wrap text-body">{l.line}</span>
            </div>
          ))
        ) : (
          <span className="text-muted-foreground">{error || DETAILS.logEmpty}</span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{DETAILS.logOwner}</p>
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
          <a href={`https://${pod.hostname}`} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-1.5 font-mono text-sm text-primary hover:underline" data-testid="pod-devurl-link">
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

// One agent as the team sees it: whose, what it is doing now, a question waiting
// on its owner (answered here), and -- the owner's own -- the dev URL.
function AgentCard({ g, now, asks }: { g: AgentRow; now: number; asks: AskItem[] }) {
  const { state, me } = useChat();
  const card = store.cardOf(state, g.member);
  const mine = store.ownerOf(g.member).toLowerCase() === String(me || '').toLowerCase();
  return (
    <div className="flex flex-col gap-3 border border-border bg-card p-4" data-testid={`pod-agent-${g.member}`}>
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
      </div>
      {g.state === 'working' && g.task ? (
        <div className="flex items-center gap-1.5 font-mono text-xs text-warning" data-testid={`pod-agent-${g.member}-task`}>
          <Loader className="size-3.5 shrink-0 animate-spin" />
          <span className="truncate">{g.task}</span>
        </div>
      ) : null}
      {card && card.description ? <p className="text-xs text-subtle-foreground">{card.description}</p> : null}
      {asks.map((i) => (
        <div key={i.id} className="flex flex-col gap-2 border-l-2 border-l-primary bg-primary/5 p-3" data-testid={`agent-ask-${g.member}`}>
          <span className="text-sm font-medium">{AGENTS.asks}</span>
          <Decide ask={i.ask} id={`agent-${i.id}`} />
        </div>
      ))}
    </div>
  );
}

// One line of "needs a look": an icon, what is wrong, when, and what to do about it.
interface LookRowProps {
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  at?: number;
  now: number;
  actions?: ReactNode;
  testID?: string;
}

function LookRow({ icon, title, detail, at, now, actions, testID }: LookRowProps) {
  return (
    <div className="flex flex-col gap-1 border-b border-border pb-3 last:border-b-0 last:pb-0" data-testid={testID}>
      <div className="flex items-start gap-3 text-left">
        {icon}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm">{title}</span>
          {detail ? <span className="text-xs break-words text-muted-foreground">{detail}</span> : null}
        </span>
        <time className="meta shrink-0 text-muted-foreground">{ago(now, at)}</time>
      </div>
      {actions ? <div className="pl-7">{actions}</div> : null}
    </div>
  );
}

function Now() {
  const { api, workspace } = useApp();
  const { state, me, snapshot, sidebar } = useChat();
  const { ask, mine, available } = useAsk();
  const now = useNow(15000);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [logOf, setLogOf] = useState<string | null>(null);
  // The gateway's numbers, read field by field by src/overview.ts: the answer is that module's `Overview`.
  const overview = useWorkData(async () => (await api.overview(workspace, { days: 7, tz: tzOffset() })) as Overview, [api, workspace]).data;
  const mineAgents = sidebar.myAgents;
  // Mine first, then whoever is working, then online, then the rest.
  const rank = (g: AgentRow) => (store.ownerOf(g.member).toLowerCase() === String(me || '').toLowerCase() ? 0 : g.state === 'working' ? 1 : g.state === 'offline' ? 3 : 2);
  const team = Object.values(state.agents).filter((g) => store.isAgent(g.member)).sort((a, b) => rank(a) - rank(b) || a.member.localeCompare(b.member));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const waiting = useMemo(() => inboxItems(state, now).filter((i): i is AskItem => i.kind === 'ask'), [state.me, state.messages, state.summaries, state.mentions, state.agents, now]);
  const shown = logOf || mineAgents[0]?.member || null;
  const repos = reposOf(snapshot);
  const opts = { name: (id: string) => store.nameOf(state, id), me };
  const attention = overview ? (overview.attention ?? []).map((a) => attentionLine(a, opts)).filter((a): a is AttentionLine => a !== null) : [];

  return (
    <Page>
      {overview && overview.totals && overview.totals.runs ? <p className="text-sm text-muted-foreground" data-testid="agents-headline">{headline(overview)}</p> : null}

      <div className="flex flex-col gap-3" data-testid="pod-agents">
        {team.length ? (
          team.map((g) => <AgentCard key={g.member} g={g} now={now} asks={waiting.filter((i) => store.handleOf(i.agent) === store.handleOf(g.member))} />)
        ) : (
          <StatePanel
            testID="agents-now-empty"
            className="h-auto flex-none py-8"
            icon={<Bot className="size-8 text-muted-foreground" />}
            title={AGENTS.nowEmpty}
            body={AGENTS.nowEmptyBody}
            actions={setupUrl() ? [{ label: CHAT.startPod, variant: 'default', testID: 'agents-setup', onPress: () => globalThis.open(setupUrl(), '_blank', 'noopener') }] : []}
          />
        )}
      </div>

      {me ? <ConnectionsNotice /> : null}

      {attention.length ? (
        <Section title={CHAT.overviewAttention} testID="overview-attention">
          {attention.map((a) => (
            <LookRow
              key={a.key}
              testID="overview-attention-item"
              icon={<TriangleExclamationPoint className={cn('mt-0.5 size-4 shrink-0', TONE[a.tone])} />}
              title={a.title}
              detail={a.detail}
              at={a.at}
              now={now}
              actions={
                a.next || mine(a.agent) ? (
                  <span className="mt-1 flex flex-col items-start gap-1">
                    {a.next ? <span className="text-xs text-muted-foreground" data-testid="overview-next">{a.next}</span> : null}
                    {mine(a.agent) && available ? (
                      <button type="button" onClick={() => ask(attentionDraft(a), a.agent)} className={linkCls} data-testid="overview-ask-item">{CHAT.askAbout}</button>
                    ) : null}
                  </span>
                ) : null
              }
            />
          ))}
        </Section>
      ) : null}

      {/* Mounted only while open: the log polls, and nobody reads a closed panel. */}
      <details className="border border-border" data-testid="pod-details" onToggle={(e) => setDetailsOpen(e.currentTarget.open)}>
        <summary className="label flex min-h-11 cursor-pointer items-center px-3 text-muted-foreground select-none hover:bg-accent">{DETAILS.title}</summary>
        {detailsOpen ? (
          <div className="flex flex-col gap-6 border-t border-border p-3">
            {mineAgents.filter(hasMembers).map((g) => (
              <Section key={g.member} title={DETAILS.devUrl} testID="pod-devurl">
                <DevUrl agent={g} />
              </Section>
            ))}
            <Section title={DETAILS.repos} testID="pod-repos">
              {repos.length ? repos.map((r) => <RepoStatus key={r.name} r={r} testID={`pod-repo-${r.name}`} />) : <p className="text-sm text-muted-foreground">{DETAILS.noRepos}</p>}
            </Section>
            {!shown ? <p className="text-sm text-muted-foreground">{DETAILS.logNone}</p> : null}
            {shown ? (
              <Section title={DETAILS.log} testID="pod-log">
                {mineAgents.length > 1 ? <Segmented label={DETAILS.log} value={shown} onChange={setLogOf} options={mineAgents.map((g) => ({ value: g.member, label: store.nameOf(state, g.member) }))} /> : null}
                <AgentLog id={shown} />
              </Section>
            ) : null}
          </div>
        ) : null}
      </details>
    </Page>
  );
}

// ---- History -----------------------------------------------------------------------

const ICON: Record<string, LucideIcon> = { run: Play, done: CircleCheck, failed: TriangleExclamationPoint, push: Upload, repo: GitBranch, agent: Bot, review: GitPullRequest };
const ICON_TONE: Record<string, string> = { run: 'text-warning', done: 'text-success', failed: 'text-destructive', review: 'text-primary' };
const CHIPS = 12;

// A line's files: each as a chip, a crowded folder as one chip with its count that opens.
function FileChips({ line }: { line: FeedLine }) {
  const rows = useMemo(() => foldFiles(line.files), [line.files]);
  const [all, setAll] = useState(false);
  const [openFolders, setOpenFolders] = useState(() => new Set<string>());
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, CHIPS);
  const chip = 'meta border border-border px-1.5 text-muted-foreground';
  return (
    <div className="flex flex-wrap gap-1">
      {shown.map((r) =>
        r.folder ? (
          <span key={`dir-${r.folder}`} className="flex flex-wrap gap-1" data-testid="activity-folder">
            <button
              type="button"
              aria-expanded={openFolders.has(r.folder)}
              onClick={() => setOpenFolders((s) => (s.has(r.folder) ? new Set([...s].filter((f) => f !== r.folder)) : new Set(s).add(r.folder)))}
              className={cn(chip, 'flex items-center gap-1 hover:bg-accent')}
            >
              {openFolders.has(r.folder) ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
              {AGENTS.folderOpen(`${r.folder}/`, r.items.length)}
            </button>
            {openFolders.has(r.folder)
              ? r.items.slice(0, 200).map((f) => (
                  <span key={f} className={chip} data-testid="activity-file">{f}</span>
                ))
              : null}
          </span>
        ) : (
          <span key={r.file} className={chip} data-testid="activity-file">
            {r.file}
          </span>
        ),
      )}
      {!all && rows.length > CHIPS ? (
        <button type="button" onClick={() => setAll(true)} className="meta border border-border px-1.5 text-primary" data-testid="activity-files-more">{`+${rows.length - CHIPS}`}</button>
      ) : null}
    </div>
  );
}

function History() {
  const { api, workspace, navigate } = useApp();
  const { state, me, workTick, reviewTick } = useChat();
  const now = useNow(30000);
  const start = useStartAction();
  const [events, setEvents] = useState<ActivityEvent[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [system, setSystem] = useState(false);

  // The newest page, merged over what is shown (older pages stay): by seq,
  // newest first, each event once.
  const types = system ? '' : HEADLINE_TYPES;
  const loadNewest = useCallback(async () => {
    const r = await api.activity(workspace, 0, 50, types);
    const fresh = r.events || [];
    setEvents((prev) => {
      if (!prev) {
        setMore(!!r.more);
        return fresh;
      }
      const bySeq = new Map([...prev, ...fresh].map((e) => [e.seq, e]));
      return [...bySeq.values()].sort((a, b) => b.seq - a.seq);
    });
    setError(null);
  }, [api, workspace, types]);

  useEffect(() => {
    loadNewest().catch((e: unknown) => setError(messageOf(e)));
  }, [loadNewest, workTick, reviewTick]);

  const loadOlder = async () => {
    const last = events && events.at(-1);
    if (!last) return;
    try {
      const r = await api.activity(workspace, last.seq, 50, types);
      setEvents((prev) => [...(prev ?? []), ...(r.events || [])]);
      setMore(!!r.more);
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const lines = feed(events || [], { name: (id) => store.nameOf(state, id), me });
  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2.5">
        <Label htmlFor="activity-system" className="font-normal">{CHAT.activityPlumbing}</Label>
        <Switch id="activity-system" data-testid="activity-plumbing" checked={system} onCheckedChange={(on) => (setEvents(null), setSystem(on))} />
      </div>
      {events === null ? (
        error ? <StatePanel tone="error" title={error} /> : <StatePanel busy title={CHAT.loading} />
      ) : !lines.length ? (
        <StatePanel testID="activity-empty" title={CHAT.activityEmpty} body={AGENTS.historyEmptyBody} actions={[start]} />
      ) : (
        <List testID="activity">
          {lines.map((l) => {
            const Icon = ICON[l.icon] || Bot;
            const { link } = l;
            return (
              <li key={l.id} className="flex gap-3 border-b border-border px-4 py-3" data-testid={`activity-${l.icon}`}>
                <div className="relative shrink-0">
                  {l.who ? <Who id={l.who} size="size-8" /> : <div className="size-8 border border-border" />}
                  <Icon className={cn('absolute -right-1.5 -bottom-1.5 size-4 border border-border bg-background p-0.5', ICON_TONE[l.icon] || 'text-muted-foreground')} />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex items-baseline gap-2">
                    {link ? (
                      <button type="button" onClick={() => navigate(link)} className="min-w-0 flex-1 text-left text-sm hover:underline" data-testid="activity-link">{l.text}</button>
                    ) : (
                      <span className="min-w-0 flex-1 text-sm">{l.text}</span>
                    )}
                    <time className="meta shrink-0 text-muted-foreground">{ago(now, l.at)}</time>
                  </div>
                  {l.detail ? <p className="font-mono text-[11px] leading-5 whitespace-pre-line text-subtle-foreground">{l.detail}</p> : null}
                  <FileChips line={l} />
                </div>
              </li>
            );
          })}
          {more ? (
            <li className="flex justify-center p-4">
              <Button variant="outline" size="sm" onClick={loadOlder} data-testid="activity-more">{CHAT.activityMore}</Button>
            </li>
          ) : null}
        </List>
      )}
    </>
  );
}

// ---- the screen --------------------------------------------------------------------

export function Agents() {
  const { navigate } = useApp();
  const param = new URLSearchParams(useSearch()).get('tab');
  const tab: Tab = isTab(param) ? param : 'now';
  // The Changes view is gone; the reviews replaced it: an address that still names it lands there, and says so in the address.
  useEffect(() => {
    if (param === 'changes') navigate('/agents?tab=reviews', { replace: true });
  }, [param, navigate]);
  return (
    <Screen title={AGENTS.title} back={null} testID="agents">
      <div className="shrink-0 px-4 py-3">
        <Segmented grid label={AGENTS.tabsLabel} testID="agents-tabs" value={tab} onChange={(t) => navigate(`/agents?tab=${t}`, { replace: true })} options={TABS.map((t) => ({ value: t, label: AGENTS[t] }))} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col" data-testid={`agents-${tab}`}>
        {tab === 'now' ? <Now /> : tab === 'reviews' ? <ReviewsList /> : <History />}
      </div>
    </Screen>
  );
}
