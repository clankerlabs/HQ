// src/app/tabs.tsx -- the three places of the app: Home, Team, You (src/app/places.ts says what each holds and which one an
// address belongs to).
//
// On a phone it is a bar along the bottom (a word each, 56 px and the safe area), with the count of what waits on you on
// Home. On a wide screen the same three close the list. The bar is for the front of a place only: it is gone while a
// conversation, a channel, a review or a search is open (they have their own way back) and while the keyboard is up (it
// would sit on top of the keys).

import { useEffect, useState } from "react";
import { useLocation } from "wouter";

import { cn } from "@clankerlabs/common/ui";
import { YOU, whereIs, type Place } from "@/app/places.ts";
import { boardPath } from "@/team/workspace.ts";
import { TABS } from "@/copy/index.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { useApp } from "./app-context.tsx";
import { useWaiting } from "../home/use-waiting.ts";

const LIST: readonly Place[] = ["home", "team", "you"];

/**
 * Is the on-screen keyboard up? The visible height fell well below the tallest
 * it has been at this width: the keyboard covers the bottom of the page and the
 * page's visual viewport shrinks (iOS), or the page itself shrinks (Android).
 */
function useKeyboardUp(): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    const vv = globalThis.visualViewport;
    if (!vv) return undefined;
    let width = vv.width;
    let tallest = Math.max(vv.height, globalThis.innerHeight || 0);
    const read = () => {
      if (Math.abs(vv.width - width) > 1) {
        // turned, or resized: a new measure
        width = vv.width;
        tallest = vv.height;
      }
      tallest = Math.max(tallest, vv.height);
      setUp(tallest - vv.height > 120);
    };
    read();
    vv.addEventListener("resize", read);
    return () => vv.removeEventListener("resize", read);
  }, []);
  return up;
}

/** The three entries. `bar` is the phone's: a row along the bottom. */
export function TabBar({ bar = false }: { bar?: boolean }) {
  const { navigate } = useApp();
  const { homeBoard, space } = useChat();
  const [path] = useLocation();
  const on = whereIs(path).place;
  const { count: waiting } = useWaiting();
  const to: Record<Place, string> = {
    home: homeBoard ? boardPath(homeBoard) : "/",
    team: space ? boardPath(space, { page: "team" }) : "/team",
    you: YOU,
  };
  return (
    <nav
      aria-label={TABS.label}
      data-testid="tabbar"
      className={cn(
        "flex shrink-0 border-t border-border",
        bar && "bg-sidebar pb-[env(safe-area-inset-bottom)]",
      )}
    >
      {LIST.map((key) => (
        <button
          key={key}
          type="button"
          data-testid={`tab-${key}`}
          aria-current={on === key ? "page" : undefined}
          onClick={() => navigate(to[key])}
          className={cn(
            "flex h-14 min-w-0 flex-1 items-center justify-center gap-1.5 text-sm font-medium transition-colors active:bg-accent",
            on === key
              ? "text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {TABS[key]}
          {key === "home" && waiting > 0 ? (
            <span
              data-testid="tab-home-count"
              className="flex h-5 min-w-5 items-center justify-center rounded-(--radius-pill) bg-primary px-1 font-meta text-xs leading-none font-semibold text-primary-foreground tabular-nums"
            >
              {waiting > 9 ? "9+" : waiting}
            </span>
          ) : null}
        </button>
      ))}
    </nav>
  );
}

/** The phone's bar: only at the front of a place, never with the keyboard up. */
export function PhoneTabs() {
  const [path] = useLocation();
  const keyboard = useKeyboardUp();
  if (keyboard || !whereIs(path).root) return null;
  return <TabBar bar />;
}
