// src/review/review-view.tsx -- one review (gateway GET /w/:ws/reviews/:id), at /reviews/:id.
//
//   the header   title, repository, base…head, who asked, the state, the revision picker, the linked
//                change if there is one, and Close or Reopen
//   the files    a tree (collapsed on a phone) with a viewed mark per file, which the others see, and who
//                reads which file now (src/review/use-reading.ts); unified or side by side; find in the changes
//   the people   who was asked, what each decided and who is here
//   comments     a tap on a line number opens a draft there; drafts stay in this browser until the
//                review is finished; each line's thread shows under it with Resolve
//   finish       one button at the bottom: the drafts, the decision and what the agent is sent go
//                together (finish-review.tsx). An agent signed in to the app is offered none of it (the
//                gateway refuses it anyway)
//
// It reads again on review news (the provider's `reviewTick`), so a teammate's comment shows up here.

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type SetStateAction,
} from "react";
import { useParams } from "wouter";
import { useHistoryState } from "wouter/use-browser-location";
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  ExternalLink,
  FileCode,
  Folder,
  GitPullRequest,
  Lock,
  MessageSquare,
  PanelLeft,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { messageOf } from "@/api/failure.ts";

import {
  Badge,
  Button,
  Input,
  Segmented,
  StatePanel,
  cn,
} from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import {
  anchorKey,
  canDecide,
  draftBatch,
  draftsKey,
  dropDraft,
  fileTree,
  findHits,
  isViewed,
  marksWith,
  otherRevisions,
  parseDrafts,
  peopleOf,
  putDraft,
  readingNow,
  reviewFiles,
  type ReviewPerson,
  serializeDrafts,
  threadsOf,
  unresolvedIn,
  viewedBy,
  viewedCounts,
} from "@/review/review.ts";
import { ago, short } from "@/team/workspace.ts";
import { CHAT, REVIEWS } from "@/copy/index.ts";
import { useApp } from "@/app/app-context.tsx";
import { boardAt, useNarrow, useNow } from "@/app/hooks.ts";
import { Screen, Stale, Unread } from "@/app/screen.tsx";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import type { FinishCalls } from "@/review/review-finish-lifecycle.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { Who } from "@/chat/identity.tsx";
import { FinishReview } from "./finish-review.tsx";
import { useReading } from "./use-reading.ts";
import { ReviewDiff, type DiffContext } from "./review-diff.tsx";
import {
  type Anchor,
  type ReviewComment,
  type ReviewDraft,
  type ReviewFile,
  type ReviewReader,
  type ReviewState,
  type ViewedMark,
} from "./review-shape.ts";

type BadgeVariant = NonNullable<ComponentProps<typeof Badge>["variant"]>;

const STATE_TONE: Record<ReviewState, BadgeVariant> = {
  open: "outline",
  changes_requested: "warning",
  approved: "success",
  closed: "secondary",
};

function StateBadge({
  state,
  testID,
}: {
  state: ReviewState;
  testID?: string;
}) {
  return (
    <Badge
      variant={STATE_TONE[state] || "secondary"}
      data-testid={testID}
      data-state={state}
    >
      {REVIEWS.state[state] || state}
    </Badge>
  );
}

const STATUS_TONE: Record<string, string> = {
  A: "text-success",
  D: "text-destructive",
};
const shortRef = (ref: string | null | undefined): string => {
  const s = String(ref || "");
  return /^[0-9a-f]{7,64}$/.test(s) ? short(s) : s;
};

/** A value kept in this person's storage (settings.ts `scoped`), read once per key and written on change. */
function useKept<T>(
  key: string | null,
  parse: (raw: string | null | undefined) => T,
  serialize: (value: T) => string,
) {
  const { host } = useApp();
  const [value, setValue] = useState<T>(() => parse(null));
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    setLoaded(null);
    Promise.resolve(host && key ? host.storage.get(key) : null).then((raw) => {
      if (stale) return;
      setValue(parse(raw));
      setLoaded(key);
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, key]);
  const update = useCallback(
    (fn: SetStateAction<T>) => {
      setValue((prev) => {
        const next =
          typeof fn === "function" ? (fn as (prev: T) => T)(prev) : fn;
        if (host && key) host.storage.set(key, serialize(next)).catch(() => {});
        return next;
      });
    },
    [host, key, serialize],
  );
  return [value, update, loaded === key] as const;
}

function scrollToFile(path: string) {
  const el = Array.from(document.querySelectorAll("[data-review-file]")).find(
    (x) => x.getAttribute("data-review-file") === path,
  );
  if (el) el.scrollIntoView({ block: "start", behavior: "smooth" });
}

const DECISION_TONE: Record<string, string> = {
  approved: "text-success",
  changes_requested: "text-warning",
};

