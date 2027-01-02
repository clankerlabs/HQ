// The models a coding agent offers, and the one a message asks for. Each agent says itself what it has (ACP session
// config options, categories `model` and `thought_level`), so no model is named here.
import type { BoardMessage } from "../client/wire.ts";
import { messageOf } from "../client/errors.ts";
import { selectEntries, selectOption } from "./acp.ts";
import type { AgentSession } from "./session.ts";
import { clip } from "./text.ts";

/** What the heartbeat carries reaches every sidebar: it is kept small. */
const MODELS_MAX = 20;
const NOTE_CHARS = 120;

interface Entry {
  id: string;
  name: string;
}
interface Model extends Entry {
  /** The agent's own words on it. */
  note: string;
  /** How hard it may think, and how hard it does unless told. */
  efforts: Entry[];
  effort: string | null;
}
export interface Models {
  /** The one it uses unless a message asks for another. */
  current: string;
  offered: Model[];
}

/** What a message asks for, in its labels `model` and `effort`. */
export interface ModelChoice {
  model: string;
  effort: string | null;
}

/**
 * What the newest of `messages` that names a model asks for; null when none does. Only the words of the agent's owner
 * count: it is their plan. The labels on the board are the record, so a conversation opened again keeps its model.
 */
export function choiceIn(
  messages: BoardMessage[],
  owner: string,
): ModelChoice | null {
  const labels = messages.findLast(
    (m) => m.labels?.model && m.by?.principal === owner,
  )?.labels;
  return labels?.model
    ? { model: labels.model, effort: labels.effort ?? null }
    : null;
}

/** Reads what an open session offers. How hard a model may think is known only once the session is on it, so it is put on each in turn. */
export async function readModels(
  session: AgentSession,
  log: (line: string) => void,
): Promise<Models | null> {
  const models = selectOption(session.options, "model");
  if (!models) return null;
  const offered: Model[] = [];
  for (const { value, name, description } of selectEntries(models).slice(
    0,
    MODELS_MAX,
  )) {
    try {
      await session.choose({ model: value, effort: null });
    } catch (e) {
      log(`the model ${value} is not offered: ${messageOf(e)}`);
      continue;
    }
    const efforts = selectOption(session.options, "thought_level");
    offered.push({
      id: value,
      name: clip(name, 60),
      note: clip(description, NOTE_CHARS),
      efforts: efforts
        ? selectEntries(efforts).map((o) => ({ id: o.value, name: o.name }))
        : [],
      effort: efforts?.currentValue ?? null,
    });
  }
  return { current: models.currentValue, offered };
}
