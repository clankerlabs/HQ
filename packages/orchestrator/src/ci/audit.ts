/**
 * CI audit: where does a job's time go, at p50 and p95? (`orchestrator ci audit`,
 * docs/ci-speed.md.) One copy, in the library: every repository that wants the
 * numbers runs this verb and keeps no script of its own.
 *
 * Every completed job is split into three buckets, from the GitHub Actions REST
 * API (`GET /actions/runs/{id}/jobs` carries per-step timestamps):
 *
 *   waiting   created_at to started_at         (queue time for a runner)
 *   setup     steps that get the job ready     (set up, checkout, setup-*, cache,
 *                                               install, containers) and nothing else
 *   running   the rest of the job              (the checks themselves)
 *
 * plus `teardown` (post steps, complete job), reported but small. The biggest
 * bucket is the one to fix first. The token is a `GITHUB_TOKEN` that may read the
 * repository's Actions runs (`actions: read`), never a new secret; nothing is written.
 */

/** A timestamp of the REST API: ISO 8601, or absent when the thing never happened. */
type Timestamp = string | null | undefined;

/** One step of a job, as `GET /actions/runs/{id}/jobs` lists it. */
interface Step {
  name: string;
  conclusion?: string | null;
  started_at?: Timestamp;
  completed_at?: Timestamp;
}

/** One job of a run, with its steps. */
interface Job {
  name: string;
  conclusion?: string | null;
  created_at?: Timestamp;
  started_at?: Timestamp;
  completed_at?: Timestamp;
  steps?: Step[];
}

/** One workflow run; `jobs` is filled in by `fetchRuns` (or already there in a fixture). */
export interface Run {
  id?: number;
  conclusion?: string | null;
  created_at?: Timestamp;
  run_started_at?: Timestamp;
  updated_at?: Timestamp;
  jobs?: Job[];
}

/** One job split into its buckets, in seconds. */
interface JobTimes {
  name: string;
  waiting: number | null;
  setup: number;
  teardown: number;
  running: number;
  total: number;
  steps: { name: string; seconds: number }[];
}

interface Percentiles {
  p50: number | null;
  p95: number | null;
}

const BUCKETS = ["waiting", "setup", "running"] as const;
type Bucket = (typeof BUCKETS)[number];

interface JobSummary {
  name: string;
  n: number;
  waiting: Percentiles;
  setup: Percentiles;
  running: Percentiles;
  teardown: Percentiles;
  total: Percentiles;
  biggest: Bucket;
}

interface StepSummary extends Percentiles {
  job: string;
  name: string;
  n: number;
}

export interface AuditResult {
  runs: { n: number; wall: Percentiles; queue: Percentiles };
  jobs: JobSummary[];
  steps: StepSummary[];
  biggest: Bucket;
}

/** Steps that make the job ready. Matched on the step name, anywhere in the job. */
const SETUP_STEP =
  /^(set up job|initialize containers|checkout|set ?up |setup |cache |restore |install |guard lockfile|run actions\/)/i;
/** Steps that only tear the job down. */
const TEARDOWN_STEP = /^(post |complete job|stop containers)/i;

const span = (from: string, to: string): number =>
  Math.max(0, (Date.parse(to) - Date.parse(from)) / 1000);

const seconds = (from: Timestamp, to: Timestamp): number | null =>
  from && to ? span(from, to) : null;

/** A missing time counts as zero wherever times are compared or added up. */
const orZero = (value: number | null | undefined): number => value ?? 0;

/** Nearest-rank percentile of a list of numbers. */
export function percentile(
  values: (number | null)[],
  p: number,
): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => orZero(a) - orZero(b));
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

/** One job to its buckets, or null when it never ran (skipped) or has no times. */
function classifyJob(job: Job): JobTimes | null {
  if (!job.started_at || !job.completed_at) return null;
  if (job.conclusion === "skipped" || job.conclusion === "cancelled")
    return null;
  const waiting = seconds(job.created_at, job.started_at);
  const total = span(job.started_at, job.completed_at);
  let setup = 0;
  let teardown = 0;
  const steps: JobTimes["steps"] = [];
  for (const step of job.steps ?? []) {
    const took = seconds(step.started_at, step.completed_at);
    if (took === null || step.conclusion === "skipped") continue;
    steps.push({ name: step.name, seconds: took });
    if (TEARDOWN_STEP.test(step.name)) teardown += took;
    else if (SETUP_STEP.test(step.name)) setup += took;
  }
  return {
    name: job.name,
    waiting,
    setup,
    teardown,
    running: Math.max(0, total - setup - teardown),
    total,
    steps,
  };
}

const summarize = (values: (number | null)[]): Percentiles => ({
  p50: percentile(values, 50),
  p95: percentile(values, 95),
});

/** The bucket with the largest value under `of`; the first on a tie, as the sort is stable. */
const largest = (of: (b: Bucket) => number): Bucket =>
  [...BUCKETS].sort((a, b) => of(b) - of(a))[0] ?? "running";

