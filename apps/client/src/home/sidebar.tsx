// src/home/sidebar.tsx -- Home: the first steps while there are any, then the one list (home.tsx). On a phone it is the
// whole screen, with the message box to your agent at its foot; on a wide screen it stands beside whatever is open, with
// a button for a new conversation and the three places of the app closing it (src/app/tabs.tsx).

import { useSearch } from "wouter";
import { Search } from "lucide-react";

import { cn } from "@clankerlabs/common/ui";
import { APP_NAME, CHAT, HOME, SETTINGS } from "@/copy/index.ts";
import { useApp } from "@/app/app-context.tsx";
import { Logo } from "@/app/logo.tsx";
import { TabBar } from "@/app/tabs.tsx";
import { boardAt } from "@/app/hooks.ts";
import { useChat } from "../chat/chat-provider.tsx";
import { setupUrl } from "./first-run.tsx";
import { useWaiting } from "./use-waiting.ts";
import { FirstSteps } from "./first-steps-view.tsx";
import { AskBox, AskNew, HomeList } from "./home.tsx";
import { Dot } from "../chat/identity.tsx";

/** Said where my agents would be listed, once the first steps (which say it too) are put away. */
function NoAgent() {
  const link = setupUrl();
  return (
    <p
      className="flex flex-col gap-1 px-4 py-1 text-sm text-muted-foreground"
      data-testid="no-agent"
    >
      {CHAT.noAgents}
      {link ? (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          className="link-action self-start"
          data-testid="no-agent-setup"
        >
          {CHAT.startPod}
        </a>
      ) : null}
    </p>
  );
}

/** Said under what waits on me where no agent of mine answers, so the list is never an empty space. */
function Elsewhere() {
  const { navigate } = useApp();
  const { board, homeBoard, space } = useChat();
  const { count } = useWaiting();
  // Beside another space: the conversations with my agent are on Home.
  const away = board !== homeBoard;
  if (!away && count) return null;
  return (
    <div
      className="flex flex-col items-start px-4 text-sm text-muted-foreground"
      data-testid="home-elsewhere"
    >
      {away ? null : <p>{HOME.nothing}</p>}
      <button
        type="button"
        className="tap-row link-action"
        onClick={() =>
          navigate(away ? boardAt(homeBoard) : boardAt(space, { page: "team" }))
        }
        data-testid="home-elsewhere-open"
      >
        {away ? HOME.yours : HOME.openTeam}
      </button>
    </div>
  );
}

export function Sidebar({ full }: { full?: boolean }) {
  const { navigate, settings } = useApp();
  const { sidebar: sb, board, homeBoard, agentsHere, live } = useChat();
  const thread = new URLSearchParams(useSearch()).get("thread");
  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-col",
        full ? "w-full" : "w-[320px] shrink-0 border-r bg-sidebar",
      )}
      data-testid="sidebar"
    >
      <header className="flex min-h-14 shrink-0 items-center gap-3 px-4 pt-[env(safe-area-inset-top)]">
        <button
          type="button"
          onClick={() => navigate(boardAt(homeBoard))}
          className="flex min-h-11 min-w-11 shrink-0 items-center gap-2.5"
          data-testid="wordmark-link"
          aria-label={`${APP_NAME} home`}
        >
          <Logo className="size-7 rounded-(--radius-inline)" />
          <span
            className="font-brand text-xl tracking-wider"
            data-testid="wordmark"
          >
            {APP_NAME}
          </span>
        </button>
        <button
          type="button"
          onClick={() => navigate(boardAt(board, { page: "search" }))}
          aria-label={CHAT.searchTitle}
          title={CHAT.searchTitle}
          data-testid="open-search"
          className="-mr-3 ml-auto flex size-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
        >
          <Search className="size-5" />
        </button>
      </header>
      {/* Said only when it is not so: a page that works needs no word for it. */}
      {live.live ? null : (
        <p
          className="flex items-center gap-2 px-4 pb-2 text-xs text-muted-foreground"
          role="status"
          data-testid="sidebar-offline"
        >
          <Dot status="away" />
          {SETTINGS.statusOff}
        </p>
      )}
      {full ? null : <AskNew />}
      <nav
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain py-3"
        aria-label={CHAT.homeList}
        data-testid="home"
      >
        {agentsHere ? <FirstSteps /> : null}
        {agentsHere && settings?.firstSteps && !sb.myAgents.length ? (
          <NoAgent />
        ) : null}
        <HomeList thread={thread} />
        {agentsHere ? null : <Elsewhere />}
      </nav>
      {full ? agentsHere ? <AskBox /> : null : <TabBar />}
    </div>
  );
}
