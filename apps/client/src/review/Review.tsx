// src/review/Review.tsx -- one review (gateway GET /w/:ws/reviews/:id), at /reviews/:id.
//
//   the header   title, repository, base…head, who asked, the state, the revision picker, the linked
//                change if there is one, and a person's decisions (Approve, Request changes, Close, Reopen);
//                an agent signed in to the app is offered none (the gateway refuses it anyway)
//   the files    a tree (collapsed on a phone) with a viewed mark per file, kept in this browser per person,
//                review, revision and file (src/review.ts); unified or side by side; find in the changes
//   comments     a tap on a line number opens a draft there; drafts stay in this browser until "Submit
//                comments" posts them in one batch; each line's thread shows under it with Resolve
//   send         the chosen unresolved comments go to the agent that asked, as one message
//
// It reads again on review news (the provider's `reviewTick`), so a teammate's comment shows up here.

import { useCallback, useEffect, useMemo, useState, type SetStateAction } from 'react';
import { useParams } from 'wouter';
import { ChevronDown, ChevronRight, CircleCheck, ExternalLink, FileCode, Folder, GitPullRequest, Lock, MessageSquare, PanelLeft, Search, Send, X } from 'lucide-react';
import { toast } from 'sonner';

import { Badge, Button, Input, Segmented, StatePanel, cn } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import {
  anchorKey,
  canDecide,
  decisions,
  draftBatch,
  draftsKey,
  dropDraft,
  fileTree,
  findHits,
  isViewed,
  otherRevisions,
  parseDrafts,
  parseViewed,
  putDraft,
  reviewFiles,
  sendable,
  serializeDrafts,
  serializeViewed,
  setViewed,
  threadsOf,
  unresolvedIn,
  viewedCount,
  viewedKey,
} from '@/review.ts';
import { ago, short } from '@/view.ts';
import { CHAT, REVIEWS } from '@/copy.ts';
import { useApp } from '@/app/AppContext.tsx';
import { useNarrow, useNow } from '@/app/hooks.ts';
import { Screen } from '@/app/Screen.tsx';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Who } from '@/chat/Identity.tsx';
import { ResponsiveSheet } from '@/components/ui/responsive-sheet.tsx';
import { ReviewDiff, type DiffContext } from './ReviewDiff.tsx';
import { StateBadge } from './Reviews.tsx';
import { failureOf, type Anchor, type ReviewComment, type ReviewDetail, type ReviewDraft, type ReviewFile, type ReviewRevision, type ReviewState } from './shared.ts';

const BACK = '/agents?tab=reviews';
const STATUS_TONE: Record<string, string> = { A: 'text-success', D: 'text-destructive' };
const shortRef = (ref: string | null | undefined): string => {
  const s = String(ref || '');
  return /^[0-9a-f]{7,64}$/.test(s) ? short(s) : s;
};

/** A value kept in this person's storage (settings.ts `scoped`), read once per key and written on change. */
function useKept<T>(key: string | null, parse: (raw: string | null | undefined) => T, serialize: (value: T) => string) {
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
        const next = typeof fn === 'function' ? (fn as (prev: T) => T)(prev) : fn;
        if (host && key) host.storage.set(key, serialize(next)).catch(() => {});
        return next;
      });
    },
    [host, key, serialize],
  );
  return [value, update, loaded === key] as const;
}

