// src/review/review-code.tsx -- the code of a review, for who reads it: behind "See the code" on the page (review-view.tsx), which
// needs none of it to be decided on.
//
//   the files    each with its lines, a viewed mark the others see, and who reads it now (src/review/use-reading.ts); a tree
//                beside them on a wide screen. Two columns there, one on a phone
//   comments     a tap on a line number opens a draft there; drafts stay in this browser until the person decides or sends
//                them; each line's thread shows under it with Resolve
//   versions     an older revision can be picked; the comments made on others stand at the end

import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  FileCode,
  Folder,
  Lock,
  MessageSquare,
} from "lucide-react";
import { toast } from "sonner";
import { messageOf } from "@/api/failure.ts";

import { Badge, cn } from "@clankerlabs/common/ui";
import {
  anchorKey,
  dropDraft,
  fileTree,
  isViewed,
  marksWith,
  otherRevisions,
  putDraft,
  readingNow,
  reviewFiles,
  threadsOf,
  unresolvedIn,
  viewedBy,
  viewedCounts,
} from "@/review/review.ts";
import { short } from "@/team/workspace.ts";
import { CHAT, REVIEWS } from "@/copy/index.ts";
import { useApp } from "@/app/app-context.tsx";
import { useNarrow, useNow } from "@/app/hooks.ts";
import { Unread } from "@/app/screen.tsx";
import { useRead } from "@/app/use-read.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { Who } from "@/chat/identity.tsx";
import { ReviewDiff, type DiffContext } from "./review-diff.tsx";
import type {
  Anchor,
  ReviewComment,
  ReviewDetail,
  ReviewDraft,
  ReviewFile,
  ReviewReader,
  ViewedMark,
} from "./review-shape.ts";

const STATUS_TONE: Record<string, string> = {
  A: "text-success",
  D: "text-destructive",
};
const shortRef = (ref: string | null | undefined): string => {
  const s = String(ref || "");
  return /^[0-9a-f]{7,64}$/.test(s) ? short(s) : s;
};

function scrollToFile(path: string) {
  const el = Array.from(document.querySelectorAll("[data-review-file]")).find(
    (x) => x.getAttribute("data-review-file") === path,
  );
  if (el) el.scrollIntoView({ block: "start", behavior: "smooth" });
}

/** What everybody does with the files: who I am, who reads, and who viewed what. */
interface Together {
  me: string | null;
  marks: readonly ViewedMark[];
  readers: readonly ReviewReader[];
}

function Tree({
  files,
  revision,
  together: { me, marks, readers },
  comments,
  onPick,
}: {
  files: ReviewFile[];
  revision: number;
  together: Together;
  comments: ReviewComment[];
  onPick: (path: string) => void;
}) {
  const rows = fileTree(files);
  return (
    <nav
      className="flex flex-col py-1 font-mono text-xs"
      data-testid="review-tree"
      aria-label={REVIEWS.files}
    >
      {rows.map((r) =>
        r.kind === "dir" ? (
          <div
            key={`d-${r.path}`}
            className="flex items-center gap-1.5 truncate px-3 pt-2 pb-1 text-dim"
            title={r.path}
          >
            <Folder className="size-3.5 shrink-0" />
            <span className="truncate">{`${r.path}/`}</span>
          </div>
        ) : (
          <button
            key={r.file.path}
            type="button"
            onClick={() => onPick(r.file.path)}
            title={r.file.path}
            data-testid={`review-tree-${r.file.path}`}
            className={cn(
              "flex min-h-8 items-center gap-1.5 py-1 pr-3 text-left hover:bg-accent",
              r.depth ? "pl-7" : "pl-3",
              isViewed(marks, r.file.path, me) && "text-muted-foreground",
            )}
          >
            {isViewed(marks, r.file.path, me) ? (
              <CircleCheck className="size-3.5 shrink-0 text-success" />
            ) : r.file.withheld ? (
              <Lock className="size-3.5 shrink-0 text-warning" />
            ) : (
              <FileCode className="size-3.5 shrink-0 text-dim" />
            )}
            <span className="min-w-0 flex-1 truncate">{r.name}</span>
            {readingNow(readers, r.file.path, me).map((login) => (
              <Who key={login} id={login} size="size-5" status="active" />
            ))}
            {unresolvedIn(comments, revision, r.file.path) ? (
              <MessageSquare className="size-3 shrink-0 text-warning" />
            ) : null}
            <span
              className={cn(
                "w-3 shrink-0 font-semibold",
                STATUS_TONE[r.file.status] || "text-warning",
              )}
            >
              {r.file.status}
            </span>
          </button>
        ),
      )}
    </nav>
  );
}

