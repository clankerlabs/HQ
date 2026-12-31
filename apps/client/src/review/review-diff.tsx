// src/review/review-diff.tsx -- one file of a review's revision, line by line (src/review/diff.ts `parsePatch`), the
// way the old Changes view drew a diff (`DiffLines`): unified, or side by side. A line's number is a
// button: tapping it opens a draft comment on that line (its anchor, src/review/review.ts `lineAnchor`). Under a
// line: its thread (the comments made on it in this revision, each with Resolve) and the draft, if any.
// The words a search found are marked; the current one is outlined and scrolled to by the page.

import { Fragment, useState, type ReactNode } from "react";
import { CircleCheck, MessageSquarePlus, Send } from "lucide-react";

import { Badge, Button, Textarea, cn } from "@clankerlabs/common/ui";
import {
  anchorKey,
  highlight,
  lineAnchor,
  splitRows,
} from "@/review/review.ts";
import { CHAT, REVIEWS } from "@/copy/index.ts";
import { ago } from "@/team/workspace.ts";
import { Who } from "@/chat/identity.tsx";
import type { PatchLine, PatchLineKind } from "./diff.ts";
import type {
  Anchor,
  FindHit,
  LineAnchor,
  ReviewComment,
  ReviewDraft,
  ReviewFile,
} from "./review-shape.ts";

/**
 * What the page hands every file's lines: how to lay them out, what to mark, the threads and drafts by
 * anchor, which draft is being written, and what to do when the person acts on a line.
 */
export interface DiffContext {
  layout: "unified" | "split";
  wrap: boolean;
  query: string;
  hit: FindHit | null;
  threads: Map<string, ReviewComment[]>;
  drafts: ReviewDraft[];
  editing: string | null;
  canWrite: boolean;
  now: number;
  onLine: (anchor: Anchor) => void;
  onSaveDraft: (anchor: Anchor, body: string) => void;
  onRemoveDraft: (key: string) => void;
  onEdit: (key: string | null) => void;
  onResolve: (comment: ReviewComment, resolved: boolean) => void;
}

interface FileView {
  file: ReviewFile;
  revision: number;
  ctx: DiffContext;
}

const LINE_TONE: Record<PatchLineKind, string> = {
  add: "bg-success/10 text-success",
  del: "bg-destructive/10 text-destructive",
  hunk: "text-dim",
  ctx: "text-body",
  note: "text-dim italic",
};
const SIGN: Partial<Record<PatchLineKind, string>> = { add: "+", del: "−" };

function Marked({ text, query }: { text: string; query: string }): ReactNode {
  return highlight(text, query).map((p, i) =>
    p.hit ? (
      <mark
        key={i}
        className="bg-warning/40 text-inherit"
        data-testid="find-mark"
      >
        {p.text}
      </mark>
    ) : (
      <Fragment key={i}>{p.text}</Fragment>
    ),
  );
}

/** On a touch screen a line is high enough to hit; on a phone (Unified) it has one number, not two. */
const TOUCH_LINE = "pointer-coarse:min-h-8 pointer-coarse:py-1.5";

/** A line number: a button that opens a draft on the line when it takes a comment and this person may write. */
function LineNo({
  n,
  anchor,
  path,
  onLine,
  can,
  className,
}: {
  n: number | null;
  anchor: Anchor | null;
  path: string;
  onLine: (anchor: Anchor) => void;
  can: boolean;
  className?: string;
}) {
  if (!n)
    return <span className={cn("w-10 shrink-0 pr-2 select-none", className)} />;
  if (!anchor || !can)
    return (
      <span
        className={cn(
          "w-10 shrink-0 pr-2 text-right text-dim tabular-nums select-none",
          className,
        )}
      >
        {n}
      </span>
    );
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation(); // the line under it takes a finger's tap too (`tapLine`)
        onLine(anchor);
      }}
      title={REVIEWS.commentOn(anchor.line)}
      aria-label={REVIEWS.commentOn(anchor.line)}
      data-testid={`line-${path}-${anchor.side}-${anchor.line}`}
      className="w-10 shrink-0 pr-2 text-right text-dim tabular-nums select-none hover:bg-primary/15 hover:text-primary focus-visible:bg-primary/15 focus-visible:outline-none"
    >
      {n}
    </button>
  );
}

