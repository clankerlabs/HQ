// src/app/use-read.ts -- one thing a screen reads, on its lifecycle (src/app/read-lifecycle.ts).
//
// `key` is what it is about: another key starts again from nothing. `news` is what makes it worth reading
// again (a tick of the board's events): what is shown stays while the new read is out. A newer read
// replaces one still in flight, and an answer nobody waits for any more changes nothing.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DependencyList,
} from "react";

import {
  nextRead,
  unread,
  type ReadNews,
  type ReadSnapshot,
} from "@/app/read-lifecycle.ts";

interface Read<T> extends ReadSnapshot<T> {
  /** Read it again now ("Try again"). */
  again(): void;
}

const same = (a: DependencyList, b: DependencyList) =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

/** `load` null: what to read is not known yet. */
export function useRead<T>(
  load: (() => Promise<T>) | null,
  key: DependencyList,
  news: DependencyList = [],
): Read<T> {
  const [snap, setSnap] = useState<ReadSnapshot<T>>(unread);
  const [tick, setTick] = useState(0);
  const about = useRef<DependencyList | null>(null);
  useEffect(() => {
    const moved = about.current !== null && !same(about.current, key);
    about.current = key;
    let live = true;
    const tell = (n: ReadNews<T>) => {
      if (live) setSnap((s) => nextRead(s, n));
    };
    if (moved || !load) tell({ type: "reset" });
    if (load) {
      tell({ type: "read" });
      load().then(
        (data) => tell({ type: "succeeded", data }),
        (error: unknown) => tell({ type: "thrown", error }),
      );
    }
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...key, ...news, tick, load === null]);
  const again = useCallback(() => setTick((n) => n + 1), []);
  return { ...snap, again };
}
