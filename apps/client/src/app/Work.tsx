// src/app/Work.tsx -- what is being made, in four views, and nowhere else:
//
//   Reviews  the changes to read and decide on: what needs you, what is in progress, what is done
//   Tasks    the open board's tasks: take one, finish it, give it back
//   Workflows  the runs at the team's integrations: how each goes, and stopping one
//   History  what happened, newest first
//
// Each view has its own address (src/places.ts), so a link or a reload opens the same one.

import { REVIEWS, RUNS, TASKS, WORK } from '@/copy.ts';
import { Segmented } from '@clankerlabs/common/ui';
import { useChat } from '@/chat/ChatProvider.tsx';
import { useOffered } from '@/chat/RunWorkflow.tsx';
import { WORK_VIEWS, workPath, type WorkView } from '@/places.ts';
import { ReviewsList } from '@/review/Reviews.tsx';
import { useApp } from './AppContext.tsx';
import { History } from './History.tsx';
import { boardAt } from './hooks.ts';
import { Screen } from './Screen.tsx';
import { Tasks } from './Tasks.tsx';
import { WorkflowRuns } from './WorkflowRuns.tsx';

const LABEL: Record<WorkView, string> = { reviews: REVIEWS.list, tasks: TASKS.title, workflows: RUNS.title, history: WORK.history };

export function Work({ view }: { view: WorkView }) {
  const { api, navigate } = useApp();
  const { board } = useChat();
  // A team with no integration has no workflows to list: the view is not offered (its address still answers).
  const offered = useOffered(api);
  const views = WORK_VIEWS.filter((v) => v !== 'workflows' || offered || view === v);
  return (
    <Screen title={WORK.title} back={null} testID="work">
      <div className="shrink-0 px-4 py-3">
        <Segmented
          grid
          label={WORK.tabsLabel}
          testID="work-tabs"
          value={view}
          onChange={(v) => navigate(v === 'tasks' ? boardAt(board, { page: 'tasks' }) : workPath(v), { replace: true })}
          options={views.map((v) => ({ value: v, label: LABEL[v] }))}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col" data-testid={`work-${view}`}>
        {view === 'reviews' ? <ReviewsList /> : view === 'tasks' ? <Tasks /> : view === 'workflows' ? <WorkflowRuns /> : <History />}
      </div>
    </Screen>
  );
}