/** The comments on one line, oldest first, each with who, when, its words and Resolve. */
function Thread({
  comments,
  canWrite,
  onResolve,
  now,
}: {
  comments: ReviewComment[];
  canWrite: boolean;
  onResolve: DiffContext["onResolve"];
  now: number;
}) {
  const first = comments[0];
  return (
    <div
      className="flex flex-col gap-2 border-y border-border bg-card px-3 py-2 font-sans text-sm"
      data-testid="review-thread"
      data-anchor={first ? anchorKey(first) : undefined}
    >
      {comments.map((c) => (
        <div
          key={c.id}
          className={cn("flex gap-2", c.resolved && "opacity-60")}
          data-testid="review-comment"
          data-id={c.id}
          data-resolved={c.resolved ? "yes" : "no"}
        >
          <Who id={c.author} size="size-6" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-xs font-semibold">{c.author}</span>
              <time className="meta text-muted-foreground">
                {ago(now, c.created_at)}
              </time>
              {c.resolved ? (
                <Badge variant="success">
                  <CircleCheck /> {REVIEWS.resolved}
                </Badge>
              ) : null}
              {c.sent_at ? (
                <Badge variant="secondary" data-testid="review-comment-sent">
                  <Send /> {REVIEWS.sent}
                </Badge>
              ) : null}
              {canWrite ? (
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
        </div>
      ))}
    </div>
  );
}

/** The draft on one line: being written (a field, Save draft, Cancel), or kept (its words, Edit, Remove). */
function Draft({
  anchor,
  draft,
  editing,
  onSave,
  onEdit,
  onRemove,
  onCancel,
}: {
  anchor: Anchor;
  draft: ReviewDraft | null;
  editing: boolean;
  onSave: (body: string) => void;
  onEdit: () => void;
  onRemove: () => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(draft ? draft.body : "");
  if (!editing) {
    return (
      <div
        className="flex flex-col gap-1 border-y border-dashed border-primary/60 bg-primary/5 px-3 py-2 font-sans text-sm"
        data-testid="review-draft"
        data-anchor={anchorKey(anchor)}
      >
        <div className="tap-row flex items-center gap-2 pointer-coarse:gap-3">
          <Badge variant="warning">{REVIEWS.draft}</Badge>
          <button
            type="button"
            className="link-action ml-auto text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={onEdit}
            data-testid="review-draft-edit"
          >
            {CHAT.edit}
          </button>
          <button
            type="button"
            className="link-action text-xs pointer-coarse:min-h-11"
            onClick={onRemove}
            data-testid="review-draft-remove"
          >
            {REVIEWS.removeDraft}
          </button>
        </div>
        <p className="break-words whitespace-pre-wrap">
          {draft ? draft.body : ""}
        </p>
      </div>
    );
  }
  return (
    <form
      className="flex flex-col gap-2 border-y border-primary/60 bg-card px-3 py-2 font-sans"
      data-testid="review-draft-form"
      data-anchor={anchorKey(anchor)}
      onSubmit={(e) => {
        e.preventDefault();
        onSave(text);
      }}
    >
      <Textarea
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={REVIEWS.commentPlaceholder}
        aria-label={REVIEWS.commentOn(anchor.line)}
        data-testid="review-draft-input"
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSave(text);
          }
        }}
      />
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onCancel}
          data-testid="review-draft-cancel"
        >
          {CHAT.cancel}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={!text.trim()}
          data-testid="review-draft-save"
        >
          <MessageSquarePlus className="size-3.5" /> {REVIEWS.saveDraft}
        </Button>
      </div>
    </form>
  );
}

/**
 * What hangs under a line: its thread and its draft (each once, though in the side-by-side view a line of
 * context is in both columns).
 */
