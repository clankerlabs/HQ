// src/team/who-is-in.tsx -- who a space is for: everyone here, or one GitHub team. Chosen when it is made (create.tsx), and
// changed by its maker from the line at the top of its Team.

import { useEffect, useState, type FormEvent } from "react";

import { Label } from "@clankerlabs/common/ui";
import type { Board, GithubTeam } from "@/api/answers.ts";
import { ResponsiveSheet, SheetSubmit } from "@/app/responsive-sheet.tsx";
import { Confirmed, Problem } from "@/app/confirmed.tsx";
import { useSubmit } from "@/app/use-submit.ts";
import { CHAT, SHARED } from "@/copy/index.ts";
import { useChat } from "../chat/chat-provider.tsx";

/** The GitHub teams I am in; none until they are read, and none where GitHub does not say. */
export function useMyTeams(): GithubTeam[] {
  const { myTeams } = useChat();
  const [teams, setTeams] = useState<GithubTeam[]>([]);
  useEffect(() => {
    let stopped = false;
    myTeams()
      .then((list) => {
        if (!stopped) setTeams(list);
      })
      .catch(() => {});
    return () => {
      stopped = true;
    };
  }, [myTeams]);
  return teams;
}

const slugOf = (key: string): string => key.slice(key.indexOf("/") + 1);

export function WhoIsIn({
  teams,
  value,
  onChange,
}: {
  teams: readonly GithubTeam[];
  value: string | null;
  onChange: (team: string | null) => void;
}) {
  const orgs = new Set(teams.map((t) => t.key.split("/")[0]));
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="who-is-in">{CHAT.whoIsIn}</Label>
      <select
        id="who-is-in"
        data-testid="who-is-in"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
        className="h-11 w-full rounded-(--radius-control) border border-input bg-background px-3 text-sm"
      >
        <option value="">{CHAT.everyoneHere}</option>
        {teams.map((t) => (
          <option key={t.key} value={t.key}>
            {orgs.size > 1 ? t.key : t.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function ChangeWho({ board, onDone }: { board: Board; onDone: () => void }) {
  const { setTeam } = useChat();
  const mine = useMyTeams();
  const now = board.team ?? null;
  const [team, pick] = useState(now);
  const { busy, error, run } = useSubmit();
  // The team it has now is listed also when I have left it.
  const teams =
    now && !mine.some((t) => t.key === now)
      ? [{ key: now, name: slugOf(now) }, ...mine]
      : mine;
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (await run(() => setTeam(board.name, team))) onDone();
  };
  return (
    <form
      id="change-who-form"
      onSubmit={submit}
      className="flex flex-col gap-4"
    >
      <WhoIsIn teams={teams} value={team} onChange={pick} />
      <Problem text={error} testID="change-who-problem" />
      <SheetSubmit
        form="change-who-form"
        testID="change-who-save"
        disabled={busy || team === now}
      >
        {CHAT.save}
      </SheetSubmit>
    </form>
  );
}

/** the line at the end of another company's channel: whose it is, with Remove for the person who added it. */
export function RemoteLine({ board }: { board: Board }) {
  const { me, leaveShare } = useChat();
  const hq = board.from?.hq ?? "";
  return (
    <div
      className="flex flex-col gap-2 px-4 py-2 text-sm text-muted-foreground"
      data-testid="remote-line"
    >
      <span>{SHARED.space(hq)}</span>
      {me && board.creator?.toLowerCase() === me.toLowerCase() ? (
        <Confirmed
          label={SHARED.leave}
          body={SHARED.leaveBody(hq)}
          testID="leave-share"
          onConfirm={() => leaveShare(board.name)}
        />
      ) : null}
    </div>
  );
}

/** The line at the top of a space: who is in it, with Change for the person who made it. */
export function WhoLine({ board }: { board: Board }) {
  const { me } = useChat();
  const [open, setOpen] = useState(false);
  const maker = !!me && board.creator?.toLowerCase() === me.toLowerCase();
  if (!board.team && !maker) return null;
  return (
    <div
      className="flex min-h-11 items-center justify-between gap-3 px-4 text-sm text-muted-foreground"
      data-testid="who-line"
    >
      <span>
        {board.team ? CHAT.onlyTeam(slugOf(board.team)) : CHAT.everyoneIsIn}
      </span>
      {maker ? (
        <button
          type="button"
          className="tap shrink-0 text-xs hover:text-foreground"
          onClick={() => setOpen(true)}
          data-testid="change-who"
        >
          {CHAT.changeWho}
        </button>
      ) : null}
      <ResponsiveSheet
        form
        open={open}
        onOpenChange={setOpen}
        title={CHAT.changeWhoTitle}
        description={CHAT.changeWhoBody}
      >
        <ChangeWho board={board} onDone={() => setOpen(false)} />
      </ResponsiveSheet>
    </div>
  );
}
