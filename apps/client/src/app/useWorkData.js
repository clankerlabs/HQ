// src/app/useWorkData.js -- one read of the gateway that is made again when
// the workspace's work news arrives (the provider's `workTick`, already
// debounced), with the answer and the error. A newer read supersedes an older
// one that is still in flight.

import { useEffect, useState } from 'react';

import { useChat } from '@/chat/ChatProvider.jsx';

/** `load()` -> a promise of the data; `deps` are what it reads (api, workspace, ids...). */
export function useWorkData(load, deps) {
  const { workTick } = useChat();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let stale = false;
    load().then(
      (r) => !stale && (setData(r), setError(null)),
      (e) => !stale && setError(e.message),
    );
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, workTick]);
  return { data, error };
}
