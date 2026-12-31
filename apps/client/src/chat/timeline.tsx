// src/chat/timeline.tsx -- a list that reads oldest at the top and is held to
// the bottom while you are there: a channel's threads, or one thread's
// messages (the rows are the caller's).  Staying at the bottom as an answer
// grows, and keeping your place when an older page lands above you, are both
// done here from the scroll height.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowDown, LoaderCircle } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { useSubmit } from "@/app/use-submit.ts";
import { CHAT } from "@/copy/index.ts";

const NEAR = 64;

interface Props {
  children?: ReactNode;
  more?: boolean;
  onOlder?: () => unknown;
  moreLabel?: string;
  header?: ReactNode;
  testID?: string;
  resetKey?: string | null;
}

/** Where the list stood before an older page landed above it. */
interface Prepend {
  height: number;
  top: number;
}

/** `more` + `onOlder`: there is an older page (`moreLabel` is the button's words); `header` stands at the top when there is none. */
export function Timeline({
  children,
  more = false,
  onOlder,
  moreLabel = CHAT.loadEarlier,
  header,
  testID,
  resetKey = null,
}: Props) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const view = useRef<{ atBottom: boolean; prepend: Prepend | null }>({
    atBottom: true,
    prepend: null,
  });
  const [atBottom, setAtBottom] = useState(true);
  const page = useSubmit(); // when a page does not come, the button stays to try again
  const loading = page.busy;

  const toBottom = (smooth: boolean) => {
    const el = scroller.current;
    if (el)
      el.scrollTo({
        top: el.scrollHeight,
        behavior: smooth ? "smooth" : "auto",
      });
  };

  const older = async () => {
    if (loading || !more || !onOlder) return;
    const el = scroller.current;
    view.current.prepend = el
      ? { height: el.scrollHeight, top: el.scrollTop }
      : null;
    await page.run(async () => onOlder());
    // A page that brought nothing leaves nothing to hold still.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        view.current.prepend = null;
      }),
    );
  };

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollTop + el.clientHeight >= el.scrollHeight - NEAR;
    view.current.atBottom = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
    if (el.scrollTop < NEAR && more && !loading) older();
  };

  // An older page landed above: keep what you were reading still.
  useLayoutEffect(() => {
    const el = scroller.current;
    const p = view.current.prepend;
    if (!el || !p) return;
    if (el.scrollHeight !== p.height) {
      el.scrollTop = p.top + (el.scrollHeight - p.height);
      view.current.prepend = null;
    }
  });

  // Whatever grows (a new message, an answer, a card) keeps you at the bottom
  // if that is where you were.
  useEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => {
      if (view.current.atBottom && !view.current.prepend) toBottom(false);
    });
    ro.observe(el);
    // The list itself shrinking (the keyboard comes up under the composer) keeps the newest in sight too.
    if (scroller.current) ro.observe(scroller.current);
    return () => ro.disconnect();
  }, []);

  // A channel or a thread opens at its newest. The channel's list keeps one test id for every channel,
  // so what names the channel (`resetKey`) is part of the key: moving to another channel starts at the end.
  useLayoutEffect(() => {
    view.current.atBottom = true;
    view.current.prepend = null;
    setAtBottom(true);
    toBottom(false);
  }, [testID, resetKey]);

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scroller}
        data-testid={testID}
        onScroll={onScroll}
        className="absolute inset-0 overflow-x-hidden overflow-y-auto overscroll-contain"
      >
        <div
          ref={content}
          className="flex min-h-full flex-col justify-end pt-2 pb-3"
        >
          {more ? (
            <div className="flex justify-center py-3">
              <Button
                variant="ghost"
                size="sm"
                onClick={older}
                data-testid="load-earlier"
                disabled={loading}
              >
                {loading ? <LoaderCircle className="animate-spin" /> : null}
                {moreLabel}
              </Button>
            </div>
          ) : (
            header || null
          )}
          {children}
        </div>
      </div>
      {!atBottom ? (
        <Button
          size="icon"
          variant="secondary"
          data-testid="jump-latest"
          aria-label={CHAT.jumpLatest}
          onClick={() => toBottom(true)}
          className="absolute right-4 bottom-3 rounded-(--radius-control) border border-border"
        >
          <ArrowDown />
        </Button>
      ) : null}
    </div>
  );
}

/** The divider between two days of a thread. */
export function DayDivider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span className="h-px flex-1 bg-border" />
      <span className="label text-muted-foreground">{label}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}
