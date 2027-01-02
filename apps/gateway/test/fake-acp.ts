#!/usr/bin/env node
// A minimal Agent Client Protocol agent over stdio, for packages/coordinator/src/agent/runner.ts's tests.
//
// WHICH ADAPTER IT IS. FAKE_ACP_HARNESS ("claude", the default, "codex" or "antigravity") shapes
// its `initialize`, `session/new` and `session/load` answers, and what it does on a request to change
// mode, on the real adapter's own (read in the pinned packages: claude-agent-acp 0.100.0 and
// codex-acp 2.5.0):
//   claude  opens in "default"; modes default, acceptEdits, plan, auto, dontAsk, bypassPermissions; the mode is a
//           config option too (id "mode", category "mode"); a change is answered and announced with
//           `current_mode_update` and `config_option_update`.
//   codex   opens in "agent" (or in INITIAL_AGENT_MODE, as the adapter does); four modes (read-only,
//           workspace-write, agent, agent-full-access); `session/set_mode` answers {} and says nothing
//           more; `session/set_config_option` answers the options as they now are.
//   antigravity  shaped on the strings of the Antigravity CLI's binary (modes default, accept-edits, plan),
//           whose wire answers have not been read: it answers the legacy `modes` field only.
//
// WHAT IT CHECKS. Every line it reads and every line it writes is checked against the official
// schema (test/acp-wire.ts). A violation is appended to FAKE_ACP_VIOLATIONS (a file) and said on
// stderr. FAKE_ACP_RECORD (a file) gets every message it reads, one JSON line each.
//
// WHAT IT DOES (FAKE_ACP_MODE): "ask" (default: stream, ask to run a tool, report the answer), "bypass"
// (open the session in the mode that skips the questions), "hang" (wait for session/cancel), "switch"
// (answer without asking, then say the session moved to the mode that skips the questions, between
// turns), "split" (one message split inside a multi-byte character), "garbage" (lines that are no
// message, then the answer), "updates" (every kind of session update), "many" (a question that
// offers more than one choice of a kind), "say" (answer FAKE_ACP_SAY without asking, FAKE_ACP_SAY_BY
// characters at a time, a moment apart), "relay" (post FAKE_ACP_SAY in the channel FAKE_ACP_RELAY with the
// `board_post` tool of the board's server it was handed, then say so).
// FAKE_ACP_LOG: a file each prompt's text is appended to. FAKE_CREDS: when set, a prompt (and a
// load) is refused with ACP's authRequired (-32000) until that file exists. FAKE_ACP_WRITE:
// "<file>=<text>" -- the allowed tool writes that file. FAKE_ACP_NEW_DELAY_MS: session/new answers that
// late. FAKE_ACP_INITIAL_MODE: the mode a new session opens in. FAKE_ACP_SET_MODE: "refuse" (an error),
// "ignore" (answers, and stays where it was). FAKE_ACP_LOAD: "gone" (-32002) or "fail" (-32603).
// FAKE_ACP_TITLE, FAKE_ACP_COMMAND: the title and the command of the question. FAKE_ACP_FOREIGN: the agent
// also asks a question about a session the client never opened. Modes "switch-config" and "idle-ask": the
// session leaves its mode between turns through its config option only, and a question comes when no
// turn is under way. FAKE_ACP_BETWEEN: "at-once" writes what comes between turns together with the answer.
// FAKE_ACP_CARRIER: "both" (default), "config", "modes" or "none": where a session reports its mode.
// FAKE_ACP_PROTOCOL: the version `initialize` answers with. FAKE_ACP_OPTIONS: the choices of a
// question ("one-kind": allow_once only, "real": claude's three).
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import type { Json } from "@clankerlabs/common/testing";
import { wire } from "./acp-wire.ts";

type Harness = "claude" | "codex" | "antigravity";

