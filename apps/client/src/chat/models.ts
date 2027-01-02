// src/chat/models.ts -- which model my agent answers with. Each agent says itself what it offers (`models` of its
// heartbeat, packages/coordinator/src/agent/models.ts), so no model is named in the app. A choice is two labels on
// the message, `model` and `effort`; a conversation stays on the last one until another is chosen in it.

import type {
  AgentModel,
  AgentModels,
  Labels,
  Message,
} from "../api/answers.ts";

export interface ModelChoice {
  model: string;
  effort: string | null;
}

/** What this browser remembers (settings.ts `models`): the last choice for each of my agents. */
type Remembered = Record<string, ModelChoice>;

function remembered(saved: string | undefined): Remembered {
  try {
    const all: unknown = JSON.parse(saved || "{}");
    return all && typeof all === "object" ? (all as Remembered) : {};
  } catch {
    return {};
  }
}

interface Offering {
  id: string;
  models: AgentModels | null;
}

/** The choice remembered for an agent, as far as it still offers it. */
export function rememberedChoice(
  saved: string | undefined,
  agent: Offering,
): ModelChoice | null {
  return offeredChoice(agent.models, remembered(saved)[agent.id] ?? null);
}

/** `saved` with the choice for an agent in it. */
export const withChoice = (
  saved: string | undefined,
  agent: string,
  choice: ModelChoice,
): string => JSON.stringify({ ...remembered(saved), [agent]: choice });

export function offeredChoice(
  models: AgentModels | null,
  choice: ModelChoice | null,
): ModelChoice | null {
  const model = models?.offered.find((m) => m.id === choice?.model);
  if (!model || !choice) return null;
  const isOffered = model.efforts.some((e) => e.id === choice.effort);
  return { model: model.id, effort: isOffered ? choice.effort : null };
}

export const choiceLabels = (choice: ModelChoice | null): Labels =>
  choice
    ? {
        model: choice.model,
        ...(choice.effort ? { effort: choice.effort } : {}),
      }
    : {};

/** What a conversation is on: what the newest message of mine that names a model asked for. */
export function choiceIn(
  thread: readonly Message[],
  isMine: (m: Message) => boolean,
): ModelChoice | null {
  const labels = thread.findLast((m) => m.labels?.model && isMine(m))?.labels;
  return labels?.model
    ? { model: labels.model, effort: labels.effort ?? null }
    : null;
}

/** The model a choice comes to: the chosen one, else the agent's own. */
export const modelOf = (
  models: AgentModels | null,
  choice: ModelChoice | null,
): AgentModel | null =>
  models?.offered.find((m) => m.id === (choice?.model ?? models.current)) ??
  null;

export const modelName = ({ name }: AgentModel): string =>
  name.replace(/\s*\(recommended\)$/i, "");

/** What the agent says of a model, without its name again and without prices: an agent works on its owner's plan. */
export const modelNote = ({ name, note }: AgentModel): string =>
  note
    .split(" · ")
    .filter((part) => part !== name && !part.includes("$"))
    .join(" · ");

/** An agent's word for a level, as its own app writes it. */
export const effortName = ({ id, name }: { id: string; name: string }) =>
  id === "xhigh" ? "Extra high" : name;
