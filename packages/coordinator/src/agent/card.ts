// An agent's description (apps/gateway/src/workspace/card.ts): what the app shows of it instead of its id. Built from
// facts the runner holds, never from what the model says of itself.
import type { Listen } from "./addressing.ts";
import type { Identity } from "./prompt.ts";

/** Who runs this agent: this replica's, handed to the pod as environment. Absent, the card leaves it out. */
function provider(env: NodeJS.ProcessEnv) {
  const url = env.GATEWAY_AGENT_PROVIDER_URL;
  if (!url) return {};
  const host = URL.canParse(url) ? new URL(url).hostname : url;
  return {
    provider: { organization: env.GATEWAY_AGENT_PROVIDER_ORG || host, url },
  };
}

export function agentCard(
  { owner, program, pod }: Identity,
  {
    listen,
    cwd,
    repositories,
    version,
  }: { listen: Listen; cwd: string; repositories: string[]; version: string },
  env: NodeJS.ProcessEnv = process.env,
) {
  const where = pod ? `${owner}'s pod ${pod}` : `${owner}'s computer`;
  const docs = env.GATEWAY_AGENT_DOCS_URL;
  return {
    name: program,
    description: `${program}, a coding agent of ${where}. It answers on the board when ${listen === "workspace" ? "anyone on it" : owner} mentions it or writes in its channel, and works in ${cwd}.`,
    version,
    ...provider(env),
    ...(docs ? { documentationUrl: docs } : {}),
    // What of A2A's own transport this agent serves: none of it. It is reached through the board, not at an A2A
    // endpoint, so it claims no streaming and no push notifications.
    capabilities: {},
    defaultInputModes: ["text/plain", "text/markdown"],
    defaultOutputModes: ["text/markdown"],
    skills: [
      {
        id: "chat",
        name: "Chat",
        description:
          "Answers a message that mentions it, or one in its own channel, as a run you can watch: what it is doing, the permission it asks its owner for, its answer.",
        tags: ["chat"],
      },
      {
        id: "code",
        name: "Code",
        description: repositories.length
          ? `Reads, changes and tests the repositories it works in: ${repositories.join(", ")}.`
          : "Reads, changes and tests the code in its working directory.",
        tags: ["code", "git", ...repositories.slice(0, 10)],
        examples: ["run the tests", "what changed since yesterday?"],
      },
    ],
  };
}
