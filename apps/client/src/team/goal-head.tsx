// src/team/goal-head.tsx -- a shared goal and how far it is: the same above its tasks in Team and in the conversation it began in.

import { TASKS } from "@/copy/index.ts";
import type { Goal } from "@/team/split.ts";

export function GoalHead({ goal }: { goal: Goal }) {
  const { done, total } = goal;
  return (
    <div className="flex flex-col gap-2" data-testid={`goal-${goal.key}`}>
      <span className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 text-sm font-medium break-words">
          {goal.goal}
        </span>
        <span
          className="shrink-0 text-xs text-muted-foreground"
          data-testid="goal-done"
        >
          {TASKS.doneOf(done, total)}
        </span>
      </span>
      <span className="h-1 w-full bg-border" aria-hidden="true">
        <span
          className="block h-full bg-success transition-[width]"
          style={{ width: `${total ? (100 * done) / total : 0}%` }}
        />
      </span>
    </div>
  );
}
