// src/app/screen.tsx -- the frame every full-page screen shares (Team,
// You, Search, a review): the header with its
// back arrow, the not-ready-yet states, and the readable column.
//
// The back arrow is the layout's decision, not the screen's: on a phone a
// screen replaces the conversation list, so it shows the way back (`back`,
// the list by default); on a wide screen the list is already beside it. The front
// of a place (Team, You) passes `back={null}`: nothing is behind it.

import type { ReactNode } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { cn } from "@clankerlabs/common/ui";
import { CHAT } from "@/copy/index.ts";
import { useApp } from "./app-context.tsx";
import type { ReadSnapshot } from "@/app/read-lifecycle.ts";
import { messageOf } from "@/api/failure.ts";
import { useNarrow } from "./hooks.ts";
import { StatePanel } from "@clankerlabs/common/ui";

interface ScreenHeaderProps {
  title: ReactNode;
  onBack: (() => void) | null;
  children?: ReactNode;
}

function ScreenHeader({ title, onBack, children }: ScreenHeaderProps) {
  return (
    <header
      className={cn(
        "flex min-h-14 shrink-0 items-center gap-2 border-b border-border px-2 pt-[env(safe-area-inset-top)] sm:px-4",
        !onBack && "pl-4",
      )}
    >
      {onBack ? (
        <Button
          variant="ghost"
          size="icon"
          onClick={onBack}
          aria-label={CHAT.back}
          data-testid="screen-back"
        >
          <ArrowLeft className="size-5" />
        </Button>
      ) : null}
      <h1 className="min-w-0 flex-1 truncate text-base font-semibold">
        {title}
      </h1>
      {children}
    </header>
  );
}

interface ScreenProps {
  title: ReactNode;
  /** The address the back arrow goes to on a phone; null for a tab root. */
  back?: string | null;
  /** Is it behind another screen that a wide window does not show beside it: the arrow is there at every width. */
  deep?: boolean;
  testID?: string;
  loading?: boolean;
  error?: string | null;
  actions?: ReactNode;
  children?: ReactNode;
}

/**
 * A screen. `loading` / `error` stand in for the body until it has
 * something to show (the error wins); `actions` sit at the header's right.
 */
export function Screen({
  title,
  back = "/",
  deep = false,
  testID,
  loading = false,
  error = null,
  actions = null,
  children,
}: ScreenProps) {
  const { navigate } = useApp();
  const narrow = useNarrow();
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid={testID}>
      <ScreenHeader
        title={title}
        onBack={(narrow || deep) && back ? () => navigate(back) : null}
      >
        {actions}
      </ScreenHeader>
      {error ? (
        <StatePanel tone="error" title={error} />
      ) : loading ? (
        <StatePanel busy title={CHAT.loading} />
      ) : (
        children
      )}
    </div>
  );
}

/** The scrolling, readable column most screens put their sections in. */
export function Page({
  children,
  narrow = false,
  flush = false,
}: {
  children?: ReactNode;
  narrow?: boolean;
  /** Its lines reach the edges. */ flush?: boolean;
}) {
  return (
    <div className="flex-1 overflow-y-auto">
      <div
        className={cn(
          "mx-auto flex w-full flex-col gap-6 py-4 pb-[max(2rem,env(safe-area-inset-bottom))]",
          !flush && "px-4",
          narrow ? "max-w-2xl" : "max-w-3xl",
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** A full-width list (Search, History) that scrolls under the header. */
export function List({
  children,
  testID,
}: {
  children?: ReactNode;
  testID?: string;
}) {
  return (
    <ul
      className="flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]"
      data-testid={testID}
    >
      {children}
    </ul>
  );
}

export function Section({
  title,
  children,
  testID,
}: {
  title: ReactNode;
  children?: ReactNode;
  testID?: string;
}) {
  return (
    <section className="flex flex-col gap-2" data-testid={testID}>
      <h2 className="eyebrow px-1">{title}</h2>
      <div className="flex flex-col gap-4 rounded-(--radius-panel) border border-border bg-card p-4">
        {children}
      </div>
    </section>
  );
}

/** A part of a place's front page: its name, one thing to do, and its lines, with no box around them. */
export function Group({
  title,
  testID,
  action = null,
  children,
}: {
  title: ReactNode;
  testID?: string;
  action?: { label: string; onPress: () => void; testID: string } | null;
  children?: ReactNode;
}) {
  return (
    <section className="flex flex-col" data-testid={testID}>
      <div className="flex min-h-9 items-center justify-between gap-3 px-4">
        <h2 className="eyebrow">{title}</h2>
        {action ? (
          <button
            type="button"
            className="tap text-xs text-muted-foreground hover:text-foreground"
            onClick={action.onPress}
            data-testid={action.testID}
          >
            {action.label}
          </button>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/** One line of a front page that opens something. */
export function LinkRow({
  title,
  sub,
  end,
  onOpen,
  testID,
  children,
}: {
  title: ReactNode;
  sub?: ReactNode;
  end?: ReactNode;
  onOpen: () => void;
  testID?: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid={testID}
      className="flex min-h-14 w-full min-w-0 items-center gap-3 px-4 py-2 text-left hover:bg-accent/60"
    >
      {children}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm text-foreground">{title}</span>
        {sub ? (
          <span className="truncate text-xs text-muted-foreground">{sub}</span>
        ) : null}
      </span>
      {end}
      <ChevronRight aria-hidden className="size-4 shrink-0 text-dim" />
    </button>
  );
}

/** What stands where a read's data would be, until there is some: loading, or why not with a way to try again. */
export function Unread({
  read,
  testID,
}: {
  read: ReadSnapshot<unknown> & { again: () => void };
  testID?: string;
}) {
  if (read.state !== "failed" && read.state !== "missing")
    return <StatePanel busy title={CHAT.loading} testID={testID} />;
  return (
    <StatePanel
      tone="error"
      title={CHAT.couldNotLoad}
      detail={messageOf(read.error)}
      testID={testID ? `${testID}-failed` : "read-failed"}
      actions={[
        { label: CHAT.tryAgain, onPress: read.again, testID: "read-again" },
      ]}
    />
  );
}

/** Said over what is shown when the last read of it failed. */
export function Stale({ again }: { again: () => void }) {
  return (
    <p
      className="flex shrink-0 items-center gap-3 border-b border-border border-l-[3px] border-l-warning bg-card px-4 py-2 text-xs text-warning"
      role="status"
      data-testid="stale"
    >
      {CHAT.outOfDate}
      <button type="button" className="link-action ml-auto" onClick={again}>
        {CHAT.tryAgain}
      </button>
    </p>
  );
}
