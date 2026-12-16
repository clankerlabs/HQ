// src/overview.ts -- the workspace's numbers (gateway GET /overview) as plain
// sentences and a few figures a person can act on. Pure: no React, no DOM.

import { changesLine } from './diff.ts';
import { ownerOf } from './chat-store.ts';
import { duration, plural } from './view.ts';

/** The totals of a period (every figure may be missing: an older gateway, a period with no runs). */
interface OverviewTotals {
  readonly runs?: number;
  readonly done?: number;
  readonly failed?: number;
  readonly minutes?: number;
  readonly added?: number;
  readonly removed?: number;
  readonly commits?: number;
  readonly tokens?: number | null;
  readonly tokens_reported?: number;
}

/** Something that needs a look: a run that failed, a repository out of step or out of date. */
export interface AttentionEntry {
  readonly kind: string;
  readonly agent: string;
  readonly at?: number;
  readonly where?: string | null;
  readonly error?: string | null;
  readonly repo?: string;
  readonly behind?: number;
  readonly ahead?: number;
  readonly conversation?: string;
}

/** A finished run of the period. */
export interface RecentRun {
  readonly run?: string;
  readonly agent: string;
  readonly at?: number;
  readonly state: string;
  readonly where?: string | null;
  readonly duration_ms?: number;
  readonly files?: number;
  readonly added?: number;
  readonly removed?: number;
  readonly conversation?: string;
}

/** One day of the period. */
export interface DayStat {
  readonly day: number | string;
  readonly runs: number;
  readonly failed?: number;
  readonly commits?: number;
}

/** The workspace's numbers (gateway `GET /overview`). */
export interface Overview {
  readonly totals?: OverviewTotals | null;
  readonly attention_total?: number;
  readonly attention?: readonly AttentionEntry[];
  readonly byDay?: readonly DayStat[];
  readonly recent?: readonly RecentRun[];
}

/** How a line names an agent: `name` is how an agent reads, `me` is my login. */
export interface AgentNameOptions {
  readonly name?: (id: string) => string;
  readonly me?: string | null;
}

/** One figure: a label, its value and what it counts. */
export interface Figure {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly sub: string;
}

/** One day as a bar: `h` is 0..1 of the busiest day. */
export interface Bar {
  readonly day: number | string;
  readonly label: string;
  readonly runs: number;
  readonly failed: number | undefined;
  readonly h: number;
  readonly title: string;
}

/** An attention item as a sentence. */
export interface AttentionLine {
  readonly key: string;
  readonly kind: string;
  readonly agent: string;
  readonly repo?: string;
  readonly tone: 'bad' | 'warn';
  readonly title: string;
  readonly detail: string | null;
  readonly next?: string;
  readonly at: number | undefined;
}

/** A finished run as one line. */
export interface RecentLine {
  readonly key: string;
  readonly state: string;
  readonly title: string;
  readonly detail: string | null;
  readonly review: boolean;
  readonly at: number | undefined;
}

/** The reader's UTC offset in minutes, the way the gateway wants it (UTC+2 is 120). */
export const tzOffset = (): number => -new Date().getTimezoneOffset();

/** 950 -> "950", 12_400 -> "12k", 3_100_000 -> "3.1M". */
export function compact(n: number | null | undefined): string {
  const v = Math.max(0, Math.round(Number(n) || 0));
  const one = (x: number, unit: string): string => `${x.toFixed(x < 10 ? 1 : 0).replace(/\.0$/, '')}${unit}`;
  if (v < 1000) return String(v);
  // 999_999 must read "1M", not "1000k": round first, then pick the unit.
  if (Math.round(v / 1000) < 1000) return one(v / 1000, 'k');
  return one(v / 1_000_000, 'M');
}

/** Minutes as a duration; nothing at all as "under a minute". */
const worked = (minutes: number): string => (minutes > 0 ? duration(minutes * 60_000) : 'under a minute');

/** "Your Claude Code" / "ada's Claude Code": whose agent, in words. */
export function agentName(id: string, { name = (x) => x, me = null }: AgentNameOptions = {}): string {
  const owner = ownerOf(id);
  return `${owner === me ? 'Your' : `${owner}'s`} ${name(id)}`;
}

/** The one sentence at the top: how the period went. */
export function headline(o: Pick<Overview, 'totals' | 'attention_total'> | null | undefined): string {
  const t = o && o.totals;
  if (!t || !t.runs) return 'No agent work in this period yet.';
  if (t.done === t.runs) return t.runs === 1 ? '1 task finished.' : `All ${t.runs} tasks finished.`;
  const n = o.attention_total || 0;
  return `${t.done} of ${plural(t.runs, 'task')} finished.${n ? ` ${n} ${n === 1 ? 'needs' : 'need'} a look.` : ''}`;
}

