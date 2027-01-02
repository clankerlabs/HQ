// src/team/my-agent.tsx -- your agent, behind its line in You: the preview address of its computer and what that shows, a
// project that is out of step ("Ask about this"), one line where it cannot use a service yet (connections.tsx), and,
// closed, its log and every project. What it is doing is on Home.

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronRight,
  ExternalLink,
  TriangleExclamationPoint,
} from "lucide-react";
import { toast } from "sonner";

import { Button, Segmented } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import type { AgentRow } from "@/chat/chat-store.ts";
import type { AgentLogLine, Message } from "@/api/answers.ts";
import { attentionDraft } from "@/chat/ask.ts";
import {
  attentionLine,
  tzOffset,
  type AttentionLine,
  type Overview,
} from "@/team/overview.ts";
import { nextRead, unread, type ReadSnapshot } from "@/app/read-lifecycle.ts";
import { reposOf } from "@/team/workspace.ts";
import { idleSwitch, nextSwitch } from "@/team/dev-switch-lifecycle.ts";
import { singleFlight } from "@/api/single-flight.ts";
import { nowTrying } from "@/review/trial.ts";
import { useTry } from "@/review/trial-view.tsx";
import { reviewPath } from "@/review/review.ts";
import { CHAT, DETAILS, REVIEWS, YOURS } from "@/copy/index.ts";
import { YOU } from "@/app/places.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { RepoStatus } from "@/team/repos.tsx";
import { useApp } from "../app/app-context.tsx";
import { AllowedSites } from "../connectors/address-ask.tsx";
import { ConnectionsNotice } from "../connectors/connections.tsx";
import { messageOf } from "@/api/failure.ts";
import { useNow } from "../app/hooks.ts";
import { Page, Screen } from "../app/screen.tsx";
import { useAsk } from "../chat/use-ask.ts";
import { useRead } from "../app/use-read.ts";

const LOG_POLL_MS = 4000;

/** The dev containers of an agent's home: what its dev URL shows, and what it can show instead. */
interface Pod {
  hostname?: string;
  selected?: string;
  members: { slug: string; name: string }[];
}
/** My agent that reports dev containers. */
type MineAgent = AgentRow & { pod: Pod };

const hasMembers = (g: AgentRow): g is MineAgent =>
  !!g.pod &&
  "members" in g.pod &&
  Array.isArray(g.pod.members) &&
  g.pod.members.length > 0;

/** One line of an agent's log, as the gateway answers it (`GET /w/<ws>/agents/<id>/log`). */
interface LogLine {
  id: number;
  at: number | string;
  line: string;
}

