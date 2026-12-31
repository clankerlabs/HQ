// src/home/suggestions.tsx -- what to ask, where a new conversation begins and nowhere else: under my agent's name while
// its conversation is empty, and in one row over the message box on a phone's Home. A few general lines, and lines for
// each connector as it is connected (`suggestionsOf` in src/connectors/connectors.ts, the words in src/copy). A press sends the
// line as it reads; one of them adds an automation instead.

import { cn } from "@clankerlabs/common/ui";
import { Problem } from "@/app/confirmed.tsx";
import { useApp } from "@/app/app-context.tsx";
import { useConnect } from "@/connectors/connecting-store.ts";
import { useAsk } from "@/chat/use-ask.ts";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import { ownAppOf } from "@/connectors/connect.ts";
import {
  entryOf,
  suggestionsOf,
  type Suggestion,
} from "@/connectors/connectors.ts";
import { CHAT, FIRST_STEPS, IDEAS } from "@/copy/index.ts";

const LINE =
  "min-h-11 rounded-(--radius-control) border border-border px-3 py-2 text-left text-sm text-body hover:bg-accent/60 hover:text-foreground disabled:opacity-60";

export function Suggestions({
  agent,
  row = false,
}: {
  agent: string;
  row?: boolean;
}) {
  const { api, workspace } = useApp();
  const { tell } = useAsk();
  const read = useRead(async () => {
    const name = ownAppOf(await api.connections());
    if (!name) return null;
    const [at, held] = await Promise.all([
      api.integration(name),
      api.agentsApps().catch(() => null),
    ]);
    return { name, at, held };
  }, [api]);
  const connecting = useConnect(read.data?.name ?? "");
  const adding = useSubmit();
  // Nothing moves under a finger: the lines come once the connectors answered, one way or the other.
  if (read.state !== "ready" && !read.error) return null;
  const lines = suggestionsOf({
    general: FIRST_STEPS.examples,
    ideas: IDEAS,
    at: read.data?.at ?? null,
    held: read.data?.held ?? null,
  });
  const add = (title: string) =>
    adding.run(async () => {
      const name = read.data?.name ?? "";
      const entry = entryOf((await api.catalog(name, title)).entries, title);
      if (!entry) throw new Error(CHAT.suggestionGone);
      const made = await api.addApp(name, entry, workspace);
      const need = made.needs.find((n) => !n.connected);
      if (need)
        await connecting.connect(made.id, need.requirement, {
          start: made.starts,
        });
    });
  const press = (s: Suggestion) =>
    s.add ? void add(s.add) : tell(s.says, agent);
  return (
    <div
      className={cn(row ? "pt-2" : "w-full max-w-sm pt-2")}
      data-testid="suggestions"
    >
      <ul
        aria-label={CHAT.suggestions}
        className={cn(
          "flex gap-2",
          row ? "overflow-x-auto px-3 [scrollbar-width:none]" : "flex-col",
        )}
      >
        {lines.map((s, i) => (
          <li key={s.says} className={cn(row && "shrink-0")}>
            <button
              type="button"
              className={cn(LINE, row ? "whitespace-nowrap" : "w-full")}
              disabled={adding.busy || connecting.busy}
              onClick={() => press(s)}
              data-testid={s.add ? "suggestion-add" : `suggestion-${i}`}
            >
              {s.says}
            </button>
          </li>
        ))}
      </ul>
      <Problem
        text={adding.error || connecting.error}
        testID="suggestions-problem"
      />
    </div>
  );
}