/**
 * The figures, in the order a person reads them. Each says only what the data
 * can back: tokens appear only when a run reported them ("unknown" is never
 * shown as "0"), and "changes shared" counts what was published to the
 * workspace, not every commit an agent made on its own machine.
 */
export function numbers(o: Pick<Overview, 'totals'> | null | undefined): Figure[] {
  const t: OverviewTotals = (o && o.totals) || {};
  const out: Figure[] = [
    { key: 'done', label: 'Tasks finished', value: String(t.done || 0), sub: t.runs ? `of ${t.runs}` : 'none yet' },
    { key: 'code', label: 'Lines changed', value: `+${compact(t.added)} −${compact(t.removed)}`, sub: 'added and removed' },
    { key: 'commits', label: 'Changes shared', value: String(t.commits || 0), sub: 'saved to the project' },
  ];
  if (t.minutes) out.push({ key: 'time', label: 'Agents worked', value: worked(t.minutes), sub: 'added up across agents' });
  if (t.tokens != null) {
    out.push({ key: 'tokens', label: 'AI usage', value: `${compact(t.tokens)} tokens`, sub: t.tokens_reported !== undefined && t.runs !== undefined && t.tokens_reported < t.runs ? `from ${t.tokens_reported} of ${t.runs} tasks` : 'all tasks' });
  }
  return out;
}

/** Per-day bars: the height (0..1) of the busiest day, how many tasks, how many did not finish. */
export function bars(byDay: readonly DayStat[] | null | undefined, { locale }: { locale?: string } = {}): Bar[] {
  const days = byDay || [];
  const peak = Math.max(1, ...days.map((d) => d.runs));
  const fmt = new Intl.DateTimeFormat(locale, { weekday: days.length > 7 ? undefined : 'short', day: days.length > 7 ? 'numeric' : undefined });
  return days.map((d) => ({
    day: d.day,
    label: fmt.format(new Date(d.day)),
    runs: d.runs,
    failed: d.failed,
    h: d.runs / peak,
    title: `${plural(d.runs, 'task')}${d.failed ? `, ${d.failed} not finished` : ''}${d.commits ? `, ${plural(d.commits, 'change')} shared` : ''}`,
  }));
}

/** An attention item as a title and a detail; null for a kind this app does not know. */
export function attentionLine(a: AttentionEntry, opts?: AgentNameOptions): AttentionLine | null {
  const who = agentName(a.agent, opts);
  if (a.kind === 'failed') {
    return { key: `failed-${a.agent}-${a.at}`, kind: a.kind, agent: a.agent, tone: 'bad', title: `${who} couldn't finish in ${a.where || 'a board thread'}`, detail: a.error ? `Reason: ${a.error}` : null, at: a.at };
  }
  if (a.kind === 'diverged') {
    return { key: `diverged-${a.agent}-${a.repo}`, kind: a.kind, agent: a.agent, repo: a.repo, tone: 'warn', title: `${a.repo} is out of step with the team's copy`, detail: `${who} and the team both changed it. Ask an agent to bring them together.`, at: a.at };
  }
  if (a.kind === 'behind') {
    return { key: `behind-${a.agent}-${a.repo}`, kind: a.kind, agent: a.agent, repo: a.repo, tone: 'warn', title: `${a.repo} is out of date for ${who}`, detail: `It is ${plural(a.behind ?? 0, 'change')} behind.`, next: ownerOf(a.agent) === (opts && opts.me) ? 'Ask it to bring the project up to date.' : `${ownerOf(a.agent)} can ask it to bring the project up to date.`, at: a.at };
  }
  return null;
}

/** A finished run as one line, and whether there is a change to review. */
export function recentLine(r: RecentRun, opts?: AgentNameOptions): RecentLine {
  const verb = r.state === 'failed' ? "couldn't finish" : r.state === 'cancelled' ? 'was stopped' : 'finished';
  const parts: string[] = [];
  if (r.duration_ms) parts.push(duration(Math.max(60_000, r.duration_ms)));
  if (r.files) parts.push(changesLine({ files: r.files, added: r.added, removed: r.removed }));
  return {
    key: `${r.run || r.agent}-${r.at}`,
    state: r.state,
    title: `${agentName(r.agent, opts)} ${verb} in ${r.where || 'a board thread'}`,
    detail: parts.join(' · ') || null,
    review: r.files !== undefined && r.files > 0,
    at: r.at,
  };
}
