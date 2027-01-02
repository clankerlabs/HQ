// src/team/board-menu.tsx -- the board's name, a line of You, which always
// opens a menu: the boards (a tick on the one you are in), New board, a channel of another company by
// its link, and one line that says what a board is. With one board it still opens, so a person who
// wonders what a board is, or wants another, finds it where Slack has it.
//
// A drawer from the bottom on a phone (a list of actions, no field: the form
// that follows is create.tsx), a dropdown beside a pointer.

import { useState } from "react";
import { Check, ChevronDown, Link, Plus } from "lucide-react";

import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@clankerlabs/common/ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@clankerlabs/common/ui";
import { boardPath } from "@/team/workspace.ts";
import { CHAT, SHARED } from "@/copy/index.ts";
import { useApp } from "@/app/app-context.tsx";
import { rowPath, useMerged } from "@/team/gateways.tsx";
import { useNarrow } from "@/app/hooks.ts";
import { useChat } from "../chat/chat-provider.tsx";

// The drawer is gone before the form opens: two sheets at once fight for the screen.
const AFTER_SHEET_MS = 280;

// A board of another team of the person's, as the merged read lists it.
type OtherBoard = ReturnType<typeof useMerged>["others"][number];

// Which team a board is in: said only when the list spans more than one team.
function Team({ label }: { label: string | null | undefined }) {
  return label ? (
    <span
      className="meta ml-auto shrink-0 text-muted-foreground"
      data-testid="board-team"
    >
      {label}
    </span>
  ) : null;
}

function Name({ board }: { board: string | null }) {
  return (
    <>
      <span className="truncate text-sm" data-testid="board-name">
        {board || ""}
      </span>
      <ChevronDown className="size-3.5 shrink-0 text-dim" />
    </>
  );
}

export function BoardMenu() {
  const { navigate, go: goTo } = useApp();
  const { space: board, boards, setCreating } = useChat();
  // The boards of the person's other teams, listed with this team's own (src/api/roster.ts): each row names its team.
  const merged = useMerged(null);
  const team = merged.labelled ? merged.label : null;
  const narrow = useNarrow();
  const [open, setOpen] = useState(false);
  const names: string[] =
    boards && boards.length ? boards.map((b) => b.name) : board ? [board] : [];
  const go = (name: string) => {
    setOpen(false);
    navigate(boardPath(name, { page: "team" }));
  };
  const goElsewhere = (r: OtherBoard) => {
    setOpen(false);
    goTo(rowPath(r.gateway, boardPath(r.name, { page: "team" })));
  };
  const make = (what: "board" | "shared") => {
    setOpen(false);
    if (narrow) setTimeout(() => setCreating(what), AFTER_SHEET_MS);
    else setCreating(what);
  };
  const trigger =
    "flex min-h-11 min-w-11 items-center gap-1 hover:text-foreground";

  if (narrow) {
    return (
      <>
        <button
          type="button"
          className={trigger}
          data-testid="board-switcher"
          aria-label={CHAT.switchBoard}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          <Name board={board} />
        </button>
        <Drawer open={open} onOpenChange={setOpen}>
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle>{CHAT.boards}</DrawerTitle>
              <DrawerDescription data-testid="board-note">
                {CHAT.boardMenuNote}
              </DrawerDescription>
            </DrawerHeader>
            <div
              className="flex flex-col overflow-y-auto pb-2"
              data-testid="board-sheet"
            >
              {names.map((name) => (
                <button
                  key={name}
                  type="button"
                  data-testid={`board-${name}`}
                  onClick={() => go(name)}
                  className="flex min-h-12 items-center gap-3 px-4 text-left text-[15px] active:bg-accent"
                >
                  {name === board ? (
                    <Check className="size-4 text-primary" />
                  ) : (
                    <span className="size-4" />
                  )}
                  <span className="truncate">{name}</span>
                  <Team label={team} />
                </button>
              ))}
              {merged.others.map((r: OtherBoard) => (
                <button
                  key={r.key}
                  type="button"
                  data-testid={`board-${r.gateway}-${r.name}`}
                  onClick={() => goElsewhere(r)}
                  className="flex min-h-12 items-center gap-3 px-4 text-left text-[15px] active:bg-accent"
                >
                  <span className="size-4" />
                  <span className="truncate">{r.name}</span>
                  <Team label={r.gatewayLabel} />
                </button>
              ))}
              <button
                type="button"
                data-testid="menu-new-board"
                onClick={() => make("board")}
                className="flex min-h-12 items-center gap-3 border-t border-border px-4 text-left text-[15px] text-primary active:bg-accent"
              >
                <Plus className="size-4" />
                {CHAT.newBoard}
              </button>
              <button
                type="button"
                data-testid="menu-add-shared"
                onClick={() => make("shared")}
                className="flex min-h-12 items-center gap-3 px-4 text-left text-[15px] text-primary active:bg-accent"
              >
                <Link className="size-4" />
                {SHARED.add}
              </button>
            </div>
          </DrawerContent>
        </Drawer>
      </>
    );
  }
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={trigger}
          data-testid="board-switcher"
          aria-label={CHAT.switchBoard}
        >
          <Name board={board} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {names.map((name) => (
          <DropdownMenuItem
            key={name}
            data-testid={`board-${name}`}
            onSelect={() => go(name)}
          >
            {name === board ? <Check /> : <span className="size-4" />}
            {name}
            <Team label={team} />
          </DropdownMenuItem>
        ))}
        {merged.others.map((r: OtherBoard) => (
          <DropdownMenuItem
            key={r.key}
            data-testid={`board-${r.gateway}-${r.name}`}
            onSelect={() => goElsewhere(r)}
          >
            <span className="size-4" />
            {r.name}
            <Team label={r.gatewayLabel} />
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem
          data-testid="menu-new-board"
          onSelect={() => make("board")}
        >
          <Plus />
          {CHAT.newBoard}
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="menu-add-shared"
          onSelect={() => make("shared")}
        >
          <Link />
          {SHARED.add}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel
          className="text-xs font-normal text-muted-foreground normal-case"
          data-testid="board-note"
        >
          {CHAT.boardMenuNote}
        </DropdownMenuLabel>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
