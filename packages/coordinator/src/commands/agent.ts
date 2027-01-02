// `hq agent run|secret|clear` and `hq mcp`: what a pod starts for its coding agents, and their owner for them.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { RunnerOptions } from "../agent/runner.ts";
import type { Listen } from "../agent/addressing.ts";
import { HARNESSES, type HarnessName } from "../agent/harnesses.ts";
import {
  clear,
  openTerminal,
  segment,
  terminalEmitter,
  wrapForTmux,
} from "../agent/status-osc.ts";
import { UsageError, textOption } from "./table.ts";
import { CommandError, type Command, type Handler } from "./context.ts";
import { print } from "./console.ts";

/** Whose messages count: the same setting for the runner and for a session's channel. */
const listen = (): Listen =>
  process.env.GATEWAY_AGENT_LISTEN === "workspace" ? "workspace" : "owner";

function harnessOf({ flags, verb }: Command): HarnessName {
  const name = textOption(flags, "harness") ?? "claude";
  if (Object.hasOwn(HARNESSES, name)) return name as HarnessName;
  throw new UsageError(
    `--harness is one of ${Object.keys(HARNESSES).join(", ")}`,
    verb,
  );
}

/** Answers on the board as this agent: a coding agent over ACP (src/agent/runner.ts). */
export const runAgent: Handler = async (command) => {
  const { client, flags, version, log } = command;
  const hq = textOption(flags, "hq");
  // Loaded here: every other verb starts without the runner.
  const { AgentRunner } = await import("../agent/runner.ts");
  const { Spaces } = await import("../agent/spaces.ts");
  const options: RunnerOptions = {
    client,
    harness: harnessOf(command),
    command: textOption(flags, "command"),
    cwd: path.resolve(textOption(flags, "cwd") ?? "."),
    hq: hq && path.resolve(hq),
    listen: listen(),
    maxThreads: Number(process.env.GATEWAY_AGENT_THREADS) || undefined,
    pod: textOption(flags, "pod"),
    tryDir: process.env.FACTORY_TRY_DIR,
    hostname: process.env.FACTORY_HOSTNAME,
    version,
    status: terminalEmitter,
    log,
  };
  const runner = new AgentRunner(options);
  // SIGUSR2 writes the status records again (a reader that attached after they were written). It is taken before
  // anything else starts: its default action ends the process.
  process.on("SIGUSR2", () => runner.status?.resend());
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => runner.stop().then(() => process.exit(0)));
  // Whatever way the process ends, its records leave the terminal with it (a second clear is not written).
  process.on("exit", () => runner.status?.clear());
  await runner.start();
  void new Spaces(runner, options).start();
  await runner.loop();
};

/**
 * Hands one's own agent the code its sign-in asked for on the board. The code is read from stdin and goes to the
 * gateway (held in memory, read once by the agent), never to the board, which only learns that it was sent.
 */
export const sendSecret: Handler = async ({ client, args, verb }) => {
  const [ask = ""] = args;
  const secret = readFileSync(0, "utf8").trim();
  if (!secret) throw new UsageError("no code on stdin", verb);
  await client.submitAgentLogin(ask, secret);
  await client.board("POST", "/messages", {
    re: ask,
    text: "sent",
    labels: { answer: "sent" },
  });
  print({ ok: true, ask });
};

/**
 * Removes the status records an agent left in this terminal (the restart loop of a pod runs it after a runner that
 * could not clear for itself). With no terminal there is nothing to clear: not an error.
 */
export const clearStatus: Handler = async ({ flags }) => {
  const terminal = openTerminal();
  if (!terminal) return;
  const sequence = clear(segment(textOption(flags, "name")));
  terminal.write(process.env.TMUX ? wrapForTmux(sequence) : sequence);
  terminal.close();
};

/** Serves the board's tools to a coding agent, until its input closes. */
export const serveMcp: Handler = async ({ client, flags, version, log }) => {
  // --skills: the HQ's skills (`.hq/.agents/skills`), the HQ found the way the engine finds it.
  const skills = flags.skills
    ? (await import("../mcp/skills.ts")).hqSkills(process.cwd(), process.env)
    : null;
  if (skills?.problem !== undefined)
    throw new CommandError(`--skills: ${skills.problem}`);
  // --channel (experimental): push what is addressed to this agent into the running session as a Claude Code channel.
  // The session that wants it sets GATEWAY_MCP_CHANNEL=1 in its own environment, which the harness hands to the
  // servers it starts (images/bin/factory-start): the flag in the shared server entry would turn it on for every
  // session, headless ones too.
  const isChannel = flags.channel || process.env.GATEWAY_MCP_CHANNEL === "1";
  const { runMcp } = await import("../mcp/server.ts");
  await runMcp({
    client,
    version,
    log,
    skills: skills?.dir ?? null,
    channel: isChannel ? { listen: listen() } : null,
  });
  return 0;
};