/** Who was asked and what each said, and who has the review open: a green dot is somebody who is here. */
function People({ people }: { people: readonly ReviewPerson[] }) {
  return (
    <ul
      className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs"
      aria-label={REVIEWS.people}
      data-testid="review-people"
    >
      {people.map((p) => (
        <li
          key={p.login}
          className="flex items-center gap-2"
          data-testid={`review-person-${p.login}`}
          data-decision={p.decision ?? "none"}
          data-here={p.here}
        >
          <Who id={p.login} size="size-6" status={p.here ? "active" : null} />
          <span>
            <span className="font-medium">{p.login}</span>{" "}
            <span
              className={
                DECISION_TONE[p.decision ?? ""] ?? "text-muted-foreground"
              }
            >
              {p.decision
                ? REVIEWS.says[p.decision]
                : p.asked
                  ? REVIEWS.says.waiting
                  : REVIEWS.says.here}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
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
  forceOpen,
}: {
  file: ReviewFile;
  revision: number;
  together: Together;
  onViewed: (path: string, on: boolean) => void;
  ctx: DiffContext;
  comments: ReviewComment[];
  forceOpen: boolean;
}) {
  const seen = isViewed(marks, file.path, me);
  const reading = readingNow(readers, file.path, me);
  const others = viewedBy(marks, file.path, me);
  const [open, setOpen] = useState(!seen);
  useEffect(() => {
    setOpen(!seen);
  }, [seen]);
  const shown = open || forceOpen;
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
          onClick={() => setOpen((o) => !o)}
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
            onChange={(e) => onViewed(file.path, e.target.checked)}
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

export function ReviewPage() {
  const { id = "" } = useParams();
  const { api, workspace } = useApp();
  const from: unknown = useHistoryState();
  const { me, reviewTick, viewedTick, reviewReaders, state, board } = useChat();
  const narrow = useNarrow();
  const now = useNow(30000);
  const [picked, setPicked] = useState<number | null>(null); // the revision shown; null is the latest
  const [layout, setLayout] = useState<"unified" | "split" | null>(null); // none picked follows the width
  const [query, setQuery] = useState("");
  const [hitAt, setHitAt] = useState(0);
  const [treeOpen, setTreeOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const { busy, run } = useSubmit();
  const [marked, setMarked] = useState<{
    revision: number;
    files: ReadonlyMap<string, boolean>;
  } | null>(null); // what I marked here, by file, of one revision
  const [drafts, setDrafts] = useKept(
    id ? draftsKey(id) : null,
    parseDrafts,
    serializeDrafts,
  );
  const person = canDecide(me);

  const read = useRead(
    () => api.review(workspace, id),
    [api, workspace, id],
    [reviewTick],
  );
  const review = read.data;
  const latest = review ? review.revision : 0;
  const revision = picked && picked !== latest ? picked : latest;
  // An older revision's patch is read when it is picked; the latest comes with the review.
  const past = useRead(
    review && revision !== latest
      ? () => api.reviewRevision(workspace, id, revision)
      : null,
    [api, workspace, id, revision],
  );
  const older = past.data;
  const viewed = useRead(
    review ? () => api.reviewViewed(workspace, id, revision) : null,
    [api, workspace, id, revision],
    [viewedTick],
  );
  // The files wait for the marks: one I viewed is folded from the start, and nothing moves under my eyes.
  const marksRead = !!viewed.data || !!viewed.error;
  const { column, onScroll } = useReading(
    review && marksRead ? review.id : null,
  );

  const shownRev = review
    ? revision === latest
      ? review.revisions.find((x) => x.n === latest)
      : older
    : null;
  const patch = review
    ? revision === latest
      ? review.patch
      : older && older.patch
    : null;
  const files = useMemo(
    () =>
      shownRev && typeof patch === "string"
        ? reviewFiles(shownRev.files, patch)
        : [],
    [shownRev, patch],
  );
  const comments = useMemo(() => (review ? review.comments : []), [review]);
  const threads = useMemo(
    () => threadsOf(comments, revision),
    [comments, revision],
  );
  const others = otherRevisions(comments, revision);
  const hits = useMemo(() => findHits(files, query), [files, query]);
  const hit = hits[Math.min(hitAt, hits.length - 1)] ?? null;

  useEffect(() => setHitAt(0), [query]);
  useEffect(() => {
    if (!hit) return;
    const el = document.querySelector('[data-hit="current"]');
    if (el) el.scrollIntoView({ block: "center" });
  }, [hit]);

  // Back to the conversation it was opened from, or Home.
  const back =
    from &&
    typeof from === "object" &&
    "from" in from &&
    typeof from.from === "string"
      ? from.from
      : boardAt(board);
  if (read.state === "missing")
    return (
      <Screen deep title={REVIEWS.title} back={back} testID="review">
        <StatePanel
          testID="review-missing"
          tone="warning"
          title={REVIEWS.missing}
          body={REVIEWS.missingBody}
        />
      </Screen>
    );
  if (!review)
    return (
      <Screen deep title={REVIEWS.title} back={back} testID="review">
        <Unread read={read} />
      </Screen>
    );

  // One call about the review as it stands (resolve a comment, close it): refused in words, read again after.
  const act = (call: () => Promise<unknown>, said?: string) =>
    run(async () => {
      try {
        await call();
      } catch (e) {
        toast(CHAT.actionFailed(messageOf(e)));
        throw e;
      }
      if (said) toast(said);
      read.again();
    });
  const resolve = (c: ReviewComment, resolved: boolean) =>
    act(() => api.resolveComment(workspace, id, c.id, resolved));
  const batch = draftBatch(drafts);
  const calls: FinishCalls = {
    comments: async () => (await api.review(workspace, id)).comments,
    post: async (list) =>
      (await api.commentReview(workspace, id, list)).comments || [],
    posted: () => {
      setDrafts([]);
      setEditing(null);
    },
    decide: (s) => api.setReviewState(workspace, id, s),
    send: (ids) => api.sendReviewToAgent(workspace, id, ids),
  };
  const shelve = review.state === "closed" ? "open" : "closed";

  const ctx: DiffContext = {
    // Two columns on a phone are two halves of nothing: there it is one, whatever a wide screen chose.
    layout: narrow ? "unified" : layout || "split",
    wrap: narrow,
    query,
    hit,
    threads,
    drafts,
    editing,
    canWrite: person,
    now,
    onLine: (anchor: Anchor) => setEditing(anchorKey(anchor)),
    onSaveDraft: (anchor: Anchor, body: string) => {
      setDrafts((d: ReviewDraft[]) => putDraft(d, anchor, body));
      setEditing(null);
    },
    onRemoveDraft: (key: string) =>
      setDrafts((d: ReviewDraft[]) => dropDraft(d, key)),
    onEdit: setEditing,
    onResolve: resolve,
  };
  const by = review.author_agent || review.author;
  const mine = marked?.revision === revision ? marked.files : NOTHING_MARKED;
  const together: Together = {
    me,
    marks: marksWith(viewed.data?.viewed ?? [], mine, me ?? ""),
    readers: reviewReaders,
  };
  const people = peopleOf(review, reviewReaders, me);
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
  const pick = (path: string) => {
    if (narrow) setTreeOpen(false);
    scrollToFile(path);
  };

  return (
    <Screen deep title={review.title} back={back} testID="review">
      <div
        className="flex min-h-0 flex-1 flex-col"
        data-testid={`review-${review.id}`}
      >
        <div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <StateBadge state={review.state} testID="review-state" />
            <span className="flex items-center gap-1 font-mono text-foreground">
              <GitPullRequest className="size-3.5" />
              {review.repo}
            </span>
            <span
              className="font-mono"
              data-testid="review-range"
            >{`${shortRef(shownRev ? shownRev.base : review.base)}…${short(shownRev ? shownRev.head : review.head)}`}</span>
            <span className="flex items-center gap-1.5">
              <Who id={by} size="size-5" />
              {store.isAgent(by) ? store.nameOf(state, by) : by}
            </span>
            <span>{ago(now, review.updated_at)}</span>
            {review.pr_url ? (
              <a
                href={review.pr_url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 text-primary hover:underline"
                data-testid="review-link"
              >
                {REVIEWS.linked} <ExternalLink className="size-3.5" />
              </a>
            ) : null}
          </div>
          {people.length ? <People people={people} /> : null}
          <div className="flex flex-wrap items-center gap-2">
            {review.revisions.length > 1 ? (
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="label">{REVIEWS.revisionPick}</span>
                <select
                  value={revision}
                  onChange={(e) => setPicked(Number(e.target.value))}
                  className="h-9 rounded-(--radius-control) border border-input bg-card px-2 font-mono text-xs text-foreground"
                  data-testid="review-revision"
                >
                  {review.revisions.map((r) => (
                    <option
                      key={r.n}
                      value={r.n}
                    >{`${REVIEWS.revision(r.n)} · ${short(r.head)}`}</option>
                  ))}
                </select>
              </label>
            ) : null}
            {person ? (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto"
                disabled={busy}
                onClick={() =>
                  act(
                    () => api.setReviewState(workspace, id, shelve),
                    REVIEWS.decided[shelve],
                  )
                }
                data-testid={`review-decide-${shelve}`}
              >
                {REVIEWS.decide[shelve]}
              </Button>
            ) : (
              <p
                className="ml-auto text-xs text-muted-foreground"
                data-testid="review-people-only"
              >
                {REVIEWS.peopleOnly}
              </p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setTreeOpen((o) => !o)}
            aria-expanded={narrow ? treeOpen : true}
            data-testid="review-tree-toggle"
            className={cn(!narrow && "hidden")}
          >
            <PanelLeft className="size-3.5" />{" "}
            {treeOpen ? REVIEWS.hideFiles : REVIEWS.showFiles}
          </Button>
          {narrow ? null : (
            <Segmented
              label={REVIEWS.layout}
              testID="review-layout"
              value={ctx.layout}
              onChange={setLayout}
              options={[
                { value: "unified", label: REVIEWS.unified },
                { value: "split", label: REVIEWS.split },
              ]}
            />
          )}
          <div className="flex min-w-48 flex-1 items-center gap-1">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-dim" />
              <Input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && hits.length) {
                    e.preventDefault();
                    setHitAt((i) =>
                      e.shiftKey
                        ? (i - 1 + hits.length) % hits.length
                        : (i + 1) % hits.length,
                    );
                  }
                }}
                placeholder={REVIEWS.find}
                aria-label={REVIEWS.find}
                className="h-9 pl-8"
                data-testid="review-find"
              />
            </div>
            {query.trim() ? (
              <>
                <span
                  className="meta shrink-0 text-muted-foreground tabular-nums"
                  data-testid="review-find-count"
                >
                  {REVIEWS.findCount(
                    hits.length ? Math.min(hitAt, hits.length - 1) + 1 : 0,
                    hits.length,
                  )}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!hits.length}
                  onClick={() =>
                    setHitAt((i) => (i - 1 + hits.length) % hits.length)
                  }
                  data-testid="review-find-prev"
                >
                  {REVIEWS.findPrev}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!hits.length}
                  onClick={() => setHitAt((i) => (i + 1) % hits.length)}
                  data-testid="review-find-next"
                >
                  {REVIEWS.findNext}
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={CHAT.cancel}
                  onClick={() => setQuery("")}
                >
                  <X className="size-4" />
                </Button>
              </>
            ) : null}
          </div>
          <span
            className="meta text-muted-foreground"
            data-testid="review-viewed-count"
          >
            {REVIEWS.viewedCount(counts.mine, files.length, counts.anybody)}
          </span>
        </div>

        <div className="relative flex min-h-0 flex-1">
          {!narrow || treeOpen ? (
            <aside
              className={cn(
                "shrink-0 overflow-y-auto border-r border-border",
                narrow
                  ? "absolute inset-x-0 z-20 max-h-[60%] border-b bg-background"
                  : "w-64",
              )}
            >
              <Tree
                files={files}
                revision={revision}
                together={together}
                comments={comments}
                onPick={pick}
              />
            </aside>
          ) : null}
          <div
            ref={column}
            onScroll={onScroll}
            className="flex min-w-0 flex-1 flex-col overflow-y-auto"
          >
            <div className="flex flex-col gap-3 p-3 pb-24">
              {read.state === "stale" ? <Stale again={read.again} /> : null}
              {!shownRev || typeof patch !== "string" ? (
                <Unread read={past} />
              ) : !marksRead ? null : (
                files.map((f) => (
                  <FileSection
                    key={`${revision}-${f.path}`}
                    file={f}
                    revision={revision}
                    together={together}
                    onViewed={view}
                    ctx={ctx}
                    comments={comments}
                    forceOpen={!!hit && hit.path === f.path}
                  />
                ))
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
                            onClick={() => resolve(c, !c.resolved)}
                            data-testid={`review-resolve-${c.id}`}
                          >
                            {c.resolved ? REVIEWS.reopen : REVIEWS.resolve}
                          </button>
                        ) : null}
                      </div>
                      <p className="break-words whitespace-pre-wrap">
                        {c.body}
                      </p>
                    </div>
                  ))}
                </section>
              ) : null}
            </div>
          </div>
        </div>

        {person ? (
          <div
            className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-background px-4 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]"
            data-testid="review-actions"
          >
            <span
              className="min-w-0 flex-1 text-xs text-muted-foreground"
              data-testid="review-drafts"
            >
              {batch.length
                ? REVIEWS.drafts(batch.length)
                : review.unresolved
                  ? REVIEWS.openComments(review.unresolved)
                  : REVIEWS.how}
            </span>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => setFinishing(true)}
              data-testid="review-finish"
              className="pointer-coarse:h-11"
            >
              {REVIEWS.finish}
            </Button>
          </div>
        ) : null}
        {me ? (
          <FinishReview
            open={finishing}
            onOpenChange={setFinishing}
            review={review}
            me={me}
            drafts={batch}
            calls={calls}
            onDone={() => {
              setFinishing(false);
              read.again();
            }}
          />
        ) : null}
      </div>
    </Screen>
  );
}
