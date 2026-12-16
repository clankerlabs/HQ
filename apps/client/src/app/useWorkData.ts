// src/app/useWorkData.ts -- one read of the gateway that is made again when
// the workspace's work news arrives (the provider's `workTick`, already
// debounced), with the answer and the error. A newer read supersedes an older
// one that is still in flight.

import { useEffect, useState, type DependencyList } from 'react';

import { useChat } from '@/chat/ChatProvider.tsx';
import { messageOf } from './hooks.ts';

/** `load()` -> a promise of the data; `deps` are what it reads (api, workspace, ids...). */
export function useWorkData<T>(load: () => Promise<T>, deps: DependencyList): { data: T | null; error: string | null } {
  const { workTick } = useChat();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    load().then(
      (r) => !stale && (setData(r), setError(null)),
      (e: unknown) => !stale && setError(messageOf(e)),
    );
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, workTick]);
  return { data, error };
}