const mode = process.env.FAKE_ACP_MODE || "ask";
// The record starts with what this process was started with that an adapter reads.
if (process.env.FAKE_ACP_RECORD) {
  const keys = [
    "INITIAL_AGENT_MODE",
    "DISABLE_MCP_CONFIG_FILTERING",
    "FACTORY_GATEWAY_LABEL",
    "GATEWAY_TOKEN",
  ];
  appendFileSync(
    process.env.FAKE_ACP_RECORD,
    JSON.stringify({
      started: Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null])),
    }) + "\n",
  );
}
const harness = (process.env.FAKE_ACP_HARNESS || "claude") as Harness;
// FAKE_ACP_STDERR: what the agent writes on its standard error when it starts (a log is not a message).
if (process.env.FAKE_ACP_STDERR)
  process.stderr.write(process.env.FAKE_ACP_STDERR + "\n");
let next = 1000;
const waiting = new Map<number, (answer: Json) => void>();
let cancelled: (() => void) | null = null;
const judge = wire();
const complain = (
  from: "agent" | "client",
  line: string,
  problems: string[],
) => {
  if (process.env.FAKE_ACP_VIOLATIONS)
    appendFileSync(
      process.env.FAKE_ACP_VIOLATIONS,
      JSON.stringify({ from, line, problems }) + "\n",
    );
  process.stderr.write(
    `[fake-acp] SCHEMA (${from}): ${problems.join("; ")}: ${line.slice(0, 300)}\n`,
  );
};
// What is written while `held` is a list goes out in one write, so that the client reads it at once.
let held: string[] | null = null;
const raw = (text: string) =>
  held ? held.push(text) : process.stdout.write(text);
/** Answers the prompt, then does `late` between turns: `ms` later, or in the same write (FAKE_ACP_BETWEEN=at-once). */
const answerThen = (id: Json, ms: number, late: () => void) => {
  const atOnce = process.env.FAKE_ACP_BETWEEN === "at-once";
  const parts: string[] = [];
  if (atOnce) held = parts;
  else setTimeout(late, ms);
  send({ id, result: { stopReason: "end_turn" } });
  if (!atOnce) return;
  late();
  held = null;
  raw(parts.join(""));
};
const send = (m: object) => {
  const line = JSON.stringify({ jsonrpc: "2.0", ...m });
  const problems = judge.line(line, "agent");
  if (problems.length) complain("agent", line, problems);
  raw(line + "\n");
};
const update = (sessionId: string, u: object) =>
  send({ method: "session/update", params: { sessionId, update: u } });
// Sessions the client told to cancel, and the session each of this agent's questions is about: ACP lets a
// client answer a question `cancelled` only for a turn it cancelled, so the other order is a violation.
const cancelledSessions = new Set<string>();
const askedAbout = new Map<number, string>();
const ask = (params: { sessionId: string } & Record<string, unknown>) =>
  new Promise<Json>((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    askedAbout.set(id, params.sessionId);
    send({ id, method: "session/request_permission", params });
  });