const logLine = (l: AgentLogLine): LogLine => ({
  id: l.id,
  at: typeof l.at === "number" || typeof l.at === "string" ? l.at : NaN,
  line: typeof l.line === "string" ? l.line : "",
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
      setSnap((s) => nextRead(s, { type: "read" }));
      try {
        const r = await api.agentLog(workspace, id, last.current);
        if (stopped) return;
        const fresh = ((r && r.lines) || []).map(logLine);
        const tail = fresh.at(-1);
        if (tail) last.current = tail.id;
        setSnap((s) =>
          nextRead(s, {
            type: "succeeded",
            data: (s.data ?? []).concat(fresh).slice(-300),
          }),
        );
      } catch (e) {
        if (!stopped) setSnap((s) => nextRead(s, { type: "thrown", error: e }));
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
      <div
        ref={box}
        className="max-h-80 overflow-y-auto rounded-(--radius-control) border border-border bg-code p-2 font-mono text-[11px] leading-5"
        data-testid={`pod-log-${id}`}
      >
        {lines.length ? (
          lines.map((l) => (
            <div key={l.id} className="flex gap-2">
              <span className="shrink-0 text-dim tabular-nums">
                {new Date(l.at).toTimeString().slice(0, 8)}
              </span>
              <span className="min-w-0 break-words whitespace-pre-wrap text-body">
                {l.line}
              </span>
            </div>
          ))
        ) : (
          <span className="text-muted-foreground">
            {snap.state === "failed" || snap.state === "missing"
              ? messageOf(snap.error)
              : DETAILS.logEmpty}
          </span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {snap.state === "stale" ? CHAT.outOfDate : DETAILS.logOwner}
      </p>
    </div>
  );
}

// The dev URL of my agent's home: what it shows, and the dev containers it can
// show instead. A switch is `/select <name>` written in that agent's own
// channel: the runner calls the pod's own factory-select, and its next
// heartbeat carries the new selection here.
function DevUrl({ agent }: { agent: MineAgent }) {
  const { state, askAgent, withdrawAgent } = useChat();
  const { navigate } = useApp();
  const send = useTry();
  const trying = nowTrying([agent]);
  const pod = agent.pod;
  // The switch is a lifecycle (src/team/dev-switch-lifecycle.ts): asked, waiting for the pod to show it, and after
  // 90 seconds "no change yet" with Cancel, which takes the queued request back.
  const [sw, setSw] = useState(idleSwitch);
  const now = useNow(2000);
  useEffect(() => {
    setSw((s) => nextSwitch(s, "tick", { selected: pod.selected, now }));
  }, [pod.selected, now]);
  const going =
    sw.state === "sending" || sw.state === "waiting" ? sw.slug : null;
  const online = agent.state !== "offline";
  const withdraw = (request: Message | null | undefined) => {
    if (request) withdrawAgent(request).catch(() => {});
  };
  const pick = async (slug: string) => {
    const m = pod.members.find((x) => x.slug === slug);
    if (!m || m.slug === pod.selected) return;
    const next = nextSwitch(sw, "pick", { slug: m.slug, now: Date.now() });
    if (next === sw) return; // already going
    withdraw(next.withdraw);
    setSw(next);
    try {
      const request = await askAgent(agent.member, `/select ${m.name}`);
      setSw((s) => nextSwitch(s, "sent", { request, now: Date.now() }));
      toast(DETAILS.switching(pod.hostname || "the dev URL", m.name));
    } catch (e) {
      setSw((s) => nextSwitch(s, "send_failed"));
      toast(CHAT.actionFailed(messageOf(e) || String(e)));
    }
  };
  const cancel = () => {
    const next = nextSwitch(sw, "cancel");
    withdraw(next.withdraw);
    setSw(next);
  };
  return (
    <div
      className="flex flex-col gap-3"
      data-testid={`pod-devurl-${agent.member}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {pod.hostname ? (
          <a
            href={`https://${pod.hostname}`}
            target="_blank"
            rel="noopener noreferrer"
            className="tap-row flex min-w-0 items-center gap-1.5 font-mono text-sm text-primary hover:underline"
            data-testid="pod-devurl-link"
          >
            <span className="truncate">{pod.hostname}</span>
            <ExternalLink className="size-3.5 shrink-0" />
          </a>
        ) : null}
      </div>
      {trying ? (
        <div
          className="flex flex-wrap items-center gap-2 text-sm"
          data-testid="pod-trying"
        >
          <span>{DETAILS.trying}</span>
          <button
            type="button"
            className="link-action tap-row"
            onClick={() => navigate(reviewPath(trying.review))}
          >
            {DETAILS.tryingSee}
          </button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => send(agent.id, null)}
            data-testid="pod-trying-stop"
          >
            {REVIEWS.tryStop}
          </Button>
        </div>
      ) : null}
      {pod.members.length > 1 ? (
        <Segmented
          grid
          label={DETAILS.devUrl}
          testID="pod-select"
          value={pod.selected ?? ""}
          onChange={pick}
          disabled={!online}
          options={pod.members.map((m) => ({
            value: m.slug,
            label: m.name,
            testID: m.name,
            title: m.slug,
            busy: going === m.slug,
            disabled: (!!going && going !== m.slug) || sw.state === "no_change",
          }))}
        />
      ) : null}
      {sw.state === "waiting" || sw.state === "no_change" ? (
        <div
          className="flex flex-wrap items-center gap-2 text-xs"
          data-testid="pod-switch-state"
          data-state={sw.state}
        >
          <span
            className={
              sw.state === "no_change"
                ? "text-warning"
                : "text-muted-foreground"
            }
          >
            {sw.state === "no_change"
              ? DETAILS.switchNoChange
              : DETAILS.switchWaiting}
          </span>
          <Button
            size="sm"
            variant="ghost"
            data-testid="pod-switch-cancel"
            onClick={cancel}
          >
            {CHAT.cancel}
          </Button>
        </div>
      ) : null}
      {pod.members.length > 1 ? (
        <p className="text-xs text-subtle-foreground">
          {online
            ? DETAILS.devUrlHint
            : `${DETAILS.devUrlHint} ${store.nameOf(state, agent.member)} is offline, so it cannot switch now.`}
        </p>
      ) : null}
    </div>
  );
}

/** A closed panel. Its body is mounted only while open: the log polls, and nobody reads a closed one. */
function Folded({
  title,
  testID,
  children,
}: {
  title: string;
  testID: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="group overflow-clip rounded-(--radius-control) border border-border"
      data-testid={testID}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 text-sm text-body select-none hover:bg-accent">
        <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" />
        {title}
      </summary>
      {open ? (
        <div className="flex flex-col gap-6 border-t border-border p-3">
          {children}
        </div>
      ) : null}
    </details>
  );
}

/** One part of an open panel: a heading, and no box inside the box. */
function Part({
  title,
  testID,
  children,
}: {
  title: string;
  testID: string;
  children: ReactNode;
}) {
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
    <div
      className="flex items-start gap-3"
      data-testid="overview-attention-item"
    >
      <TriangleExclamationPoint className="mt-0.5 size-4 shrink-0 text-warning" />
      <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
        <span className="text-sm">{a.title}</span>
        {a.detail ? (
          <span className="text-xs break-words text-muted-foreground">
            {a.detail}
          </span>
        ) : null}
        {a.next ? (
          <span
            className="text-xs text-muted-foreground"
            data-testid="overview-next"
          >
            {a.next}
          </span>
        ) : null}
        {mine(a.agent) && available ? (
          <button
            type="button"
            onClick={() => ask(attentionDraft(a), a.agent)}
            className="link-action"
            data-testid="overview-ask-item"
          >
            {CHAT.askAbout}
          </button>
        ) : null}
      </span>
    </div>
  );
}

