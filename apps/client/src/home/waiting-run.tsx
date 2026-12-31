// src/home/waiting-run.tsx -- on Home: a run of a connector's schedule that waits for my yes, with all of what it is about to
// do, and Allow. One that asks for more than a yes opens as a page of its own (src/connectors/approve.tsx).

import { Button } from "@clankerlabs/common/ui";
import type { WaitingRun } from "@/api/answers.ts";
import { APPROVE, CHAT, HOME } from "@/copy/index.ts";
import { wordsOf } from "@/connectors/manage.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { useApp } from "../app/app-context.tsx";
import { written } from "../connectors/approve.tsx";
import { Problem } from "../app/confirmed.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

/** All of what a call was given, each part on a line of its own under its name. */
function inLines(input: unknown): string {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return written(input ?? "");
  return Object.entries(input)
    .map(([name, v]) => `${name}: ${written(v)}`)
    .join("\n");
}

export function WaitingRunRow({ waits }: { waits: WaitingRun }) {
  const { api, navigate } = useApp();
  const { again } = useChat().waitingRuns;
  const { run } = waits;
  const read = useRead(() => api.scheduledRun(run), [api, run]);
  const sending = useSubmit();
  const ask = read.data?.status === "pending" ? read.data : null;
  const plain = !!ask?.approval && !ask.fields.length && !ask.terms;
  const open = () => navigate(`/approve/run/${run}`);
  const answer = (yes: boolean) =>
    sending.run(async () => {
      await api.answerScheduledRun(
        run,
        yes ? { action: "accept", content: {} } : { action: "decline" },
      );
      again();
    });
  const off = sending.busy || sending.state === "done";
  const id = `need-run-${run}`;
  return (
    <li data-kind="run" className="flex flex-col">
      <button
        type="button"
        onClick={open}
        data-testid={id}
        className="flex min-h-14 w-full min-w-0 items-start gap-3 px-4 py-2 text-left hover:bg-accent/60"
      >
        <span
          aria-hidden
          className="mt-2 size-2 shrink-0 rounded-(--radius-pill) bg-primary"
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium text-foreground">
            {wordsOf(waits.schedule)}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {HOME.runAsks(waits.name)}
          </span>
        </span>
      </button>
      <span className="flex flex-col gap-2 pr-4 pb-3 pl-9">
        {plain ? (
          <>
            <code
              className="max-h-48 overflow-auto rounded-(--radius-inline) bg-muted px-2 py-1.5 font-mono text-[13px] break-words whitespace-pre-wrap"
              data-testid={`${id}-wants`}
            >
              {[ask.tool, inLines(ask.input)].filter(Boolean).join("\n")}
            </code>
            <span className="flex gap-2 max-sm:*:flex-1">
              <Button
                size="sm"
                disabled={off}
                onClick={() => answer(true)}
                data-testid={`${id}-allow`}
              >
                {CHAT.allow}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={off}
                onClick={() => answer(false)}
                data-testid={`${id}-deny`}
              >
                {CHAT.deny}
              </Button>
            </span>
          </>
        ) : ask || read.error ? (
          <Button
            size="sm"
            className="self-start max-sm:self-stretch"
            onClick={open}
            data-testid={`${id}-open`}
          >
            {HOME.runOpen}
          </Button>
        ) : read.data ? (
          <span className="text-xs text-muted-foreground">
            {APPROVE.answered}
          </span>
        ) : null}
        <Problem text={sending.error} testID={`${id}-problem`} />
      </span>
    </li>
  );
}