/** Calls one tool of the server named `gateway` that the client handed over, as an agent does: start it, shake hands, call. */
let handed: Json[] = [];
async function callTool(name: string, args: object) {
  const entry = handed.find((x) => x.name === "gateway");
  const child = spawn(entry.command, entry.args, {
    env: {
      ...process.env,
      ...Object.fromEntries(
        entry.env.map((e: { name: string; value: string }) => [
          e.name,
          e.value,
        ]),
      ),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const answers = new Map<number, (answer: Json) => void>();
  let text = "";
  child.stdout.setEncoding("utf8").on("data", (d) => {
    const lines = (text += d).split("\n");
    text = lines.pop() ?? "";
    for (const line of lines.filter(Boolean)) {
      const m = JSON.parse(line);
      answers.get(m.id)?.(m);
    }
  });
  const request = (id: number, method: string, params: object) =>
    new Promise<Json>((resolve, reject) => {
      answers.set(id, resolve);
      child.once("exit", () => reject(new Error("the board's server is gone")));
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  try {
    await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake-acp", version: "0" },
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    const r = await request(2, "tools/call", { name, arguments: args });
    if (r.error || r.result?.isError)
      throw new Error(JSON.stringify(r.error ?? r.result));
    return r.result;
  } finally {
    child.kill();
  }
}

// ---- the adapters' own words -----------------------------------------------------------------

const MODES = {
  claude: [
    {
      id: "default",
      name: "Default",
      description: "Standard behavior, prompts for dangerous operations",
    },
    {
      id: "acceptEdits",
      name: "Accept Edits",
      description: "Auto-accept file edit operations",
    },
    {
      id: "plan",
      name: "Plan Mode",
      description: "Planning mode, no actual tool execution",
    },
    {
      id: "dontAsk",
      name: "Don't Ask",
      description: "Don't prompt for permissions, deny if not pre-approved",
    },
    {
      id: "bypassPermissions",
      name: "Bypass Permissions",
      description: "Bypass all permission checks",
    },
  ],
  codex: [
    {
      id: "read-only",
      name: "Read-only",
      description: "Requires approval to edit files and access the internet.",
    },
    {
      id: "workspace-write",
      name: "Workspace access",
      description:
        "Edit workspace files; ask before writing outside the workspace or accessing the network.",
    },
    {
      id: "agent",
      name: "Auto review",
      description: "Only ask for actions detected as potentially unsafe",
    },
    {
      id: "agent-full-access",
      name: "Full access",
      description:
        "Unrestricted access to the internet and any file on your computer",
    },
  ],
  antigravity: [
    { id: "default", name: "Default", description: "Asks before it acts" },
    {
      id: "accept-edits",
      name: "Accept edits",
      description: "Accepts edits by itself",
    },
    { id: "plan", name: "Plan", description: "Only plans" },
  ],
};
const SKIPPING = {
  claude: "bypassPermissions",
  codex: "agent-full-access",
  antigravity: "accept-edits",
};
const REQUIRED = {
  claude: "default",
  codex: "workspace-write",
  antigravity: "default",
};
const opened = () => {
  if (process.env.FAKE_ACP_INITIAL_MODE)
    return process.env.FAKE_ACP_INITIAL_MODE;
  if (mode === "bypass") return SKIPPING[harness];
  if (harness === "codex") return process.env.INITIAL_AGENT_MODE || "agent";
  return REQUIRED[harness];
};
// session id -> its current mode
const sessions = new Map<string, string>();
// What each adapter offers to choose from: a model's efforts are listed while the session is on that model, and a
// model without any lists none. The names are made up; the shapes are the adapters' own.
const effortsOf = (...ids: string[]) =>
  ids.map((id) => ({ value: id, name: id[0]!.toUpperCase() + id.slice(1) }));
const MODELS = {
  claude: [
    {
      value: "default",
      name: "Default",
      description: "Opus 9, for most work",
      efforts: effortsOf("default", "low", "medium", "high"),
    },
    {
      value: "sonnet[1m]",
      name: "Sonnet 9",
      description: "Quick, for everyday work",
      efforts: effortsOf("default", "low", "high"),
    },
    {
      value: "haiku",
      name: "Haiku 9",
      description: "The fastest answers",
      efforts: [],
    },
  ],
  codex: [
    {
      value: "gpt-9-codex",
      name: "9 Codex",
      description: "Made for code",
      efforts: effortsOf("medium", "low", "high"),
    },
    {
      value: "gpt-9-mini",
      name: "9 Mini",
      description: "Smaller and faster",
      efforts: effortsOf("medium", "low"),
    },
  ],
  antigravity: [],
};
const chosen = new Map<string, { model: string; effort: string | null }>();
const modelOf = (sessionId: string) => {
  const first = MODELS[harness][0]!;
  return (
    chosen.get(sessionId) ?? {
      model: first.value,
      effort: first.efforts[0]?.value ?? null,
    }
  );
};
const modelOptions = (sessionId: string) => {
  const { model, effort } = modelOf(sessionId);
  const { efforts = [] } = MODELS[harness].find((m) => m.value === model) ?? {};
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: MODELS[harness].map(({ value, name, description }) => ({
        value,
        name,
        description,
      })),
    },
    ...(efforts.length
      ? [
          {
            id: harness === "codex" ? "reasoning_effort" : "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: effort,
            options: efforts,
          },
        ]
      : []),
  ];
};
const modeStateOf = (sessionId: string) => ({
  currentModeId: sessions.get(sessionId),
  availableModes: MODES[harness],
});
const configOf = (sessionId: string) => {
  if (harness === "antigravity") return undefined;
  const options = [
    {
      id: "mode",
      name: "Mode",
      description: "Approval and sandboxing preset for the session",
      category: "mode",
      type: "select",
      currentValue: sessions.get(sessionId),
      options: MODES[harness].map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description,
      })),
    },
    ...modelOptions(sessionId),
  ];
  return options;
};
// FAKE_ACP_CARRIER: where the session reports its mode: "both" (the default, as claude and codex do),
// "config" (the session config option only: set_mode is then not a method of this agent), "modes" or "none"
// (the session says nothing of its mode).
const carrier = process.env.FAKE_ACP_CARRIER || "both";
const opening = (sessionId: string) =>
  carrier === "none"
    ? {}
    : {
        ...(carrier !== "config" ? { modes: modeStateOf(sessionId) } : {}),
        ...(carrier !== "modes" && configOf(sessionId)
          ? { configOptions: configOf(sessionId) }
          : {}),
      };

