// src/team/repos.tsx -- one repository as the agents working in it report it:
// its branch and head, each agent's status in plain words (the raw word is
// the tooltip). The Agents screen draws it.

import type { ComponentProps } from "react";
import { GitBranch } from "lucide-react";

import { Badge } from "@clankerlabs/common/ui";
import { Confirmed } from "@/app/confirmed.tsx";
import * as store from "@/chat/chat-store.ts";
import { DETAILS } from "@/copy/index.ts";
import type { RepoView } from "@/team/workspace.ts";
import { useChat } from "../chat/chat-provider.tsx";

type BadgeTone = NonNullable<ComponentProps<typeof Badge>["variant"]>;
const REPO_STATUS: Readonly<Record<string, string>> = DETAILS.repoStatus;
const STATUS_TONE: Readonly<Record<string, BadgeTone>> = {
  synced: "success",
  ahead: "warning",
  behind: "warning",
  diverged: "destructive",
  "off-branch": "warning",
  error: "destructive",
  missing: "secondary",
};

interface Props {
  r: RepoView;
  testID?: string;
  /** Takes it off the list, and throws when it did not take. */
  onRemove: (name: string) => Promise<unknown>;
}

export function RepoStatus({ r, testID, onRemove }: Props) {
  const { state } = useChat();
  return (
    <div
      className="flex flex-col gap-1.5 border-b border-border pb-3 last:border-b-0 last:pb-0"
      data-testid={testID}
    >
      <div className="flex items-center gap-2">
        <GitBranch className="size-4 text-muted-foreground" />
        <span className="font-mono text-sm font-semibold">{r.name}</span>
        <span className="ml-auto truncate font-mono text-[11px] text-muted-foreground">
          {r.head
            ? `${r.branch} @ ${r.headShort}${r.headBy ? ` · ${r.headBy}` : ""}`
            : r.branch}
        </span>
      </div>
      {r.agents.length ? (
        r.agents.map((a) => (
          <div
            key={a.id}
            className="flex flex-wrap items-center gap-2 pl-6 text-xs"
          >
            <Badge
              variant={(a.status && STATUS_TONE[a.status]) || "secondary"}
              title={a.status || "unknown"}
              data-testid={testID ? `${testID}-status` : undefined}
            >
              {(a.status && REPO_STATUS[a.status]) || REPO_STATUS.unknown}
            </Badge>
            {a.dirty ? (
              <Badge variant="warning">{DETAILS.repoChanged}</Badge>
            ) : null}
            <span className="truncate text-muted-foreground">
              {store.nameOf(state, a.id)}
            </span>
            {a.detail ? (
              <span className="w-full truncate font-mono text-[11px] text-subtle-foreground">
                {a.detail}
              </span>
            ) : null}
          </div>
        ))
      ) : (
        <div className="flex flex-col gap-2 pl-6">
          <span className="text-xs text-muted-foreground">
            {DETAILS.repoNoAgent}
          </span>
          {/* Only where nobody works in it: an agent that has the repository reports on it. */}
          <Confirmed
            label={DETAILS.repoRemove}
            body={DETAILS.repoRemoveBody(r.name)}
            testID={`repo-remove-${r.name}`}
            variant="ghost"
            onConfirm={() => onRemove(r.name)}
          />
        </div>
      )}
    </div>
  );
}
