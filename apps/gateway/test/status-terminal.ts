#!/usr/bin/env node
// What the terminal emitter does in the odd cases a terminal can be in, for agent-status.test.ts.
//   flood <file>  writes a great many reports to a terminal nobody is reading, and says how long that took
//   probe <file>  asks for an emitter (a process in the background of its terminal gets none)
import { writeFileSync } from "node:fs";
import { terminalEmitter } from "@clankerlabs/coordinator/agent/status-osc";

const [mode, file] = process.argv.slice(2);
const started = Date.now();
const e = await terminalEmitter({
  label: "pod-flood",
  app: "claude-code",
  timeoutMs: 100,
  env: {},
});
if (mode === "flood") {
  if (e)
    for (let i = 0; i < 3000; i++)
      e.set(`t${i}`, { state: i % 2 ? "working" : "idle", msg: `m${i}` });
  if (e) e.clear();
  writeFileSync(
    file,
    JSON.stringify({ emitter: Boolean(e), ms: Date.now() - started }),
  );
} else {
  writeFileSync(file, JSON.stringify({ emitter: Boolean(e) }));
}