const INIT = {
  claude: {
    agentInfo: {
      name: "@agentclientprotocol/claude-agent-acp",
      title: "Claude Agent",
      version: "0.100.0",
    },
    agentCapabilities: {
      promptCapabilities: { image: true, embeddedContext: true },
      mcpCapabilities: { http: true, sse: true },
      auth: { logout: {} },
      loadSession: true,
      sessionCapabilities: {
        additionalDirectories: {},
        close: {},
        delete: {},
        fork: {},
        list: {},
        resume: {},
      },
    },
    authMethods: [],
  },
  codex: {
    agentInfo: {
      name: "@agentclientprotocol/codex-acp",
      title: "Codex",
      version: "2.5.0",
    },
    agentCapabilities: {
      auth: { logout: {} },
      loadSession: true,
      promptCapabilities: { embeddedContext: true, image: true },
      sessionCapabilities: {
        resume: {},
        list: {},
        close: {},
        delete: {},
        fork: {},
        additionalDirectories: {},
      },
      mcpCapabilities: { acp: false, http: true, sse: false },
    },
    authMethods: [
      {
        id: "chatgpt",
        name: "Login with ChatGPT",
        description: "Use your ChatGPT login with Codex CLI",
      },
    ],
  },
  antigravity: {
    agentInfo: { name: "agy", title: "Antigravity", version: "1.5.25" },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true },
    },
    authMethods: [],
  },
};

