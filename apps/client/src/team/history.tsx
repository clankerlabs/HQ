// src/team/history.tsx -- what one person did, themselves and through their agents (answers, changes shared, reviews),
// newest first and live (gateway GET /activity, `by`). A review's line opens the review.
//
// The newest page is read again on news and merged over what is shown; older pages are added on request.

import { useMemo, useRef, useState } from "react";
import {
  Bot,
  CircleCheck,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitPullRequest,
  Play,
  TriangleExclamationPoint,
  Upload,
  type LucideIcon,
} from "lucide-react";

import { Button, cn } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import {
  HEADLINE_TYPES,
  feed,
  foldFiles,
  type FeedLine,
} from "@/team/activity.ts";
import type { ActivityEvent } from "@/api/answers.ts";
import { ago } from "@/team/workspace.ts";
import { CHAT, TEAM } from "@/copy/index.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { Who } from "@/chat/identity.tsx";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import { useNow } from "../app/hooks.ts";
import { Stale, Unread } from "../app/screen.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const ICON: Record<string, LucideIcon> = {
  run: Play,
  done: CircleCheck,
  failed: TriangleExclamationPoint,
  push: Upload,
  repo: GitBranch,
  agent: Bot,
  review: GitPullRequest,
};
const ICON_TONE: Record<string, string> = {
  run: "text-warning",
  done: "text-success",
  failed: "text-destructive",
  review: "text-primary",
};
const CHIPS = 12;

// A line's files: each as a chip, a crowded folder as one chip with its count that opens.
function FileChips({ line }: { line: FeedLine }) {
  const rows = useMemo(() => foldFiles(line.files), [line.files]);
  const [all, setAll] = useState(false);
  const [openFolders, setOpenFolders] = useState(() => new Set<string>());
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, CHIPS);
  const chip =
    "meta rounded-(--radius-control) border border-border px-1.5 text-muted-foreground";
  return (
    <div className="flex flex-wrap gap-1">
      {shown.map((r) =>
        r.folder ? (
          <span
            key={`dir-${r.folder}`}
            className="flex flex-wrap gap-1"
            data-testid="activity-folder"
          >
            <button
              type="button"
              aria-expanded={openFolders.has(r.folder)}
              onClick={() =>
                setOpenFolders((s) =>
                  s.has(r.folder)
                    ? new Set([...s].filter((f) => f !== r.folder))
                    : new Set(s).add(r.folder),
                )
              }
              className={cn(chip, "flex items-center gap-1 hover:bg-accent")}
            >
              {openFolders.has(r.folder) ? (
                <ChevronDown className="size-3" />
              ) : (
                <ChevronRight className="size-3" />
              )}
              {TEAM.folderOpen(`${r.folder}/`, r.items.length)}
            </button>
            {openFolders.has(r.folder)
              ? r.items.slice(0, 200).map((f) => (
                  <span key={f} className={chip} data-testid="activity-file">
                    {f}
                  </span>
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
        <button
          type="button"
          onClick={() => setAll(true)}
          className="meta rounded-(--radius-control) border border-border px-1.5 text-primary"
          data-testid="activity-files-more"
        >{`+${rows.length - CHIPS}`}</button>
      ) : null}
    </div>
  );
}

const PAGE = 50;
/** Events read, and whether there are older ones (null: not said yet). */
interface Pages {
  events: ActivityEvent[];
  more: boolean | null;
}
const NONE: Pages = { events: [], more: null };

/** Each event once, newest first. */
const merged = (a: readonly ActivityEvent[], b: readonly ActivityEvent[]) =>
  [...new Map([...a, ...b].map((e) => [e.seq, e])).values()].sort(
    (x, y) => y.seq - x.seq,
  );

export function History({ by }: { by: string }) {
  const { api, workspace, navigate } = useApp();
  const { state, me, workTick, reviewTick } = useChat();
  const now = useNow(30000);
  const [older, setOlder] = useState<Pages>(NONE);
  const page = useSubmit();
  // What earlier reads brought: a burst longer than a page leaves no gap behind it.
  const kept = useRef<Pages>(NONE);
  const newest = useRead(
    async () => {
      const r = await api.activity(workspace, 0, PAGE, HEADLINE_TYPES, { by });
      const had = kept.current;
      kept.current = {
        events: merged(had.events, r.events || []),
        more: had.more ?? !!r.more,
      };
      return kept.current;
    },
    [api, workspace, by],
    [workTick, reviewTick],
  );
  const events = useMemo(
    () => merged(newest.data ? newest.data.events : [], older.events),
    [newest.data, older.events],
  );
  const more = older.more ?? newest.data?.more ?? false;
  const loadOlder = () =>
    page.run(async () => {
      const last = events.at(-1);
      if (!last) return;
      const r = await api.activity(workspace, last.seq, PAGE, HEADLINE_TYPES, {
        by,
      });
      setOlder((o) => ({
        events: [...o.events, ...(r.events || [])],
        more: !!r.more,
      }));
    });

  const lines = feed(events, { name: (id) => store.nameOf(state, id), me });
  return (
    <>
      {newest.state === "stale" ? <Stale again={newest.again} /> : null}
      {newest.data === null ? (
        <Unread read={newest} />
      ) : !lines.length ? (
        <p
          className="px-4 py-3 text-sm text-muted-foreground"
          data-testid="activity-empty"
        >
          {CHAT.activityEmpty}
        </p>
      ) : (
        <ul data-testid="activity">
          {lines.map((l) => {
            const Icon = ICON[l.icon] || Bot;
            const { link } = l;
            return (
              <li
                key={l.id}
                className="flex gap-3 border-b border-border px-4 py-3"
                data-testid={`activity-${l.icon}`}
              >
                <div className="relative shrink-0">
                  {l.who ? (
                    <Who id={l.who} size="size-8" />
                  ) : (
                    <div className="size-8 rounded-(--radius-control) border border-border" />
                  )}
                  <Icon
                    className={cn(
                      "absolute -right-1.5 -bottom-1.5 size-4 rounded-(--radius-inline) border border-border bg-background p-0.5",
                      ICON_TONE[l.icon] || "text-muted-foreground",
                    )}
                  />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex items-baseline gap-2">
                    {link ? (
                      <button
                        type="button"
                        onClick={() => navigate(link)}
                        className="min-w-0 flex-1 text-left text-sm hover:underline"
                        data-testid="activity-link"
                      >
                        {l.text}
                      </button>
                    ) : (
                      <span className="min-w-0 flex-1 text-sm">{l.text}</span>
                    )}
                    <time className="meta shrink-0 text-muted-foreground">
                      {ago(now, l.at)}
                    </time>
                  </div>
                  {l.detail ? (
                    <p className="font-mono text-[11px] leading-5 whitespace-pre-line text-subtle-foreground">
                      {l.detail}
                    </p>
                  ) : null}
                  <FileChips line={l} />
                </div>
              </li>
            );
          })}
          {more ? (
            <li className="flex flex-col items-center gap-2 p-4">
              <Button
                variant="outline"
                size="sm"
                disabled={page.busy}
                onClick={loadOlder}
                data-testid="activity-more"
              >
                {CHAT.activityMore}
              </Button>
              {page.error !== null ? (
                <Problem text={page.error} testID="activity-more-problem" />
              ) : null}
            </li>
          ) : null}
        </ul>
      )}
    </>
  );
}
