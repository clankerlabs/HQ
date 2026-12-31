// `hq doctor`: what is wrong here, from each part: the engine's own doctor, the files every agent tool reads
// (src/agents/agent-checks.ts), and each gateway's sign-in. Each line says which part it is from. A part that is not here is a
// line, not a failure.
import { isObject } from "../../../coordinator/src/client/wire.ts";
import {
  checkAgentTools,
  readCheckouts,
  type Finding,
  type SandboxRender,
} from "../agents/agent-checks.ts";
import { readHere } from "../fleet/fleet.ts";
import { readSignIns, signInText } from "../fleet/gateways.ts";
import { capture, engineBin, reasonOf, type Env } from "../launch/programs.ts";
import { firstLine, parseJson } from "../shared/text.ts";
import { print, printJson, type OwnVerb } from "./context.ts";

const usage =
  "usage: hq doctor [the engine doctor's options, --json]\n  the engine's doctor where the engine is, the files every agent tool reads (rules, skills, hooks, the sandbox script, each checkout's state), then each gateway's sign-in; exit non-zero when any fails\n";

interface Part {
  lines: string[];
  code: number;
}

function engineDoctor(
  engine: string | null,
  args: readonly string[],
  env: Env,
): Part & { report: unknown } {
  if (!engine)
    return {
      lines: ["engine: not here (a pod carries no engine)"],
      code: 0,
      report: null,
    };
  const r = capture(engine, ["doctor", ...args], env);
  const lines = `${r.out}${r.err}`
    .split("\n")
    .filter(Boolean)
    .map((l) => `engine: ${l}`);
  if (r.code !== 0) lines.push(`engine: doctor exited ${r.code}`);
  return {
    lines,
    code: r.code,
    report: parseJson(r.out) ?? {
      ok: false,
      error: firstLine(r.err || r.out),
    },
  };
}

/** A fresh render of the sandbox script by the engine, or the reason there is none. */
function renderSandbox(engine: string, env: Env): SandboxRender {
  const r = capture(engine, ["sandbox", "setup", "--json"], env);
  if (r.code !== 0) return { error: reasonOf(r, "sandbox setup") };
  const report = parseJson(r.out);
  return isObject(report) && typeof report.script === "string"
    ? {
        script: report.script,
        adapters: report.adapters as Record<string, string>,
      }
    : { error: "sandbox setup --json carried no script" };
}

/** The agent tools' files, where there is an HQ to read (a pod has none). */
function agentFindings(engine: string | null, env: Env): Finding[] | null {
  if (!engine) return null;
  const here = readHere(env);
  if (here.kind !== "found") return null;
  return checkAgentTools(here.fleet, readCheckouts(here.fleet), {
    render: () => renderSandbox(engine, env),
    env,
  });
}

function agentsPart(findings: readonly Finding[]): Part {
  const lines = findings.map(
    (f) => `agents: ${f.level.padEnd(4)}  ${f.message}`,
  );
  if (!findings.some((f) => f.level === "fail")) return { lines, code: 0 };
  return {
    lines: [...lines, "agents: a rule of the HQ is broken (fail above)"],
    code: 1,
  };
}

export const doctor: OwnVerb = {
  usage,
  run(args, env) {
    const engine = engineBin(env);
    const engines = engineDoctor(engine, args, env);
    const findings = agentFindings(engine, env);
    const agents = agentsPart(findings ?? []);
    const { gateways, note, code } = readSignIns(env);
    const signIns = gateways.map(
      (g) => `coordinator: ${g.server} as ${g.login ?? "?"}: ${signInText(g)}`,
    );
    if (note !== null) signIns.unshift(`coordinator: ${note}`);
    else if (!gateways.length)
      signIns.push("coordinator: not signed in to any gateway (hq login)");
    const signedOut = gateways.some((g) => g.signed_in !== true) ? 1 : 0;
    const exit = engines.code || agents.code || code || signedOut;
    if (args.includes("--json"))
      printJson({
        version: 1,
        ok: exit === 0,
        engine: engines.report,
        agents: findings,
        gateways,
      });
    else print([...engines.lines, ...agents.lines, ...signIns]);
    return exit;
  },
};