function scrollToFile(path: string) {
  const el = Array.from(document.querySelectorAll('[data-review-file]')).find((x) => x.getAttribute('data-review-file') === path);
  if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function Tree({ files, revision, viewed, comments, onPick }: { files: ReviewFile[]; revision: number; viewed: Set<string>; comments: ReviewComment[]; onPick: (path: string) => void }) {
  const rows = fileTree(files);
  return (
    <nav className="flex flex-col py-1 font-mono text-xs" data-testid="review-tree" aria-label={REVIEWS.files}>
      {rows.map((r) =>
        r.kind === 'dir' ? (
          <div key={`d-${r.path}`} className="flex items-center gap-1.5 truncate px-3 pt-2 pb-1 text-dim" title={r.path}>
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
            className={cn('flex min-h-8 items-center gap-1.5 py-1 pr-3 text-left hover:bg-accent', r.depth ? 'pl-7' : 'pl-3', isViewed(viewed, revision, r.file.path) && 'text-muted-foreground')}
          >
            {isViewed(viewed, revision, r.file.path) ? <CircleCheck className="size-3.5 shrink-0 text-success" /> : r.file.withheld ? <Lock className="size-3.5 shrink-0 text-warning" /> : <FileCode className="size-3.5 shrink-0 text-dim" />}
            <span className="min-w-0 flex-1 truncate">{r.name}</span>
            {unresolvedIn(comments, revision, r.file.path) ? <MessageSquare className="size-3 shrink-0 text-warning" /> : null}
            <span className={cn('w-3 shrink-0 font-semibold', STATUS_TONE[r.file.status] || 'text-warning')}>{r.file.status}</span>
          </button>
        ),
      )}
    </nav>
  );
}

function FileSection({ file, revision, viewed, onViewed, ctx, comments, forceOpen }: { file: ReviewFile; revision: number; viewed: Set<string>; onViewed: (path: string, on: boolean) => void; ctx: DiffContext; comments: ReviewComment[]; forceOpen: boolean }) {
  const seen = isViewed(viewed, revision, file.path);
  const [open, setOpen] = useState(!seen);
  useEffect(() => {
    setOpen(!seen);
  }, [seen]);
  const shown = open || forceOpen;
  const can = !!file.diff && file.diff.lines.length > 0;
  const count = unresolvedIn(comments, revision, file.path);
  return (
    <section className="border border-border bg-card" data-review-file={file.path} data-testid={`review-file-${file.path}`}>
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-card px-2 py-1.5 font-mono text-xs">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={shown} className="flex min-w-0 flex-1 items-center gap-2 text-left" data-testid={`review-file-toggle-${file.path}`}>
          {shown ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
          <span className={cn('w-3 shrink-0 font-semibold', STATUS_TONE[file.status] || 'text-warning')}>{file.status}</span>
          <span className="min-w-0 flex-1 truncate" title={file.path}>{file.path}</span>
        </button>
        {count ? (
          <span className="flex shrink-0 items-center gap-1 text-warning">
            <MessageSquare className="size-3.5" />
            {count}
          </span>
        ) : null}
        {file.withheld ? null : (
          <span className="shrink-0 tabular-nums">
            <span className="text-success">+{file.added}</span> <span className="text-destructive">−{file.removed}</span>
          </span>
        )}
        <label className="flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 pl-2 font-sans text-xs text-muted-foreground select-none">
          <input type="checkbox" className="size-4 accent-primary" checked={seen} onChange={(e) => onViewed(file.path, e.target.checked)} data-testid={`review-viewed-${file.path}`} />
          {REVIEWS.viewed}
        </label>
      </header>
      {!shown ? null : file.withheld ? (
        <p className="flex items-center gap-2 px-3 py-2 text-xs text-warning" data-testid={`review-withheld-${file.path}`}>
          <Lock className="size-3.5" /> {REVIEWS.withheld}
        </p>
      ) : can ? (
        <ReviewDiff file={file} revision={revision} ctx={ctx} testID={`review-diff-${file.path}`} />
      ) : (
        <p className="px-3 py-2 text-xs text-muted-foreground">{REVIEWS.noLines}</p>
      )}
    </section>
  );
}

function SendSheet({ open, onOpenChange, comments, onSend }: { open: boolean; onOpenChange: (open: boolean) => void; comments: ReviewComment[]; onSend: (ids: number[]) => Promise<void> }) {
  const list = sendable(comments);
  const [picked, setPicked] = useState<Set<number>>(() => new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setPicked(new Set(sendable(comments).map((c) => c.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const flip = (id: number) => setPicked((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set(s).add(id)));
  const send = async () => {
    setBusy(true);
    try {
      await onSend([...picked]);
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ResponsiveSheet open={open} onOpenChange={onOpenChange} title={REVIEWS.sendTitle} description={REVIEWS.sendBody}>
      <div className="flex flex-col gap-3" data-testid="review-send-sheet">
        {list.length ? (
          <ul className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto">
            {list.map((c) => (
              <li key={c.id}>
                <label className="flex min-h-11 cursor-pointer items-start gap-3 border border-border p-2 text-sm hover:bg-accent">
                  <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={picked.has(c.id)} onChange={() => flip(c.id)} data-testid={`review-send-pick-${c.id}`} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate font-mono text-xs text-muted-foreground">{`${c.path}:${c.line} · ${REVIEWS.onRevision(c.revision)} · ${c.author}`}</span>
                    <span className="line-clamp-3 break-words whitespace-pre-wrap">{c.body}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{REVIEWS.sendNone}</p>
        )}
        <Button onClick={send} disabled={busy || !picked.size} data-testid="review-send-go">
          <Send className="size-4" /> {REVIEWS.sendPicked(picked.size)}
        </Button>
      </div>
    </ResponsiveSheet>
  );
}

export function ReviewPage() {
  const { id = '' } = useParams();
  const { api, workspace } = useApp();
  const { me, reviewTick, state } = useChat();
  const narrow = useNarrow();
  const now = useNow(30000);
  const [review, setReview] = useState<ReviewDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [picked, setPicked] = useState<number | null>(null); // the revision shown; null is the latest
  const [older, setOlder] = useState<ReviewRevision | null>(null); // {n, files, patch} of an older revision
  const [layout, setLayout] = useState<'unified' | 'split' | null>(null); // none picked follows the width
  const [query, setQuery] = useState('');
  const [hitAt, setHitAt] = useState(0);
  const [treeOpen, setTreeOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [viewed, setViewedSet] = useKept(id ? viewedKey(id) : null, parseViewed, serializeViewed);
  const [drafts, setDrafts] = useKept(id ? draftsKey(id) : null, parseDrafts, serializeDrafts);
  const person = canDecide(me);

  const load = useCallback(async () => {
    try {
      const r = await api.review(workspace, id);
      setReview(r);
      setError(null);
      setMissing(false);
    } catch (e) {
      const failure = failureOf(e);
      if (failure.status === 404) setMissing(true);
      else setError(failure.message);
    }
  }, [api, workspace, id]);
  useEffect(() => {
    load();
  }, [load, reviewTick]);

  const latest = review ? review.revision : 0;
  const revision = picked && picked !== latest ? picked : latest;
  useEffect(() => {
    if (!review || revision === latest) return undefined;
    let stale = false;
    setOlder(null);
    api.reviewRevision(workspace, id, revision).then(
      (r: ReviewRevision) => !stale && setOlder(r),
      (e: unknown) => !stale && toast(CHAT.actionFailed(failureOf(e).message)),
    );
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, workspace, id, revision, latest]);

  const shownRev = review ? (revision === latest ? review.revisions.find((x) => x.n === latest) : older) : null;
  const patch = review ? (revision === latest ? review.patch : older && older.patch) : null;
  const files = useMemo(() => (shownRev && typeof patch === 'string' ? reviewFiles(shownRev.files, patch) : []), [shownRev, patch]);
  const comments = useMemo(() => (review ? review.comments : []), [review]);
  const threads = useMemo(() => threadsOf(comments, revision), [comments, revision]);
  const others = otherRevisions(comments, revision);
  const hits = useMemo(() => findHits(files, query), [files, query]);
  const hit = hits[Math.min(hitAt, hits.length - 1)] ?? null;

  useEffect(() => setHitAt(0), [query]);
  useEffect(() => {
    if (!hit) return;
    const el = document.querySelector('[data-hit="current"]');
    if (el) el.scrollIntoView({ block: 'center' });
  }, [hit]);

  if (missing) return <Screen title={REVIEWS.title} back={BACK} testID="review"><StatePanel testID="review-missing" tone="warning" title={REVIEWS.missing} body={REVIEWS.missingBody} /></Screen>;
  if (!review) return <Screen title={REVIEWS.title} back={BACK} testID="review" loading={!error} error={error} />;

  const act = async (what: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(what);
    try {
      await fn();
      await load();
    } catch (e) {
      toast(CHAT.actionFailed(failureOf(e).message));
    } finally {
      setBusy(null);
    }
  };
  const decide = (s: ReviewState) => act(`state-${s}`, async () => {
    await api.setReviewState(workspace, id, s);
    toast(REVIEWS.decided[s]);
  });
  const resolve = (c: ReviewComment, resolved: boolean) => act(`resolve-${c.id}`, () => api.resolveComment(workspace, id, c.id, resolved));
  const batch = draftBatch(drafts);
  const submit = () => act('submit', async () => {
    const r = await api.commentReview(workspace, id, batch);
    setDrafts([]);
    setEditing(null);
    toast(REVIEWS.submitted(((r && r.comments) || batch).length));
  });
  const send = (ids: number[]) => act('send', async () => {
    await api.sendReviewToAgent(workspace, id, ids);
    toast(REVIEWS.sendDone);
  });

  const ctx: DiffContext = {
    layout: layout || (narrow ? 'unified' : 'split'),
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
    onRemoveDraft: (key: string) => setDrafts((d: ReviewDraft[]) => dropDraft(d, key)),
    onEdit: setEditing,
    onResolve: resolve,
  };
  const by = review.author_agent || review.author;
  const pick = (path: string) => {
    if (narrow) setTreeOpen(false);
    scrollToFile(path);
  };
  const open = sendable(comments).length;

  return (
    <Screen title={review.title} back={BACK} testID="review">
      <div className="flex min-h-0 flex-1 flex-col" data-testid={`review-${review.id}`}>
        <div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <StateBadge state={review.state} testID="review-state" />
            <span className="flex items-center gap-1 font-mono text-foreground">
              <GitPullRequest className="size-3.5" />
              {review.repo}
            </span>
            <span className="font-mono" data-testid="review-range">{`${shortRef(shownRev ? shownRev.base : review.base)}…${short(shownRev ? shownRev.head : review.head)}`}</span>
            <span className="flex items-center gap-1.5">
              <Who id={by} size="size-5" />
              {store.isAgent(by) ? store.nameOf(state, by) : by}
            </span>
            <span>{ago(now, review.updated_at)}</span>
            {review.pr_url ? (
              <a href={review.pr_url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-primary hover:underline" data-testid="review-link">
                {REVIEWS.linked} <ExternalLink className="size-3.5" />
              </a>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="label">{REVIEWS.revisionPick}</span>
              <select
                value={revision}
                onChange={(e) => setPicked(Number(e.target.value))}
                className="h-9 border border-input bg-card px-2 font-mono text-xs text-foreground"
                data-testid="review-revision"
              >
                {review.revisions.map((r) => (
                  <option key={r.n} value={r.n}>{`${REVIEWS.revision(r.n)} · ${short(r.head)}`}</option>
                ))}
              </select>
            </label>
            {person ? (
              <div className="ml-auto flex flex-wrap gap-2" data-testid="review-decisions">
                {decisions(review.state).map((s) => (
                  <Button key={s} size="sm" variant={s === 'approved' ? 'default' : 'outline'} disabled={!!busy} onClick={() => decide(s)} data-testid={`review-decide-${s}`}>
                    {REVIEWS.decide[s]}
                  </Button>
                ))}
              </div>
            ) : (
              <p className="ml-auto text-xs text-muted-foreground" data-testid="review-people-only">{REVIEWS.peopleOnly}</p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2">
          <Button variant="outline" size="sm" onClick={() => setTreeOpen((o) => !o)} aria-expanded={narrow ? treeOpen : true} data-testid="review-tree-toggle" className={cn(!narrow && 'hidden')}>
            <PanelLeft className="size-3.5" /> {treeOpen ? REVIEWS.hideFiles : REVIEWS.showFiles}
          </Button>
          <Segmented label={REVIEWS.layout} testID="review-layout" value={ctx.layout} onChange={setLayout} options={[{ value: 'unified', label: REVIEWS.unified }, { value: 'split', label: REVIEWS.split }]} />
          <div className="flex min-w-48 flex-1 items-center gap-1">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-dim" />
              <Input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && hits.length) {
                    e.preventDefault();
                    setHitAt((i) => (e.shiftKey ? (i - 1 + hits.length) % hits.length : (i + 1) % hits.length));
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
                <span className="meta shrink-0 text-muted-foreground tabular-nums" data-testid="review-find-count">{REVIEWS.findCount(hits.length ? Math.min(hitAt, hits.length - 1) + 1 : 0, hits.length)}</span>
                <Button variant="ghost" size="sm" disabled={!hits.length} onClick={() => setHitAt((i) => (i - 1 + hits.length) % hits.length)} data-testid="review-find-prev">{REVIEWS.findPrev}</Button>
                <Button variant="ghost" size="sm" disabled={!hits.length} onClick={() => setHitAt((i) => (i + 1) % hits.length)} data-testid="review-find-next">{REVIEWS.findNext}</Button>
                <Button variant="ghost" size="icon" aria-label={CHAT.cancel} onClick={() => setQuery('')}>
                  <X className="size-4" />
                </Button>
              </>
            ) : null}
          </div>
          <span className="meta text-muted-foreground" data-testid="review-viewed-count">{REVIEWS.viewedCount(viewedCount(viewed, revision, files), files.length)}</span>
        </div>

        <div className="relative flex min-h-0 flex-1">
          {!narrow || treeOpen ? (
            <aside className={cn('shrink-0 overflow-y-auto border-r border-border', narrow ? 'absolute inset-x-0 z-20 max-h-[60%] border-b bg-background' : 'w-64')}>
              <Tree files={files} revision={revision} viewed={viewed} comments={comments} onPick={pick} />
            </aside>
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
            <div className="flex flex-col gap-3 p-3 pb-24">
              {!shownRev || typeof patch !== 'string' ? (
                <StatePanel busy title={CHAT.loading} />
              ) : (
                files.map((f) => (
                  <FileSection
                    key={`${revision}-${f.path}`}
                    file={f}
                    revision={revision}
                    viewed={viewed}
                    onViewed={(path, on) => setViewedSet((v: Set<string>) => setViewed(v, revision, path, on))}
                    ctx={ctx}
                    comments={comments}
                    forceOpen={!!hit && hit.path === f.path}
                  />
                ))
              )}
              {others.length ? (
                <section className="flex flex-col gap-2" data-testid="review-other-revisions">
                  <h2 className="eyebrow px-1">{REVIEWS.elsewhere}</h2>
                  {others.map((c) => (
                    <div key={c.id} className={cn('flex flex-col gap-1 border border-border bg-card p-3 text-sm', c.resolved && 'opacity-60')} data-testid="review-comment" data-id={c.id}>
                      <div className="flex flex-wrap items-baseline gap-2">
                        <button type="button" className="link-action font-mono text-xs" onClick={() => setPicked(c.revision)}>{`${c.path}:${c.line} · ${REVIEWS.onRevision(c.revision)}`}</button>
                        <span className="text-xs text-muted-foreground">{c.author}</span>
                        {c.resolved ? <Badge variant="success">{REVIEWS.resolved}</Badge> : null}
                        {person ? (
                          <button type="button" className="link-action ml-auto text-xs" onClick={() => resolve(c, !c.resolved)} data-testid={`review-resolve-${c.id}`}>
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
          </div>
        </div>

        {person ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-background px-4 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]" data-testid="review-actions">
            <span className="meta min-w-0 flex-1 truncate text-muted-foreground" data-testid="review-drafts">{batch.length ? REVIEWS.drafts(batch.length) : review.unresolved ? REVIEWS.openComments(review.unresolved) : ''}</span>
            <Button variant="outline" size="sm" disabled={!review.author_agent || !open || !!busy} title={review.author_agent ? undefined : REVIEWS.noAgent} onClick={() => setSendOpen(true)} data-testid="review-send">
              <Send className="size-3.5" /> {REVIEWS.sendTitle}
            </Button>
            <Button size="sm" disabled={!batch.length || !!busy} onClick={submit} data-testid="review-submit">
              {REVIEWS.submit}
            </Button>
          </div>
        ) : null}
        <SendSheet open={sendOpen} onOpenChange={setSendOpen} comments={comments} onSend={send} />
      </div>
    </Screen>
  );
}