function Agent({
  g,
  looks,
  named,
}: {
  g: AgentRow;
  looks: AttentionLine[];
  named: boolean;
}) {
  const { state } = useChat();
  return (
    <section className="flex flex-col gap-4" data-testid={`my-agent-${g.id}`}>
      {named ? (
        <h2 className="text-sm font-semibold">{store.nameOf(state, g.id)}</h2>
      ) : null}
      {g.auth === "needed" ? (
        <p className="text-sm text-warning">{`${CHAT.signInNeeded}. ${CHAT.signInHint}`}</p>
      ) : g.state === "offline" ? (
        <p className="text-sm text-muted-foreground">{CHAT.noAgents}</p>
      ) : null}
      {looks.map((a) => (
        <Look key={a.key} a={a} />
      ))}
      {hasMembers(g) ? (
        <Part title={DETAILS.devUrl} testID="pod-devurl">
          <DevUrl agent={g} />
        </Part>
      ) : null}
      <Folded title={DETAILS.log} testID={`agent-details-${g.id}`}>
        <AgentLog id={g.id} />
      </Folded>
    </section>
  );
}

export function MyAgent() {
  const { api, workspace } = useApp();
  const { state, me, snapshot, workTick, sidebar } = useChat();
  // The gateway's numbers, read field by field by src/team/overview.ts: the answer is that module's `Overview`.
  const overview = useRead(
    async () =>
      (await api.overview(workspace, { days: 7, tz: tzOffset() })) as Overview,
    [api, workspace],
    [workTick],
  ).data;
  const mine = sidebar.myAgents;
  const repos = reposOf(snapshot);
  // An answer that failed is on Home: here only what is about an agent's projects.
  const looks = ((overview && overview.attention) || [])
    .filter((a) => a.kind !== "failed")
    .map((a) => attentionLine(a, { name: (id) => store.nameOf(state, id), me }))
    .filter((a): a is AttentionLine => a !== null);
  return (
    <Screen
      deep
      title={mine.length > 1 ? YOURS.agents : YOURS.agent}
      back={YOU}
      testID="my-agent"
    >
      <Page narrow>
        {mine.map((g) => (
          <Agent
            key={g.id}
            g={g}
            named={mine.length > 1}
            looks={looks.filter(
              (a) => store.handleOf(a.agent) === store.handleOf(g.id),
            )}
          />
        ))}
        <AllowedSites />
        <ConnectionsNotice />
        {repos.length ? (
          <Folded title={DETAILS.repos} testID="repos-details">
            <div className="flex flex-col gap-4" data-testid="pod-repos">
              {repos.map((r) => (
                <RepoStatus
                  key={r.name}
                  r={r}
                  testID={`pod-repo-${r.name}`}
                  onRemove={(name) => api.repoRemove(workspace, name)}
                />
              ))}
            </div>
          </Folded>
        ) : null}
      </Page>
    </Screen>
  );
}