function FileSection({
  file,
  revision,
  together: { me, marks, readers },
  onViewed,
  ctx,
  comments,
  folded,
}: {
  file: ReviewFile;
  revision: number;
  together: Together;
  onViewed: (path: string, on: boolean) => void;
  ctx: DiffContext;
  comments: ReviewComment[];
  /** One of many on a phone: its name first, its lines with a tap. */
  folded: boolean;
}) {
  const seen = isViewed(marks, file.path, me);
  const reading = readingNow(readers, file.path, me);
  const others = viewedBy(marks, file.path, me);
  const [shown, setShown] = useState(!seen && !folded);
  const view = (on: boolean) => {
    setShown(!on);
    onViewed(file.path, on);
  };
  const can = !!file.diff && file.diff.lines.length > 0;
  const count = unresolvedIn(comments, revision, file.path);
  return (
    <section
      className="overflow-clip rounded-(--radius-panel) border border-border bg-card"
      data-review-file={file.path}
      data-testid={`review-file-${file.path}`}
    >
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-card px-2 py-1.5 font-mono text-xs">
        <button
          type="button"
          onClick={() => setShown((o) => !o)}
          aria-expanded={shown}
          className="tap-row flex min-w-0 flex-1 items-center gap-2 text-left"
          data-testid={`review-file-toggle-${file.path}`}
        >
          {shown ? (
            <ChevronDown className="size-3.5 shrink-0" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0" />
          )}
          <span
            className={cn(
              "w-3 shrink-0 font-semibold",
              STATUS_TONE[file.status] || "text-warning",
            )}
          >
            {file.status}
          </span>
          <span className="min-w-0 flex-1 truncate" title={file.path}>
            {file.path}
          </span>
        </button>
        {count ? (
          <span className="flex shrink-0 items-center gap-1 text-warning">
            <MessageSquare className="size-3.5" />
            {count}
          </span>
        ) : null}
        {file.withheld ? null : (
          <span className="shrink-0 tabular-nums">
            <span className="text-success">+{file.added}</span>{" "}
            <span className="text-destructive">−{file.removed}</span>
          </span>
        )}
        <label className="tap-row flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 pl-2 font-sans text-xs text-muted-foreground select-none">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={seen}
            onChange={(e) => view(e.target.checked)}
            data-testid={`review-viewed-${file.path}`}
          />
          {REVIEWS.viewed}
        </label>
      </header>
      {reading.length || others.length ? (
        <p
          className="flex flex-wrap gap-x-3 border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
          data-testid={`review-file-people-${file.path}`}
        >
          {reading.length ? (
            <span className="text-success">
              {REVIEWS.reading(reading.join(", "))}
            </span>
          ) : null}
          {others.length ? (
            <span>{REVIEWS.viewedBy(others.join(", "))}</span>
          ) : null}
        </p>
      ) : null}
      {!shown ? null : file.withheld ? (
        <p
          className="flex items-center gap-2 px-3 py-2 text-xs text-warning"
          data-testid={`review-withheld-${file.path}`}
        >
          <Lock className="size-3.5" /> {REVIEWS.withheld}
        </p>
      ) : can ? (
        <ReviewDiff
          file={file}
          revision={revision}
          ctx={ctx}
          testID={`review-diff-${file.path}`}
        />
      ) : (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {REVIEWS.noLines}
        </p>
      )}
    </section>
  );
}

const NOTHING_MARKED: ReadonlyMap<string, boolean> = new Map();
/** More files than this are names first on a phone. */
const FOLD_OVER = 3;