function Under({
  anchors,
  file,
  revision,
  ctx,
}: FileView & { anchors: (LineAnchor | null)[] }) {
  const seen = new Set<string>();
  const out: ReactNode[] = [];
  for (const a of anchors) {
    if (!a) continue;
    const full = { revision, path: file.path, side: a.side, line: a.line };
    const key = anchorKey(full);
    if (seen.has(key)) continue;
    seen.add(key);
    const thread = ctx.threads.get(key);
    const draft = ctx.drafts.find((d) => d.key === key) || null;
    const editing = ctx.editing === key;
    if (thread && thread.length)
      out.push(
        <Thread
          key={`t-${key}`}
          comments={thread}
          canWrite={ctx.canWrite}
          onResolve={ctx.onResolve}
          now={ctx.now}
        />,
      );
    if (draft || editing) {
      out.push(
        <Draft
          key={`d-${key}-${editing ? "e" : "v"}`}
          anchor={full}
          draft={draft}
          editing={editing}
          onSave={(body) => ctx.onSaveDraft(full, body)}
          onEdit={() => ctx.onEdit(key)}
          onRemove={() => ctx.onRemoveDraft(key)}
          onCancel={() => ctx.onEdit(null)}
        />,
      );
    }
  }
  return out.length ? <div className="min-w-0">{out}</div> : null;
}

/** A finger is wider than a line number: on a touch screen the whole line takes the tap. A mouse keeps selecting text. */
function tapLine(
  ctx: DiffContext,
  anchor: Anchor | null,
): (() => void) | undefined {
  if (!anchor || !ctx.canWrite) return undefined;
  return () => {
    if (
      globalThis.matchMedia("(pointer: coarse)").matches &&
      !globalThis.getSelection()?.toString()
    )
      ctx.onLine(anchor);
  };
}

function Text({
  line,
  query,
  wrap,
}: {
  line: PatchLine;
  query: string;
  wrap: boolean;
}) {
  return (
    <span
      className={cn(
        "pr-4",
        wrap ? "min-w-0 break-all whitespace-pre-wrap" : "whitespace-pre",
      )}
    >
      <Marked text={line.text} query={query} />
    </span>
  );
}

function Unified({ file, revision, ctx }: FileView): ReactNode {
  const lines = file.diff ? file.diff.lines : [];
  return lines.map((l, i) => {
    const anchor = lineAnchor(l);
    const full = anchor ? { revision, path: file.path, ...anchor } : null;
    const current =
      ctx.hit && ctx.hit.path === file.path && ctx.hit.index === i;
    return (
      <Fragment key={i}>
        <div
          onClick={tapLine(ctx, full)}
          className={cn(
            "flex",
            TOUCH_LINE,
            !ctx.wrap && "min-w-max",
            LINE_TONE[l.kind],
            current && "outline-2 -outline-offset-2 outline-warning",
          )}
          data-testid="diff-line"
          data-kind={l.kind}
          data-hit={current ? "current" : undefined}
        >
          <LineNo
            n={l.oldNo}
            anchor={l.kind === "del" ? full : null}
            path={file.path}
            onLine={ctx.onLine}
            can={ctx.canWrite}
            className={l.kind === "del" ? undefined : "max-sm:hidden"}
          />
          <LineNo
            n={l.newNo}
            anchor={l.kind !== "del" ? full : null}
            path={file.path}
            onLine={ctx.onLine}
            can={ctx.canWrite}
            className={l.kind === "del" ? "max-sm:hidden" : undefined}
          />
          <span className="w-4 shrink-0 select-none">
            {SIGN[l.kind] || " "}
          </span>
          <Text line={l} query={ctx.query} wrap={ctx.wrap} />
        </div>
        <Under anchors={[anchor]} file={file} revision={revision} ctx={ctx} />
      </Fragment>
    );
  });
}