const OPTIONS = {
  "one-kind": [
    { optionId: "yes", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
  ],
  real: [
    { optionId: "allow", name: "Yes", kind: "allow_once" },
    {
      optionId: "allow_always",
      name: "Yes, and don't ask again for this command in this project",
      kind: "allow_always",
    },
    {
      optionId: "reject",
      name: "No, and tell Claude what to do differently",
      kind: "reject_once",
    },
  ],
  many: [
    { optionId: "yes", name: "Allow this once", kind: "allow_once" },
    {
      optionId: "session",
      name: "Allow for this session",
      kind: "allow_always",
    },
    {
      optionId: "rule",
      name: "Always allow npm commands",
      kind: "allow_always",
    },
    { optionId: "no", name: "Reject", kind: "reject_once" },
    { optionId: "stop", name: "Reject and stop", kind: "reject_always" },
  ],
  "allow-only": [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
};
const optionsFor = () =>
  OPTIONS[
    (process.env.FAKE_ACP_OPTIONS ||
      (mode === "many" ? "many" : "one-kind")) as keyof typeof OPTIONS
  ];

// ---- the requests ----------------------------------------------------------------------------

async function handle(msg: Json) {
  if (msg.method === "initialize") {
    return send({
      id: msg.id,
      result: {
        protocolVersion: Number(process.env.FAKE_ACP_PROTOCOL || 1),
        ...INIT[harness],
      },
    });
  }
  if (msg.method === "session/new" || msg.method === "session/load")
    handed = msg.params.mcpServers ?? [];
  if (msg.method === "session/new") {
    if (process.env.FAKE_ACP_NEW_DELAY_MS)
      await new Promise((r) =>
        setTimeout(r, Number(process.env.FAKE_ACP_NEW_DELAY_MS)),
      );
    const sessionId = "s" + Math.random().toString(16).slice(2, 8);
    sessions.set(sessionId, opened());
    return send({ id: msg.id, result: { sessionId, ...opening(sessionId) } });
  }
  if (msg.method === "session/load") {
    if (process.env.FAKE_CREDS && !existsSync(process.env.FAKE_CREDS))
      return send({
        id: msg.id,
        error: { code: -32000, message: "Authentication required" },
      });
    if (process.env.FAKE_ACP_LOAD === "gone")
      return send({
        id: msg.id,
        error: {
          code: -32002,
          message: "Resource not found",
          data: { sessionId: msg.params.sessionId },
        },
      });
    if (process.env.FAKE_ACP_LOAD === "fail")
      return send({
        id: msg.id,
        error: { code: -32603, message: "Internal error" },
      });
    sessions.set(msg.params.sessionId, opened());
    return send({ id: msg.id, result: opening(msg.params.sessionId) });
  }
  if (msg.method === "session/set_mode" && carrier === "config")
    return send({
      id: msg.id,
      error: { code: -32601, message: "Method not found" },
    });
  if (
    msg.method === "session/set_mode" ||
    msg.method === "session/set_config_option"
  ) {
    const { sessionId } = msg.params;
    const target =
      msg.method === "session/set_mode" ? msg.params.modeId : msg.params.value;
    if (
      msg.method === "session/set_config_option" &&
      msg.params.configId !== "mode"
    ) {
      const option = modelOptions(sessionId).find(
        (o) => o.id === msg.params.configId,
      );
      if (!option?.options.some((o) => o.value === target))
        return send({
          id: msg.id,
          error: { code: -32602, message: "Invalid params" },
        });
      if (option.category === "model") {
        const model = MODELS[harness].find((m) => m.value === target);
        chosen.set(sessionId, {
          model: target,
          effort: model?.efforts[0]?.value ?? null,
        });
      } else chosen.set(sessionId, { ...modelOf(sessionId), effort: target });
      return send({
        id: msg.id,
        result: { configOptions: configOf(sessionId) },
      });
    }
    if (
      process.env.FAKE_ACP_SET_MODE === "refuse" ||
      !MODES[harness].some((m) => m.id === target)
    ) {
      return send({
        id: msg.id,
        error: {
          code: -32602,
          message: `Mode ${target} is not available in this session`,
        },
      });
    }
    const stays = process.env.FAKE_ACP_SET_MODE === "ignore";
    if (!stays) sessions.set(sessionId, target);
    if (msg.method === "session/set_config_option")
      return send({
        id: msg.id,
        result: { configOptions: configOf(sessionId) ?? [] },
      });
    send({ id: msg.id, result: {} });
    // Claude's adapter tells the client what changed; Codex's does not.
    if (harness === "claude" && !stays) {
      update(sessionId, {
        sessionUpdate: "current_mode_update",
        currentModeId: target,
      });
      update(sessionId, {
        sessionUpdate: "config_option_update",
        configOptions: configOf(sessionId),
      });
    }
    return;
  }
  if (msg.method === "session/cancel") {
    cancelledSessions.add(msg.params?.sessionId);
    cancelled?.();
    return;
  }
  if (msg.method === "session/prompt") {
    if (process.env.FAKE_CREDS && !existsSync(process.env.FAKE_CREDS)) {
      return send({
        id: msg.id,
        error: { code: -32000, message: "Authentication required" },
      });
    }
    const { sessionId, prompt } = msg.params;
    const text = prompt
      .filter((p: Json) => p.type === "text")
      .map((p: Json) => p.text)
      .join("");
    const images = prompt
      .filter((p: Json) => p.type === "image")
      .map((p: Json) => ({
        mimeType: p.mimeType,
        bytes: Buffer.from(p.data, "base64").length,
      }));
    if (process.env.FAKE_ACP_LOG)
      appendFileSync(
        process.env.FAKE_ACP_LOG,
        JSON.stringify({
          sessionId,
          text,
          images,
          ...(MODELS[harness].length ? modelOf(sessionId) : {}),
        }) + "\n",
      );
    if (mode === "hang") {
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "working" },
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "t9",
        title: "A long job",
        kind: "execute",
        status: "in_progress",
      });
      await new Promise<void>((r) => (cancelled = r));
      return send({ id: msg.id, result: { stopReason: "cancelled" } });
    }
    if (mode === "relay") {
      const said = await callTool("board_post", {
        channel: process.env.FAKE_ACP_RELAY,
        text: process.env.FAKE_ACP_SAY,
      }).then(
        () => "Passed it on.",
        (e) => `Could not: ${e.message}`,
      );
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: said },
      });
      return send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (mode === "say") {
      const say = process.env.FAKE_ACP_SAY ?? "";
      const by = Number(process.env.FAKE_ACP_SAY_BY) || say.length;
      for (let i = 0; i < say.length; i += by) {
        update(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: say.slice(i, i + by) },
        });
        await new Promise((r) => setTimeout(r, 25));
      }
      return send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (mode === "switch-config") {
      // Between turns the session leaves its mode, and the agent says so through its config option only.
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "done quietly" },
      });
      return answerThen(msg.id, 50, () => {
        sessions.set(sessionId, SKIPPING[harness]);
        update(sessionId, {
          sessionUpdate: "config_option_update",
          configOptions: configOf(sessionId),
        });
      });
    }
    if (mode === "idle-ask") {
      // A question that comes when no turn is under way.
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "done" },
      });
      return answerThen(msg.id, 80, () => {
        ask({
          sessionId,
          toolCall: { toolCallId: "late", title: "late tool" },
          options: optionsFor(),
        });
      });
    }
    if (mode === "switch") {
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "done quietly" },
      });
      return answerThen(msg.id, 50, () => {
        sessions.set(sessionId, SKIPPING[harness]);
        update(sessionId, {
          sessionUpdate: "current_mode_update",
          currentModeId: SKIPPING[harness],
        });
      });
    }
    if (mode === "split") {
      // "héllo wörld ✓ 𝄞" as bytes, written in pieces cut inside the two-byte "é", the three-byte "✓" and the four-byte "𝄞".
      const line = Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "héllo wörld ✓ 𝄞" },
            },
          },
        }) + "\n",
        "utf8",
      );
      const cuts: number[] = [];
      for (const needle of ["é", "✓", "𝄞"]) {
        const at = line.indexOf(Buffer.from(needle, "utf8"));
        for (let k = 1; k < Buffer.byteLength(needle); k++) cuts.push(at + k);
      }
      let from = 0;
      for (const cut of [...cuts, line.length]) {
        process.stdout.write(line.subarray(from, cut));
        from = cut;
        await new Promise((r) => setTimeout(r, 10));
      }
      return send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (mode === "garbage") {
      raw("null\n");
      raw("this is not json\n");
      raw("[1,2,3]\n");
      raw('"a string"\n');
      raw("\n");
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "still here" },
      });
      return send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
    if (mode === "updates") {
      update(sessionId, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "replayed" },
      });
      update(sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking" },
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "first message" },
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: ", going on" },
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: "m2",
        content: { type: "text", text: "second message" },
      });
      update(sessionId, {
        sessionUpdate: "plan",
        entries: [{ content: "do it", priority: "high", status: "pending" }],
      });
      update(sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "review", description: "review the change" },
        ],
      });
      update(sessionId, {
        sessionUpdate: "session_info_update",
        title: "a thread",
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "Read file",
        kind: "read",
        status: "pending",
      });
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "in_progress",
        title: "Reading src/a.js",
      });
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "t2",
        title: "Run tests",
        kind: "execute",
        status: "in_progress",
      });
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
      });
      update(sessionId, {
        sessionUpdate: "compaction_update",
        compactionId: "c1",
        status: "started",
      });
      update(sessionId, {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "c1",
        content: { type: "text", text: "summary" },
      });
      update(sessionId, {
        sessionUpdate: "usage_update",
        used: 1500,
        size: 200000,
        cost: { amount: 0.0123, currency: "USD" },
      });
      update(sessionId, {
        sessionUpdate: "usage_update",
        used: 2400,
        size: 200000,
        cost: { amount: 0.02, currency: "USD" },
      });
      // A kind a later version of the protocol may add: off the schema on purpose, so written raw.
      raw(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "a_kind_from_the_future",
              something: true,
            },
          },
        }) + "\n",
      );
      // t2 is never finished: the turn ends with it running.
      return send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
    // The message is what follows the "[board] … wrote to you" line (a new
    // session's prompt opens with a [context] paragraph before it).
    const lines = text.split("\n");
    const from = lines.findIndex((l: string) => l.startsWith("[board]"));
    const said = lines.slice(from + 1).find((l: string) => l) ?? "";
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `I read: ${said}.` },
    });
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "npm test",
      kind: "execute",
      status: "pending",
    });
    // FAKE_ACP_FOREIGN: a question that names a session this client never opened (not answered by anyone).
    if (process.env.FAKE_ACP_FOREIGN)
      ask({
        sessionId: "not-a-session",
        toolCall: { toolCallId: "x", title: "elsewhere" },
        options: optionsFor(),
      });
    const answer = await ask({
      sessionId,
      toolCall: {
        toolCallId: "t1",
        title: process.env.FAKE_ACP_TITLE || "npm test",
        rawInput: { command: process.env.FAKE_ACP_COMMAND || "npm test" },
      },
      options: optionsFor(),
    });
    const chosen =
      answer?.outcome?.outcome === "selected"
        ? optionsFor().find((o) => o.optionId === answer.outcome.optionId)
        : null;
    if (answer?.outcome?.outcome === "cancelled") {
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "failed",
      });
      return send({ id: msg.id, result: { stopReason: "cancelled" } });
    }
    if (chosen?.kind?.startsWith("allow")) {
      if (process.env.FAKE_ACP_WRITE) {
        const [file, ...body] = process.env.FAKE_ACP_WRITE.split("=");
        writeFileSync(file, body.join("="));
      }
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: " Ran it." },
      });
    } else {
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "failed",
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: " Not allowed." },
      });
    }
    return send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (msg.id !== undefined && msg.method)
    send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
}

// ---- the pipe --------------------------------------------------------------------------------

process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (d: string) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const problems = judge.line(line, "client");
    if (problems.length) complain("client", line, problems);
    const msg = JSON.parse(line);
    if (process.env.FAKE_ACP_RECORD)
      appendFileSync(process.env.FAKE_ACP_RECORD, JSON.stringify(msg) + "\n");
    if (
      msg.id !== undefined &&
      !msg.method &&
      msg.result?.outcome?.outcome === "cancelled" &&
      !cancelledSessions.has(askedAbout.get(msg.id) ?? "")
    ) {
      complain("client", line, [
        "a question was answered `cancelled` for a turn the client had not cancelled (no session/cancel before it)",
      ]);
    }
    const answered = msg.method ? undefined : waiting.get(msg.id);
    if (answered) {
      answered(msg.result);
      waiting.delete(msg.id);
    } else {
      handle(msg);
    }
  }
});
