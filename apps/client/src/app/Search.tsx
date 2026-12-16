// src/app/Search.tsx -- words in a board's messages (the board's own search:
// `GET /threads?text=`). What comes back is THREADS: each one whose first
// message or any reply holds the words, shown by its first message. A result
// opens the thread.

import { useEffect, useState } from 'react';
import { useSearch } from 'wouter';
import { MessageSquareReply, Search as SearchIcon } from 'lucide-react';

import { Input } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import { firstLine, when } from '@/chat-view.ts';
import { CHAT } from '@/copy.ts';
import { plural } from '@/view.ts';
import { useChat, type BoardThread } from '@/chat/ChatProvider.tsx';
import { NameOf, Who } from '@/chat/Identity.tsx';
import { useApp } from './AppContext.tsx';
import { boardAt, messageOf } from './hooks.ts';
import { List, Screen } from './Screen.tsx';
import { StatePanel } from '@clankerlabs/common/ui';

/** What a search ran with and found: the threads, or why not. */
interface Ran {
  q: string;
  results?: BoardThread[];
  error?: string;
}

/** The query, marked in a line of text (as text: no markup is built from a message). */
function Marked({ text, q }: { text: string; q: string }) {
  const needle = q.trim();
  if (!needle) return text;
  const re = new RegExp(`(${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig');
  return String(text)
    .split(re)
    .map((part, i) => (part.toLowerCase() === needle.toLowerCase() ? <mark key={i} className="bg-primary/25 text-foreground">{part}</mark> : part));
}

const holds = <M extends { deleted?: boolean; text?: string | null }>(m: M | null | undefined, q: string): m is M => !!m && !m.deleted && String(m.text || '').toLowerCase().includes(q.trim().toLowerCase());

export function Search() {
  const { navigate } = useApp();
  const { state, me, board, actions } = useChat();
  const initial = new URLSearchParams(useSearch()).get('q') || '';
  const [q, setQ] = useState(initial);
  const [ran, setRan] = useState<Ran | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (text: string) => {
    const t = text.trim().slice(0, 200);
    if (!t || !actions) return;
    setBusy(true);
    try {
      const r = await actions.search(t);
      // Newest first: the board answers them oldest first.
      setRan({ q: t, results: ((r && r.threads) || []).filter((x) => x && x.message).reverse() });
    } catch (e) {
      setRan({ q: t, error: messageOf(e) });
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    setQ(initial);
    if (initial) run(initial);
  }, [initial, actions]);

  return (
    <Screen title={CHAT.searchTitle} testID="search" back={boardAt(board)}>
      <form
        className="relative border-b border-border p-3"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(boardAt(board, { page: 'search', q: q.trim() }), { replace: true });
          run(q);
        }}
      >
        <SearchIcon className="pointer-events-none absolute top-1/2 left-6 size-4 -translate-y-1/2 text-dim" />
        <Input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={CHAT.searchPlaceholder} aria-label={CHAT.searchPlaceholder} data-testid="search-input" enterKeyHint="search" className="pl-9" />
      </form>
      {ran && ran.results && ran.results.length ? (
        <List testID="search-results">
          {ran.results.map((t) => {
            const m = t.message;
            const who = store.authorOf(m);
            // The line that holds the words: the first message's, else the newest reply's.
            const hit = holds(m, ran.q) ? m : holds(t.last, ran.q) ? t.last : m;
            return (
              <li key={m.id}>
                <button
                  type="button"
                  data-testid={`result-${m.id}`}
                  onClick={() => navigate(boardAt(board, { channel: m.channel, thread: m.id }))}
                  className="flex w-full items-start gap-3 border-b border-border px-4 py-3 text-left hover:bg-accent/60"
                >
                  <Who id={who} size="size-8" />
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex items-baseline gap-2 text-xs">
                      <NameOf id={who} me={me} />
                      <span className="meta truncate text-muted-foreground">{store.titleOf(state, m.channel)}</span>
                      <span className="meta ml-auto shrink-0 text-muted-foreground">{when(m.createdAt, Date.now())}</span>
                    </span>
                    <span className="line-clamp-3 text-sm whitespace-pre-wrap text-body">
                      {hit !== m ? <span className="text-muted-foreground">{`${firstLine(m.text).slice(0, 80)} … `}</span> : null}
                      <Marked text={m.deleted ? CHAT.deleted : hit === m ? m.text : hit.text} q={ran.q} />
                    </span>
                    {t.replies ? (
                      <span className="meta flex items-center gap-1 text-muted-foreground">
                        <MessageSquareReply className="size-3" />
                        {plural(t.replies, 'reply', 'replies')}
                      </span>
                    ) : null}
                  </span>
                </button>
              </li>
            );
          })}
        </List>
      ) : (
        <StatePanel
          testID={ran ? 'search-none' : 'search-hint'}
          busy={busy}
          title={ran ? (ran.error ? ran.error : CHAT.searchNone(ran.q)) : CHAT.searchTitle}
          body={ran ? null : CHAT.searchHint}
          actions={ran ? [{ label: CHAT.backHome, variant: 'default', testID: 'search-home', onPress: () => navigate(boardAt(board)) }] : []}
        />
      )}
    </Screen>
  );
}