function Cell({
  line,
  file,
  revision,
  ctx,
  index,
}: FileView & { line: PatchLine | null; index: number | undefined }) {
  if (!line) return <div className="min-w-0 flex-1 basis-0 bg-muted/30" />;
  const anchor = lineAnchor(line);
  const full = anchor ? { revision, path: file.path, ...anchor } : null;
  const left = line.kind === "del";
  const n = left ? line.oldNo : line.newNo;
  const current =
    ctx.hit && ctx.hit.path === file.path && ctx.hit.index === index;
  return (
    <div
      onClick={tapLine(ctx, full)}
      className={cn(
        "flex min-w-0 flex-1 basis-0 overflow-hidden",
        TOUCH_LINE,
        LINE_TONE[line.kind],
        current && "outline-2 -outline-offset-2 outline-warning",
      )}
      data-hit={current ? "current" : undefined}
    >
      <LineNo
        n={n}
        anchor={full}
        path={file.path}
        onLine={ctx.onLine}
        can={ctx.canWrite}
      />
      <span className="w-4 shrink-0 select-none">{SIGN[line.kind] || " "}</span>
      <span
        className={cn(
          "min-w-0 pr-2",
          ctx.wrap
            ? "break-all whitespace-pre-wrap"
            : "truncate whitespace-pre",
        )}
      >
        <Marked text={line.text} query={ctx.query} />
      </span>
    </div>
  );
}

function Split({ file, revision, ctx }: FileView): ReactNode {
  const lines = file.diff ? file.diff.lines : [];
  const index = new Map(lines.map((l, i) => [l, i]));
  const at = (l: PatchLine | null) => (l ? index.get(l) : undefined);
  return splitRows(lines).map((r, i) => {
    if ("full" in r) {
      return (
        <div
          key={i}
          className={cn("flex px-2", LINE_TONE[r.full.kind])}
          data-testid="diff-line"
          data-kind={r.full.kind}
        >
          <span className="whitespace-pre">{r.full.text}</span>
        </div>
      );
    }
    // A context line is the same line on both sides: one row of numbers each, one thread under it.
    const { left, right } = r;
    const same = left !== null && left === right;
    return (
      <Fragment key={i}>
        <div
          className="flex divide-x divide-border"
          data-testid="diff-line"
          data-kind={same ? left.kind : "pair"}
        >
          {same ? (
            <>
              <div
                className={cn(
                  "flex min-w-0 flex-1 basis-0 overflow-hidden",
                  LINE_TONE.ctx,
                )}
              >
                <span className="w-10 shrink-0 pr-2 text-right text-dim tabular-nums select-none">
                  {left.oldNo}
                </span>
                <span className="w-4 shrink-0" />
                <span
                  className={cn(
                    "min-w-0 pr-2",
                    ctx.wrap
                      ? "break-all whitespace-pre-wrap"
                      : "truncate whitespace-pre",
                  )}
                >
                  <Marked text={left.text} query={ctx.query} />
                </span>
              </div>
              <Cell
                line={right}
                file={file}
                revision={revision}
                ctx={ctx}
                index={at(right)}
              />
            </>
          ) : (
            <>
              <Cell
                line={left}
                file={file}
                revision={revision}
                ctx={ctx}
                index={at(left)}
              />
              <Cell
                line={right}
                file={file}
                revision={revision}
                ctx={ctx}
                index={at(right)}
              />
            </>
          )}
        </div>
        <Under
          anchors={[lineAnchor(left), lineAnchor(right)]}
          file={file}
          revision={revision}
          ctx={ctx}
        />
      </Fragment>
    );
  });
}

/**
 * One file's lines. `ctx`: {layout, wrap, query, hit, threads, drafts, editing, canWrite, now, onLine,
 * onSaveDraft, onRemoveDraft, onEdit, onResolve}.
 */
export function ReviewDiff({
  file,
  revision,
  ctx,
  testID,
}: FileView & { testID?: string }) {
  return (
    <div
      className={cn(
        "border-t border-border bg-code font-mono text-[11px] leading-5",
        ctx.layout === "split" ? "overflow-x-hidden" : "overflow-x-auto",
      )}
      data-testid={testID}
      data-layout={ctx.layout}
    >
      {ctx.layout === "split" ? (
        <Split file={file} revision={revision} ctx={ctx} />
      ) : (
        <Unified file={file} revision={revision} ctx={ctx} />
      )}
    </div>
  );
}
