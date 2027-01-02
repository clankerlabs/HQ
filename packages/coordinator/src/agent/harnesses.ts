// The coding agents a pod runs, the environment their processes get, and the tool server their sessions are handed.
import { accessSync, constants as FS, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** This package's own CLI: what an agent's process, and this runner, starts for what is done in a process of its own. */
export const COORDINATOR_BIN = fileURLToPath(
  new URL("../../bin/coordinator.mjs", import.meta.url),
);

export type HarnessName = "claude" | "codex" | "antigravity";

interface Harness {
  name: string;
  command: string;
  args: string[];
  /** The one mode its sessions are run in. */
  mode: string;
  env?: Record<string, string>;
}

// The coding agents a pod runs, in the order the docs name them. `env` is what the harness's
// process also gets: the Antigravity CLI updates itself in the background unless told not to,
// and the image pins its version.
//
// `mode` is the ONE mode of that agent this runner works in. A mode id is the agent's own word (ACP
// names none), so it is written here per agent, from each adapter's own table:
//   - Claude Code `default`: it asks before every change. Its other modes accept edits by
//     themselves, let a model decide, or skip the questions.
//   - Codex `workspace-write`: its questions go to a person. It edits files inside the working
//     directory without asking and asks before it writes outside it or uses the network; its own
//     sandbox holds it to that. Codex opens in `agent`, where an automatic reviewer answers in the
//     owner's place, so a session is moved (and `INITIAL_AGENT_MODE` asks the adapter to open in the
//     right one to begin with).
//   - the Antigravity CLI `default`: it asks; its other modes accept edits or only plan.
// So "the owner answers" means: every question an agent RAISES is answered by its owner in person
// or not at all. Which actions an agent raises a question for is the agent's rule in that mode.
//
// The board's tool server is handed to each session under the name `gateway` (gatewayServer). When
// the same name is already in an agent's own settings, what happens is the adapter's:
//   - Claude Code's adapter builds ONE entry for a name, the one handed over, so it never starts the
//     server twice; the agent's own user and project settings are merged inside Claude Code itself.
//   - Codex's adapter, by default, drops a handed-over server whose name its own config already has
//     and runs the config's entry, which has no label of this agent. `DISABLE_MCP_CONFIG_FILTERING`
//     turns that off, so the entry handed over (with the label) is the one that is configured.
//   - the Antigravity CLI is a program whose code is not read here; it is handed the same entry.
export const HARNESSES: Readonly<Record<HarnessName, Harness>> = {
  claude: {
    name: "Claude Code",
    command: "claude-agent-acp",
    args: [],
    mode: "default",
  },
  codex: {
    name: "Codex",
    command: "codex-acp",
    args: [],
    mode: "workspace-write",
    env: {
      INITIAL_AGENT_MODE: "workspace-write",
      DISABLE_MCP_CONFIG_FILTERING: "true",
    },
  },
  antigravity: {
    name: "Antigravity",
    command: "agy",
    args: ["acp"],
    mode: "default",
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  },
};

// The developer's environment minus the gateway's own credentials: the agent
// runs as the developer (its login, its keys), but has no business with the
// token this runner acts with or the pod's broker capability.
// GATEWAY_ROLE=agent marks every `coordinator` the agent runs: it acts as an agent or not at all, so
// a person's login left on the machine is refused there (src/client/client.ts `requireAgent`).
export function agentEnv(
  env: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(
        ([k]) => !/^(GATEWAY_TOKEN|FACTORY_BROKER_)/.test(k),
      ),
    ),
    ...extra,
    GATEWAY_ROLE: "agent",
  };
}

/**
 * The board's own tool server as ACP hands a session its servers: the stdio entry named
 * `gateway`. In a pod it is the pod's entry, the same spelling the pod writes into each agent's
 * own settings (`factory-gateway mcp --workspace <ws>`: it gets its token from the pod's broker
 * for the label in its environment); anywhere else it is this package's own `mcp` subcommand,
 * which finds a saved login, and that is a person's: the entry says `GATEWAY_ROLE=agent`, so the
 * server acts under an agent's identity or not at all and never lends the owner's own to the coding
 * agent. The agent's label goes in the entry's environment, so the server speaks as THIS agent
 * whichever agent of the pod starts it. `thread` is the conversation the session is, when it is one in the
 * agent's own channel: a review the agent opens from it says so. `board` is the space the conversation is in: the tools
 * read and write there. No token is in the entry.
 */
interface McpServerEntry {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}
export function gatewayServer({
  label,
  workspace,
  board,
  server = "",
  thread = "",
  env = process.env,
}: {
  label: string;
  workspace: string;
  board: string;
  server?: string;
  thread?: string;
  env?: NodeJS.ProcessEnv;
}): McpServerEntry {
  const onPath = (name: string): string | null => {
    for (const dir of (env.PATH ?? "").split(path.delimiter)) {
      if (!dir) continue;
      const file = path.join(dir, name);
      try {
        accessSync(file, FS.X_OK);
        if (statSync(file).isFile()) return file;
      } catch {
        /* not here */
      }
    }
    return null;
  };
  const pod = onPath("factory-gateway");
  const from = [
    { name: "GATEWAY_BOARD", value: board },
    ...(thread ? [{ name: "GATEWAY_THREAD", value: thread }] : []),
  ];
  // The pod's wrapper sets the role itself, after it has the agent's token from the broker.
  const entry = pod
    ? {
        command: pod,
        args: ["mcp", "--workspace", workspace],
        env: [{ name: "FACTORY_GATEWAY_LABEL", value: label }, ...from],
      }
    : {
        command: process.execPath,
        args: [
          COORDINATOR_BIN,
          "mcp",
          ...(server ? ["--server", server] : []),
          "--workspace",
          workspace,
        ],
        env: [
          { name: "FACTORY_GATEWAY_LABEL", value: label },
          { name: "GATEWAY_ROLE", value: "agent" },
          ...from,
        ],
      };
  return { name: "gateway", ...entry };
}
