// src/composer/agent-pick.tsx -- who answers: one quiet button that names the agent and its model, and one list behind
// it. Two taps change the model, three the agent and its model. A list from the bottom on a phone, at the button
// beside a pointer.

import { useState } from "react";
import { Check, ChevronDown } from "lucide-react";

import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Segmented,
  cn,
} from "@clankerlabs/common/ui";
import { useBottomSheet, useNarrow } from "@/app/hooks.ts";
import * as store from "@/chat/chat-store.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import {
  effortName,
  modelName,
  modelNote,
  modelOf,
  type ModelChoice,
} from "@/chat/models.ts";
import { useMyAgent } from "@/chat/use-ask.ts";
import { Choice } from "@/composer/choice.tsx";
import { HOME } from "@/copy/index.ts";

const BUTTON =
  "flex min-h-11 min-w-0 items-center gap-1 pr-2 pl-3 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50 sm:min-h-9";

interface Props {
  /** The agents to choose from: one in a conversation, which stays with its agent. */
  agents: readonly store.AgentRow[];
  /** The one it is now. */
  agent: store.AgentRow;
  choiceOf: (agent: store.AgentRow) => ModelChoice | null;
  /** `choice` is null when only the agent was chosen: it is then on the model it had. */
  onChoose: (agent: string, choice: ModelChoice | null) => void;
  disabled?: boolean;
  testID?: string;
}

/** The agents, the models of the one shown, and how hard it thinks. */
function Choices({
  agents,
  shown,
  show,
  choiceOf,
  choose,
  testID,
}: {
  agents: readonly store.AgentRow[];
  shown: store.AgentRow;
  show: (agent: store.AgentRow) => void;
  choiceOf: Props["choiceOf"];
  /** `isDone`: nothing is left to choose. */
  choose: (choice: ModelChoice, isDone: boolean) => void;
  testID: string;
}) {
  const { state } = useChat();
  const choice = choiceOf(shown);
  const model = modelOf(shown.models, choice);
  return (
    <>
      {agents.length > 1 ? (
        <div className="p-3 pb-2">
          <Segmented
            grid
            label={HOME.pickAgent}
            value={shown.id}
            options={agents.map((g) => ({
              value: g.id,
              label: store.nameOf(state, g.id),
              testID: g.harness ?? g.id,
            }))}
            onChange={(id) => {
              const next = agents.find((g) => g.id === id);
              if (next) show(next);
            }}
            testID={`${testID}-agents`}
          />
        </div>
      ) : null}
      {shown.models ? (
        <>
          <div
            role="radiogroup"
            aria-label={HOME.pickModel}
            className="min-h-0 overflow-y-auto overscroll-contain"
            data-testid={`${testID}-models`}
          >
            {shown.models.offered.map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={m.id === model?.id}
                onClick={() => choose({ model: m.id, effort: null }, true)}
                className="flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left hover:bg-accent active:bg-accent"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-sm font-medium">{modelName(m)}</span>
                  <span className="text-xs text-muted-foreground">
                    {modelNote(m)}
                  </span>
                </span>
                <Check
                  aria-hidden
                  className={cn(
                    "size-4 shrink-0",
                    m.id !== model?.id && "invisible",
                  )}
                />
              </button>
            ))}
          </div>
          {model?.efforts.length ? (
            <div className="flex shrink-0 items-center justify-between border-t border-border pr-2 pl-4">
              <span className="text-sm">{HOME.effort}</span>
              <Choice
                value={choice?.effort ?? model.effort ?? ""}
                options={model.efforts.map((e) => ({
                  id: e.id,
                  name: effortName(e),
                }))}
                label={HOME.pickEffort}
                testID={`${testID}-effort`}
                onChoose={(effort) =>
                  choose({ model: model.id, effort }, false)
                }
              />
            </div>
          ) : null}
        </>
      ) : (
        <p
          className="px-4 pt-1 pb-3 text-sm text-muted-foreground"
          data-testid={`${testID}-none`}
        >
          {shown.auth === "needed" ? HOME.modelsSignIn : HOME.modelsNone}
        </p>
      )}
    </>
  );
}

export function AgentPick({
  agents,
  agent,
  choiceOf,
  onChoose,
  disabled,
  testID = "agent-pick",
}: Props) {
  const { state } = useChat();
  const narrow = useNarrow();
  const [open, setOpen] = useState(false);
  // Another agent is looked at first; what is shown when the list closes is the choice.
  const [looked, setLooked] = useState<string | null>(null);
  useBottomSheet(open && narrow);
  if (agents.length < 2 && !agent.models) return null;
  const shown = agents.find((g) => g.id === looked) ?? agent;
  const change = (isOpen: boolean) => {
    if (!isOpen && shown.id !== agent.id) onChoose(shown.id, null);
    setLooked(null);
    setOpen(isOpen);
  };
  const choice = choiceOf(agent);
  const model = modelOf(agent.models, choice);
  const effort = model?.efforts.find((e) => e.id === choice?.effort);
  const says = [
    agents.length > 1 ? store.nameOf(state, agent.id) : null,
    model && modelName(model),
    effort && effort.id !== model?.effort ? effortName(effort) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const button = (
    <button
      type="button"
      disabled={disabled}
      aria-label={`${HOME.pick}: ${says}`}
      data-testid={testID}
      className={BUTTON}
      {...(narrow ? { onClick: () => setOpen(true) } : {})}
    >
      <span className="truncate">{says}</span>
      <ChevronDown aria-hidden className="size-3.5 shrink-0" />
    </button>
  );
  const list = (
    <Choices
      agents={agents}
      shown={shown}
      show={(next) => setLooked(next.id)}
      choiceOf={choiceOf}
      choose={(next, isDone) => {
        onChoose(shown.id, next);
        if (!isDone) return;
        setLooked(null);
        setOpen(false);
      }}
      testID={testID}
    />
  );
  return narrow ? (
    <>
      {button}
      <Drawer open={open} onOpenChange={change}>
        <DrawerContent data-testid={`${testID}-list`}>
          <DrawerTitle className="sr-only">{HOME.pick}</DrawerTitle>
          <DrawerDescription className="sr-only">{HOME.pick}</DrawerDescription>
          {list}
        </DrawerContent>
      </Drawer>
    </>
  ) : (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={HOME.pick}
        data-testid={`${testID}-list`}
        className="flex w-80 flex-col overflow-hidden"
      >
        {list}
      </PopoverContent>
    </Popover>
  );
}

/** Which of my agents, and which of its models, what I ask next goes to: wherever the app asks an agent for me. */
export function MyAgentPick({ testID }: { testID?: string }) {
  const { agent, all, choiceOf, choose } = useMyAgent();
  return agent ? (
    <AgentPick
      agents={all}
      agent={agent}
      choiceOf={choiceOf}
      onChoose={choose}
      testID={testID}
    />
  ) : null;
}