export function ReviewCode({
  review,
  person,
  drafts,
  setDrafts,
  onResolve,
  look,
}: {
  review: ReviewDetail;
  /** May this one comment: a person, not an agent. */
  person: boolean;
  drafts: ReviewDraft[];
  setDrafts: (change: (drafts: ReviewDraft[]) => ReviewDraft[]) => void;
  onResolve: (comment: ReviewComment, resolved: boolean) => void;
  /** Called when the files came or went: which one is read is worked out again. */
  look: () => void;
}) {
  const { api, workspace } = useApp();
  const { me, viewedTick, reviewReaders } = useChat();
  const narrow = useNarrow();
  const now = useNow(30000);
  const [picked, setPicked] = useState<number | null>(null); // the revision shown; null is the latest
  const [editing, setEditing] = useState<string | null>(null);
  const [marked, setMarked] = useState<{
    revision: number;
    files: ReadonlyMap<string, boolean>;
  } | null>(null); // what I marked here, by file, of one revision
  const { id, comments } = review;
  const latest = review.revision;
  const revision = picked ?? latest;
  // An older revision's patch is read when it is picked; the latest comes with the review.
  const past = useRead(
    revision === latest
      ? null
      : () => api.reviewRevision(workspace, id, revision),
    [api, workspace, id, revision],
  );
  const viewed = useRead(
    () => api.reviewViewed(workspace, id, revision),
    [api, workspace, id, revision],
    [viewedTick],
  );
  const shownRev =
    revision === latest
      ? review.revisions.find((x) => x.n === latest)
      : past.data;
  const patch = revision === latest ? review.patch : past.data?.patch;
  const files = useMemo(
    () =>
      shownRev && typeof patch === "string"
        ? reviewFiles(shownRev.files, patch)
        : [],
    [shownRev, patch],
  );
  // The files wait for the marks: one I viewed is folded from the start, and nothing moves under my eyes.
  const marksRead = !!viewed.data || !!viewed.error;
  const there = marksRead && files.length > 0;
  useEffect(() => {
    look();
    return look;
  }, [there, look]);
  const threads = useMemo(
    () => threadsOf(comments, revision),
    [comments, revision],
  );
  const others = otherRevisions(comments, revision);

  const ctx: DiffContext = {
    // Two columns on a phone are two halves of nothing.
    layout: narrow ? "unified" : "split",
    wrap: narrow,
    threads,
    drafts,
    editing,
    canWrite: person,
    now,
    onLine: (anchor: Anchor) => setEditing(anchorKey(anchor)),
    onSaveDraft: (anchor: Anchor, body: string) => {
      setDrafts((d) => putDraft(d, anchor, body));
      setEditing(null);
    },
    onRemoveDraft: (key: string) => setDrafts((d) => dropDraft(d, key)),
    onEdit: setEditing,
    onResolve,
  };
  const mine = marked?.revision === revision ? marked.files : NOTHING_MARKED;
  const together: Together = {
    me,
    marks: marksWith(viewed.data?.viewed ?? [], mine, me ?? ""),
    readers: reviewReaders,
  };
  const counts = viewedCounts(together.marks, files, me);
  const view = async (path: string, on: boolean) => {
    setMarked({ revision, files: new Map(mine).set(path, on) });
    try {
      await api.viewReviewFile(workspace, id, { revision, path, viewed: on });
    } catch (e) {
      toast(CHAT.actionFailed(messageOf(e)));
      setMarked((m) => {
        const kept = new Map(m?.files);
        kept.delete(path);
        return { revision, files: kept };
      });
    }
  };

  return (
    <div className="flex flex-col gap-3" data-testid="review-code">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <span className="font-mono" data-testid="review-range">
          {`${review.repo} ${shortRef(shownRev?.base ?? review.base)}…${short(shownRev?.head ?? review.head)}`}
        </span>
        {review.revisions.length > 1 ? (
          <select
            value={revision}
            onChange={(e) => setPicked(Number(e.target.value))}
            className="h-9 rounded-(--radius-control) border border-input bg-card px-2 text-xs text-foreground pointer-coarse:h-11"
            aria-label={REVIEWS.revisionPick}
            data-testid="review-revision"
          >
            {review.revisions.map((r) => (
              <option key={r.n} value={r.n}>
                {REVIEWS.revision(r.n)}
              </option>
            ))}
          </select>
        ) : null}
        <span data-testid="review-viewed-count">
          {REVIEWS.viewedCount(counts.mine, files.length, counts.anybody)}
        </span>
        {person ? <span>{REVIEWS.how}</span> : null}
      </div>
      {!shownRev || typeof patch !== "string" ? (
        <Unread read={past} />
      ) : !marksRead ? null : (
        <div className="flex items-start gap-4">
          {narrow || files.length < 2 ? null : (
            <aside className="sticky top-3 max-h-[70vh] w-60 shrink-0 overflow-y-auto border-r border-border">
              <Tree
                files={files}
                revision={revision}
                together={together}
                comments={comments}
                onPick={scrollToFile}
              />
            </aside>
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            {files.map((f) => (
              <FileSection
                key={`${revision}-${f.path}`}
                file={f}
                revision={revision}
                together={together}
                onViewed={view}
                ctx={ctx}
                comments={comments}
                folded={narrow && files.length > FOLD_OVER}
              />
            ))}
          </div>
        </div>
      )}
      {others.length ? (
        <section
          className="flex flex-col gap-2"
          data-testid="review-other-revisions"
        >
          <h2 className="eyebrow px-1">{REVIEWS.elsewhere}</h2>
          {others.map((c) => (
            <div
              key={c.id}
              className={cn(
                "flex flex-col gap-1 rounded-(--radius-control) border border-border bg-card p-3 text-sm",
                c.resolved && "opacity-60",
              )}
              data-testid="review-comment"
              data-id={c.id}
            >
              <div className="flex flex-wrap items-baseline gap-2">
                <button
                  type="button"
                  className="link-action font-mono text-xs"
                  onClick={() => setPicked(c.revision)}
                >{`${c.path}:${c.line} · ${REVIEWS.onRevision(c.revision)}`}</button>
                <span className="text-xs text-muted-foreground">
                  {c.author}
                </span>
                {c.resolved ? (
                  <Badge variant="success">{REVIEWS.resolved}</Badge>
                ) : null}
                {person ? (
                  <button
                    type="button"
                    className="link-action ml-auto text-xs"
                    onClick={() => onResolve(c, !c.resolved)}
                    data-testid={`review-resolve-${c.id}`}
                  >
                    {c.resolved ? REVIEWS.reopen : REVIEWS.resolve}
                  </button>
                ) : null}
              </div>
              <p className="break-words whitespace-pre-wrap">{c.body}</p>
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}
