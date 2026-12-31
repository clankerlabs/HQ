// The state of a workspace as plain text, for an agent's context.
import { at, type JsonObject } from "../shared/json.ts";
import type { Agent } from "./agents.ts";
import type { Repository } from "./repositories.ts";

export interface Snapshot {
  readonly workspace: string;
  readonly now: number;
  /** The position of the newest event. */
  readonly seq: number;
  readonly repos: readonly Repository[];
  readonly agents: readonly Agent[];
}

const short = (sha: string | null): string => sha?.slice(0, 10) ?? "-";

function ago(now: number, then: number | null): string {
  if (!then) return "never";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

const taskOf = ({ task }: JsonObject): string =>
  task ? `  task: ${String(task)}` : "";

export function summaryOf({
  workspace,
  now,
  seq,
  repos,
  agents,
}: Snapshot): string {
  const lines = [`# workspace ${workspace} (seq ${seq})`, "", "## repos"];
  if (!repos.length) lines.push("(none; add one with PUT /repos/<name>)");
  for (const repository of repos) {
    const session = at(repository.provenance, "session");
    lines.push(
      `- ${repository.name}  ${repository.url}  branch=${repository.branch}  head=${short(repository.head)}${repository.head_by ? `  (by ${repository.head_by}, ${ago(now, repository.head_at)})` : ""}${session ? `  session=${String(session)}` : ""}`,
    );
  }
  lines.push("", "## agents");
  if (!agents.length) lines.push("(none)");
  for (const agent of agents) {
    lines.push(
      `- ${agent.id}  ${agent.online ? "online" : "offline"}  seen ${ago(now, agent.last_seen)}${taskOf(agent.info)}`,
    );
    for (const [name, state] of Object.entries(agent.repos)) {
      const head = repos.find((repository) => repository.name === name)?.head;
      lines.push(
        `    ${name}: ${head && state.head === head ? "at head" : state.status}  head=${short(state.head)}${state.dirty ? "  DIRTY" : ""}${state.detail ? `  ${state.detail}` : ""}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
