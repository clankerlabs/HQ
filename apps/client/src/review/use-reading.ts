// src/review/use-reading.ts -- tells the others that I have a review open and which file I look at, while this page is in
// front of me: not from a tab behind others or a phone that was put away. The gateway keeps it on the socket and nowhere else
// (apps/gateway/src/workspace/readers.ts).

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import { useChat } from "@/chat/chat-provider.tsx";

/** How long a scroll has to rest before the file under it counts as read. */
const REST_MS = 250;
/** How far below the top of the page a file's head may still be for the file to be the one that is read. */
const HEAD_PX = 80;

/** The file at the top of the scrolled column. */
function fileAt(column: HTMLElement): string | null {
  const line = column.getBoundingClientRect().top + HEAD_PX;
  const files = [...column.querySelectorAll("[data-review-file]")];
  const at =
    files.findLast((f) => f.getBoundingClientRect().top <= line) ?? files[0];
  return at?.getAttribute("data-review-file") ?? null;
}

/** `review` null: nothing is open yet. The answer is the column to read and what its scrolling calls. */
export function useReading(review: string | null): {
  column: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
} {
  const { readReview } = useChat();
  const column = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [path, setPath] = useState<string | null>(null);
  const look = useCallback(() => {
    if (column.current) setPath(fileAt(column.current));
  }, []);
  const onScroll = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(look, REST_MS);
  }, [look]);

  useEffect(() => {
    if (review) look();
    return () => clearTimeout(timer.current);
  }, [review, look]);
  useEffect(() => {
    if (!review) return undefined;
    const say = () =>
      readReview(
        document.visibilityState === "visible" ? { review, path } : null,
      );
    say();
    document.addEventListener("visibilitychange", say);
    return () => document.removeEventListener("visibilitychange", say);
  }, [review, path, readReview]);
  useEffect(() => () => readReview(null), [review, readReview]);
  return { column, onScroll };
}