/** Runs (each with a `jobs` array) to per-job, per-step and per-run percentiles. */
export function analyze(runs: Run[]): AuditResult {
  const byJob = new Map<string, JobTimes[]>();
  const byStep = new Map<string, number[]>();
  const wall: number[] = [];
  const queue: number[] = [];
  for (const run of runs) {
    if (run.conclusion === "cancelled" || run.conclusion === "skipped")
      continue;
    const w = seconds(run.run_started_at ?? run.created_at, run.updated_at);
    if (w !== null) wall.push(w);
    const q = seconds(run.created_at, run.run_started_at);
    if (q !== null) queue.push(q);
    for (const job of run.jobs ?? []) {
      const c = classifyJob(job);
      if (!c) continue;
      const row = byJob.get(c.name) ?? [];
      row.push(c);
      byJob.set(c.name, row);
      for (const s of c.steps) {
        const key = `${c.name}\u0000${s.name}`;
        const list = byStep.get(key) ?? [];
        list.push(s.seconds);
        byStep.set(key, list);
      }
    }
  }
  const jobs = [...byJob.entries()]
    .map(([name, rows]): JobSummary => {
      const buckets = {
        waiting: summarize(rows.map((r) => r.waiting)),
        setup: summarize(rows.map((r) => r.setup)),
        running: summarize(rows.map((r) => r.running)),
        teardown: summarize(rows.map((r) => r.teardown)),
        total: summarize(rows.map((r) => r.total)),
      };
      const biggest = largest((b) => orZero(buckets[b].p95));
      return { name, n: rows.length, ...buckets, biggest };
    })
    .sort((a, b) => orZero(b.total.p95) - orZero(a.total.p95));
  const steps = [...byStep.entries()]
    .map(([key, list]): StepSummary => {
      const [job = "", name = ""] = key.split("\u0000");
      return { job, name, n: list.length, ...summarize(list) };
    })
    .sort((a, b) => orZero(b.p95) - orZero(a.p95));
  const bucketTotals: Record<Bucket, number> = {
    waiting: 0,
    setup: 0,
    running: 0,
  };
  for (const j of jobs)
    for (const k of BUCKETS) bucketTotals[k] += orZero(j[k].p50);
  return {
    runs: { n: wall.length, wall: summarize(wall), queue: summarize(queue) },
    jobs,
    steps,
    biggest: largest((b) => bucketTotals[b]),
  };
}

const fmt = (s: number | null): string =>
  s === null
    ? "-"
    : s >= 60
      ? `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`
      : `${Math.round(s)}s`;
const pair = (b: Percentiles): string => `${fmt(b.p50)} / ${fmt(b.p95)}`;

/** The result as markdown: the table to paste into docs/ci-speed.md. */
export function render(
  result: AuditResult,
  { topSteps = 12 }: { topSteps?: number } = {},
): string {
  const lines = [
    `Runs: ${result.runs.n}. Wall time p50 / p95: ${pair(result.runs.wall)}. Run queue p50 / p95: ${pair(result.runs.queue)}.`,
    `Biggest bucket by summed p50 across jobs: **${result.biggest}**.`,
    "",
    "| Job | n | Waiting | Setup | Running | Total | Biggest |",
    "| --- | ---: | --- | --- | --- | --- | --- |",
    ...result.jobs.map(
      (j) =>
        `| ${j.name} | ${j.n} | ${pair(j.waiting)} | ${pair(j.setup)} | ${pair(j.running)} | ${pair(j.total)} | ${j.biggest} |`,
    ),
    "",
    `Slowest steps (p50 / p95):`,
    "",
    "| Job | Step | n | p50 / p95 |",
    "| --- | --- | ---: | --- |",
    ...result.steps
      .slice(0, topSteps)
      .map((s) => `| ${s.job} | ${s.name} | ${s.n} | ${pair(s)} |`),
  ];
  return lines.join("\n");
}

async function api<Body>(
  fetchImpl: typeof fetch,
  path: string,
  token: string,
): Promise<Body> {
  const res = await fetchImpl(`https://api.github.com${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!res.ok)
    throw new Error(
      `GET ${path} answered ${res.status}: ${(await res.text()).slice(0, 200)}`,
    );
  return (await res.json()) as Body;
}

/** Which runs to read, and with which token. */
export interface FetchOptions {
  repo: string;
  workflows: string[];
  limit: number;
  branch?: string | undefined;
  event?: string | undefined;
  token: string;
  fetch?: typeof fetch;
}

/** The last `limit` completed runs of the given workflow files, each with its jobs. */
export async function fetchRuns(o: FetchOptions): Promise<Run[]> {
  const fetchImpl = o.fetch ?? fetch;
  const runs: Run[] = [];
  for (const workflow of o.workflows.length ? o.workflows : [null]) {
    const base = workflow
      ? `/repos/${o.repo}/actions/workflows/${workflow}/runs`
      : `/repos/${o.repo}/actions/runs`;
    for (let page = 1; runs.length < o.limit; page++) {
      const q = new URLSearchParams({
        status: "completed",
        per_page: "100",
        page: String(page),
      });
      if (o.branch) q.set("branch", o.branch);
      if (o.event) q.set("event", o.event);
      const { workflow_runs: batch } = await api<{ workflow_runs: Run[] }>(
        fetchImpl,
        `${base}?${q}`,
        o.token,
      );
      if (!batch.length) break;
      runs.push(...batch);
    }
  }
  const picked = runs.slice(0, o.limit);
  const queue = [...picked];
  const workers = Array.from({ length: 6 }, async () => {
    for (let run = queue.shift(); run; run = queue.shift()) {
      const { jobs } = await api<{ jobs: Job[] }>(
        fetchImpl,
        `/repos/${o.repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
        o.token,
      );
      run.jobs = jobs;
    }
  });
  await Promise.all(workers);
  return picked;
}
