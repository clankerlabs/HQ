// hq routes and does nothing else: each verb reaches the program that owns it with the same
// arguments, and its exit code comes back. The programs here are fakes that print what they got.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "@clankerlabs/common/testing";
import { ENGINE_PATHS, ENGINE_VERBS, HQ_VERBS } from "../src/commands/help.ts";
import { fleet } from "./fleet.ts";
import { STEPS } from "../src/fleet/next.ts";
import { findHq, ownedBy } from "../src/launch/trust.ts";
import { TOP_WORDS, VERBS } from "../../coordinator/src/commands/table.ts";

const HQ = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "hq.mjs",
);
const PKG_VERSION = JSON.parse(
  readFileSync(path.join(path.dirname(HQ), "..", "package.json"), "utf8"),
).version;

// A fake program: prints `<name> <json argv>` and exits with FAKE_EXIT. FAKE_REPLY, a JSON map
// from `<name> <args>` to {out, err, code}, gives one command line an answer of its own.
const FAKE = (name: string) =>
  `const a = process.argv.slice(2);\n` +
  `const r = JSON.parse(process.env.FAKE_REPLY || "{}")[["${name}", ...a].join(" ")];\n` +
  `if (r) {\n` +
  `  process.stdout.write(r.out ?? "");\n` +
  `  process.stderr.write(r.err ?? "");\n` +
  `  process.exit(r.code ?? 0);\n` +
  `}\n` +
  `if (a[0] === "version") console.log("${name} 9.9.9");\n` +
  `else console.log("${name} " + JSON.stringify(a));\n` +
  `process.exit(Number(process.env.FAKE_EXIT || 0));\n`;

const dir = tempDir("hq-test-");
after(() => rmSync(dir, { recursive: true, force: true }));
const coordinator = path.join(dir, "coordinator", "bin", "coordinator.mjs");
const engine = path.join(dir, "orchestrator", "bin", "orchestrator.js");
mkdirSync(path.dirname(coordinator), { recursive: true });
mkdirSync(path.dirname(engine), { recursive: true });
writeFileSync(coordinator, FAKE("coordinator"));
writeFileSync(engine, FAKE("orchestrator"));
// The engine's release is its ENGINE_VERSION constant; its package.json version is never bumped.
mkdirSync(path.join(dir, "orchestrator", "src", "replica"), {
  recursive: true,
});
writeFileSync(
  path.join(dir, "orchestrator", "src", "replica", "engine-range.ts"),
  'export const ENGINE_VERSION = "1.2.3";\n',
);
writeFileSync(
  path.join(dir, "orchestrator", "package.json"),
  JSON.stringify({ version: "0.0.0" }),
);

// The folder a command runs in when a test says no other: outside any HQ and any repository.
const nowhere = path.join(dir, "nowhere");
mkdirSync(nowhere);
function hq(args: string[], env = {}, cwd = nowhere) {
  const r = spawnSync(process.execPath, [HQ, ...args], {
    encoding: "utf8",
    cwd,
    env: {
      ...process.env,
      HQ_COORDINATOR: coordinator,
      HQ_ORCHESTRATOR: engine,
      HQ_POD: "0",
      // Not the sandbox these tests may run in.
      CLAUDE_CODE_REMOTE: "",
      HQ_SANDBOX_STATE: path.join(dir, "no-sandbox"),
      ...env,
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const inPod = { HQ_ORCHESTRATOR: path.join(dir, "absent", "orchestrator.js") };

test("every verb of the coordinator's table reaches the coordinator with its arguments", () => {
  for (const verbPath of Object.keys(VERBS)) {
    if (HQ_VERBS.includes(verbPath)) continue; // help and version are hq's own
    const args = [...verbPath.split(" "), "x", "--server", "http://s"];
    const r = hq(args);
    assert.equal(r.code, 0, verbPath);
    assert.equal(r.out, `coordinator ${JSON.stringify(args)}\n`, verbPath);
  }
});

test("the coordinator judges its own words: `hq pod` without a known verb is its usage error", () => {
  // HQ_COORDINATOR empty: the real coordinator beside this package.
  for (const [args, said] of [
    [["pod"], /^error: hq pod needs a verb: status\|/],
    [["pod", "fleet"], /^error: unknown verb: pod fleet/],
    [
      ["pod", "status", "--once"],
      /^error: unknown option --once\n\nusage: hq pod status/,
    ],
  ] as [string[], RegExp][]) {
    const r = hq(args, { HQ_COORDINATOR: "" });
    assert.equal(r.code, 2, args.join(" "));
    assert.equal(r.out, "");
    assert.match(r.err, said, args.join(" "));
  }
});

test("every engine verb reaches the engine with its arguments", () => {
  for (const verb of ENGINE_VERBS) {
    const r = hq([verb, "list", "--json"]);
    assert.equal(r.code, 0, verb);
    assert.equal(
      r.out,
      `orchestrator ${JSON.stringify([verb, "list", "--json"])}\n`,
    );
  }
});

test("in a pod an engine verb says the engine is not there and exits 2", () => {
  for (const verb of ENGINE_VERBS) {
    const r = hq([verb, "list"], inPod);
    assert.equal(r.code, 2, verb);
    assert.equal(r.out, "");
    assert.equal(
      r.err,
      `error: the engine is not here; run \`pnpm hq ${verb}\` from your HQ (your copy of the HQ repository)\n`,
    );
  }
  // The coordinator's verbs still work there.
  assert.equal(hq(["whoami"], inPod).code, 0);
});

test("the engine's verbs under the coordinator's word (pod run) reach the engine, and say so in a pod", () => {
  for (const verbPath of ENGINE_PATHS) {
    const args = [...verbPath.split(" "), "--host", "h", "--", "pnpm", "test"];
    const r = hq(args, { FAKE_EXIT: "5" });
    assert.equal(r.code, 5, `${verbPath}: the program's exit code`);
    assert.equal(r.out, `orchestrator ${JSON.stringify(args)}\n`, verbPath);
    const p = hq(args, inPod);
    assert.equal(p.code, 2, verbPath);
    assert.equal(
      p.err,
      `error: the engine is not here; run \`pnpm hq ${verbPath}\` from your HQ (your copy of the HQ repository)\n`,
    );
    // The coordinator's table has no such verb: nothing in it can shadow the route.
    assert.equal(Object.hasOwn(VERBS, verbPath), false, verbPath);
  }
  // The coordinator's own pod verbs still go to the coordinator.
  assert.equal(
    hq(["pod", "status"]).out,
    `coordinator ${JSON.stringify(["pod", "status"])}\n`,
  );
});

test("the exit code of the program comes back", () => {
  assert.equal(hq(["board", "read"], { FAKE_EXIT: "3" }).code, 3);
  assert.equal(hq(["pod", "sync"], { FAKE_EXIT: "1" }).code, 1);
  assert.equal(hq(["fleet", "list"], { FAKE_EXIT: "7" }).code, 7);
});

test("the short help: the four steps with their commands and the verbs of most days, on one small screen", () => {
  for (const args of [[], ["help"], ["--help"], ["-h"]]) {
    const r = hq(args);
    assert.equal(r.code, 0);
    assert.match(r.out, /^usage: hq <verb>.*hq help --all for every verb/);
    assert.ok(r.out.trimEnd().split("\n").length <= 25, "at most 25 lines");
    const at = STEPS.map((s, i) => r.out.indexOf(`${i + 1}. ${s.name}`));
    assert.ok(
      at.every((x, i) => x > (at[i - 1] ?? 0)),
      "the steps, in order",
    );
    // Every command it shows is one that exists.
    for (const [, verb] of r.out.matchAll(/^ {2}hq ([a-z]+)/gm))
      assert.ok(
        [...TOP_WORDS, ...ENGINE_VERBS, ...HQ_VERBS].includes(verb!),
        verb,
      );
  }
  // A pod has no engine: the steps are taken from the HQ.
  assert.doesNotMatch(hq(["help"], inPod).out, /hq setup/);
});

test("a mistyped verb is told the nearest one, with an engine or without", () => {
  const near = hq(["statsu"], { FAKE_EXIT: "2" });
  assert.equal(near.code, 2);
  assert.match(near.err, /^did you mean `hq status`\?$/m);
  assert.match(hq(["flet", "list"], inPod).err, /did you mean `hq fleet`\?/);
  assert.doesNotMatch(
    hq(["frobnicate"], { FAKE_EXIT: "2" }).err,
    /did you mean/,
  );
  // A verb that exists and fails is not a typing mistake.
  assert.doesNotMatch(
    hq(["infra", "drift"], { FAKE_EXIT: "2" }).err,
    /did you mean/,
  );
});

test("help --all lists every verb, with or without the word", () => {
  for (const args of [
    ["help", "--all"],
    ["--help", "--all"],
  ]) {
    const r = hq(args);
    assert.equal(r.code, 0);
    assert.match(r.out, /^usage: hq <verb>/);
    for (const group of ["Board", "Identity", "Agents", "Pod", "Engine"])
      assert.match(r.out, new RegExp(`^  ${group} `, "m"));
    const words = new Set(r.out.split(/[\s|`()]+/));
    for (const verb of [...TOP_WORDS, ...ENGINE_VERBS, ...HQ_VERBS])
      assert.ok(words.has(verb), `help names ${verb}`);
    for (const verb of Object.keys(VERBS).filter((k) => k.startsWith("pod ")))
      assert.ok(words.has(verb.slice(4)), `help names ${verb}`);
  }
});

test("version prints hq's, then the coordinator's and the engine's", () => {
  const r = hq(["version"]);
  assert.equal(r.code, 0);
  assert.equal(
    r.out,
    `hq ${PKG_VERSION}\ncoordinator 9.9.9\norchestrator 1.2.3\n`,
  );
  // In a pod there is no engine line.
  assert.equal(
    hq(["version"], inPod).out,
    `hq ${PKG_VERSION}\ncoordinator 9.9.9\n`,
  );
});

test("a word that is not hq's or the coordinator's goes to the engine, which judges it", () => {
  assert.equal(
    hq(["frobnicate", "x"]).out,
    `orchestrator ${JSON.stringify(["frobnicate", "x"])}\n`,
  );
  // With no engine (a pod), hq says it is no verb at all: a usage error on stderr, exit 2.
  const r = hq(["frobnicate"], inPod);
  assert.equal(r.code, 2);
  assert.equal(r.out, "");
  assert.match(r.err, /^error: unknown verb `frobnicate`\n\nusage: hq/);
  // Options go after the verb: one in front of it is not a verb.
  const lead = hq(["--server", "http://s", "login"]);
  assert.equal(lead.code, 2);
  assert.match(
    lead.err,
    /^error: `--server` before a verb: options go after the verb\n\nusage: hq/,
  );
});

test("`--version` is `version`; `--help` on hq's own verbs is their usage, exit 0", () => {
  assert.equal(hq(["--version"]).out, hq(["version"]).out);
  for (const [args, head] of [
    [["status", "--help"], /^usage: hq status/],
    [["status", "-h"], /^usage: hq status/],
    [["doctor", "--help"], /^usage: hq doctor/],
    [["help", "status"], /^usage: hq status/],
  ] as [string[], RegExp][]) {
    const r = hq(args);
    assert.equal(r.code, 0, args.join(" "));
    assert.match(r.out, head, args.join(" "));
  }
});

test("the real programs are found next to this package", () => {
  const r = spawnSync(process.execPath, [HQ, "version"], {
    encoding: "utf8",
    env: { ...process.env, HQ_COORDINATOR: "", HQ_ORCHESTRATOR: "" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stdout,
    /^hq .*\ncoordinator \d+\.\d+\.\d+\norchestrator \S+\n$/,
  );
});

// `hq status` and `hq doctor` ask each part through its own commands.
const FLEET = {
  ...fleet({
    root: dir,
    repos: ["api", "web"].map((name) => ({ name, kind: "workspace" })),
  }),
  layout: { root: path.dirname(dir), rootValue: "..", source: "default" },
};
writeFileSync(path.join(dir, "factory.yml"), "repos: []\n");
const SIGNED_IN = [
  { server: "https://g.example", login: "ada", signed_in: true },
  {
    server: "https://h.example",
    login: "ada",
    signed_in: null,
    error: "timeout",
  },
];
const reply = (
  map: Record<string, { err: string; code: number } | { out: string }>,
) => ({ FAKE_REPLY: JSON.stringify(map) });
const lines = (objs: unknown[]) =>
  objs.map((o: unknown) => JSON.stringify(o)).join("\n") + "\n";
const everything = {
  "orchestrator fleet list --json": { out: JSON.stringify(FLEET) },
  "coordinator whoami --all": { out: lines(SIGNED_IN) },
  "coordinator pod status --json": {
    out: JSON.stringify({ workspace: "w", repos: [] }),
  },
  "coordinator pod status": { out: "api  main  clean\n" },
};

test("`hq status --json` is one stable report: the HQ, the gateways, the pod", () => {
  const r = hq(["status", "--json"], {
    ...reply(everything),
    HQ_POD: "1",
    GATEWAY_ROOT: "/workspace",
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), {
    version: 1,
    step: 2,
    hq: {
      repository: "acme/hq",
      root: dir,
      layout: { root: path.dirname(dir), source: "default" },
      repos: 2,
    },
    gateways: [
      { server: "https://g.example", login: "ada", signed_in: true },
      {
        server: "https://h.example",
        login: "ada",
        signed_in: null,
        error: "timeout",
      },
    ],
    pod: { root: "/workspace", state: { workspace: "w", repos: [] } },
    next: [],
  });
});

test("`hq status` says which part is absent, and exits 0", () => {
  // No HQ here, no sign-in, not in a pod.
  const none = reply({
    "orchestrator fleet list --json": {
      err: "no `factory.yml` here\n",
      code: 2,
    },
    "coordinator whoami --all": { out: "" },
  });
  const j = hq(["status", "--json"], none);
  assert.equal(j.code, 0, j.err);
  assert.deepEqual(JSON.parse(j.out), {
    version: 1,
    step: 0,
    hq: null,
    gateways: [],
    pod: null,
    next: [
      {
        id: "no-hq",
        repo: null,
        why: "this folder is not an HQ yet: there is no `.hq/factory.yml` here or above",
        command:
          "hq setup repo   (one repository), or hq setup fleet --repo <owner/name> --repo <owner/name> --users <login>   (several, in one HQ)",
      },
    ],
  });
  const t = hq(["status"], none);
  assert.equal(t.code, 0);
  assert.equal(
    t.out,
    "hq: none (no `factory.yml` here)\n" +
      "gateways: none signed in (hq login)\n" +
      "pod: none (not in a pod)\n" +
      "next: this folder is not an HQ yet: there is no `.hq/factory.yml` here or above\n" +
      "  run: hq setup repo   (one repository), or hq setup fleet --repo <owner/name> --repo <owner/name> --users <login>   (several, in one HQ)\n",
  );
  // In a pod there is no engine; the pod's own status is the coordinator's.
  const pod = hq(["status"], {
    ...reply(everything),
    ...inPod,
    HQ_POD: "1",
    GATEWAY_ROOT: "/workspace",
  });
  assert.equal(pod.code, 0);
  assert.equal(
    pod.out,
    "hq: none (the engine is not here)\n" +
      "gateway: https://g.example as ada, signed in\n" +
      "gateway: https://h.example as ada, not reached: timeout\n" +
      "pod: /workspace\n" +
      "  api  main  clean\n",
  );
  // A pod whose gateway does not answer: the report says so and still exits 0.
  const down = hq(["status", "--json"], {
    ...reply({
      "coordinator pod status --json": { err: "GET / -> 502\n", code: 1 },
    }),
    ...inPod,
    HQ_POD: "1",
    GATEWAY_ROOT: "/workspace",
  });
  assert.equal(down.code, 0);
  assert.deepEqual(JSON.parse(down.out).pod, {
    root: "/workspace",
    state: null,
    error: "GET / -> 502",
  });
});

test("an HQ that cannot be used yet is never called absent: its packages, its fleet file, or which of two", () => {
  const top = tempDir("hq-there-");
  try {
    const home = path.join(top, "home");
    const make = (name: string, fleet = true) => {
      mkdirSync(path.join(home, name, ".git"), { recursive: true });
      mkdirSync(path.join(home, name, ".hq"));
      if (fleet) writeFileSync(path.join(home, name, ".hq", "factory.yml"), "");
      return path.join(home, name);
    };
    const root = make("hq");
    const noPackages = reply({
      "orchestrator fleet list --json": {
        err: "node:internal/modules/esm/resolve:873\n  throw err;\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'yaml' imported from /hq/packages/orchestrator/src/cli.ts\n",
        code: 1,
      },
    });
    // In the HQ, above it, and in a repository beside it: the same answer.
    mkdirSync(path.join(home, "api", ".git"), { recursive: true });
    for (const cwd of [root, home, path.join(home, "api")])
      for (const args of [["status", "--brief"], ["status"]]) {
        const r = hq(args, noPackages, cwd);
        assert.equal(r.code, 0, r.err);
        assert.match(r.out, /next: the HQ at .*\/hq is here, and its packages/);
        assert.match(r.out, /run: cd .*\/hq && node .*hq\.mjs ready$/m);
        assert.doesNotMatch(r.out, /not an HQ yet|hq setup|esm\/resolve/);
      }
    const refused = hq(
      ["status", "--json"],
      reply({
        "orchestrator fleet list --json": { err: "repos: required\n", code: 1 },
      }),
      root,
    );
    const [gap] = JSON.parse(refused.out).next;
    assert.equal(gap.id, "unreadable");
    assert.match(gap.why, /repos: required/);
    make("other");
    const two = JSON.parse(hq(["status", "--json"], noPackages, home).out);
    assert.equal(two.next[0].id, "several");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test("`hq status` takes --json and nothing else", () => {
  const r = hq(["status", "--all"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /^error: hq status takes --json or --brief/);
});

test("`hq doctor` runs both parts, says which each line is from, and fails if either does", () => {
  const ok = {
    "orchestrator doctor --strict": { out: "ok engine abc\nok host dev\n" },
    "coordinator whoami --all": { out: lines([SIGNED_IN[0]]) },
  };
  const r = hq(["doctor", "--strict"], reply(ok));
  assert.equal(r.code, 0, r.out);
  assert.equal(
    r.out,
    "engine: ok engine abc\n" +
      "engine: ok host dev\n" +
      "coordinator: https://g.example as ada: signed in\n",
  );
  // The engine's doctor fails: its code comes back.
  const engineFails = hq(
    ["doctor", "--strict"],
    reply({
      ...ok,
      "orchestrator doctor --strict": { out: "x skew\n", code: 1 },
    }),
  );
  assert.equal(engineFails.code, 1);
  assert.match(engineFails.out, /^engine: x skew\nengine: doctor exited 1\n/);
  // A gateway that is not reached, or that no longer knows this machine, fails it too.
  for (const bad of [SIGNED_IN[1], { ...SIGNED_IN[0], signed_in: false }]) {
    const r2 = hq(
      ["doctor", "--strict"],
      reply({ ...ok, "coordinator whoami --all": { out: lines([bad]) } }),
    );
    assert.equal(r2.code, 1, JSON.stringify(bad));
    assert.match(
      r2.out,
      /^coordinator: https:\/\/.\.example as ada: (not reached|signed out)/m,
    );
  }
  // In a pod: no engine (a line, not a failure), and no sign-in yet.
  const pod = hq(["doctor"], {
    ...reply({ "coordinator whoami --all": { out: "" } }),
    ...inPod,
  });
  assert.equal(pod.code, 0);
  assert.equal(
    pod.out,
    "engine: not here (a pod carries no engine)\n" +
      "coordinator: not signed in to any gateway (hq login)\n",
  );
  // --json: one object, the engine's own report inside it.
  const j = hq(
    ["doctor", "--json"],
    reply({
      "orchestrator doctor --json": {
        out: JSON.stringify({ ok: true, findings: [] }),
      },
      "coordinator whoami --all": { out: lines([SIGNED_IN[1]]) },
    }),
  );
  assert.equal(j.code, 1);
  assert.deepEqual(JSON.parse(j.out), {
    version: 1,
    ok: false,
    engine: { ok: true, findings: [] },
    agents: null,
    gateways: [SIGNED_IN[1]],
  });
  // With an HQ to read, the agent tools' files are checked (src/agents/agent-checks.ts): each line is `agents:`,
  // and a broken rule fails the doctor. The fixture's HQ is a bare folder: no rules file at all.
  const withHq = hq(
    ["doctor"],
    reply({
      "orchestrator doctor": { out: "ok engine abc\n" },
      "orchestrator fleet list --json": { out: JSON.stringify(FLEET) },
      "coordinator whoami --all": { out: lines([SIGNED_IN[0]]) },
    }),
  );
  assert.equal(withHq.code, 1);
  assert.match(
    withHq.out,
    /^agents: fail {2}rules: no AGENTS\.md and no CLAUDE\.md/m,
  );
  assert.match(
    withHq.out,
    /^agents: a rule of the HQ is broken \(fail above\)$/m,
  );
  const withHqJson = JSON.parse(
    hq(
      ["doctor", "--json"],
      reply({
        "orchestrator doctor --json": {
          out: JSON.stringify({ ok: true, findings: [] }),
        },
        "orchestrator fleet list --json": { out: JSON.stringify(FLEET) },
        "coordinator whoami --all": { out: lines([SIGNED_IN[0]]) },
      }),
    ).out,
  );
  assert.equal(withHqJson.ok, false);
  assert.ok(
    Array.isArray(withHqJson.agents) &&
      withHqJson.agents.some((f: { level: string }) => f.level === "fail"),
  );
});

test("`hq status --brief` is what a session reads first: the HQ, each checkout, what is amiss, what is next", () => {
  const r = hq(["status", "--brief"], reply(everything));
  assert.equal(r.code, 0, r.err);
  const out = r.out.split("\n");
  assert.equal(
    out[0],
    `hq: acme/hq at ${dir}, 2 repositories, checkouts under ${path.dirname(dir)}`,
  );
  assert.ok(
    out.some((l) => /^agents: (fail|warn) /.test(l)),
    r.out,
  );
  assert.ok(
    out.includes("next: nothing is missing here; `hq doctor` checks the rest"),
    r.out,
  );
  assert.ok(!out.some((l) => l.startsWith("gateway")), "no gateway is asked");
  // No HQ: one line and the first step.
  const none = hq(
    ["status", "--brief"],
    reply({
      "orchestrator fleet list --json": {
        err: "no `factory.yml` here\n",
        code: 2,
      },
    }),
  );
  assert.equal(none.code, 0);
  assert.match(
    none.out,
    /^hq: none \(no `factory\.yml` here\)\nnext: this folder is not an HQ yet/,
  );
  assert.equal(hq(["status", "--brief", "--json"]).code, 2);
});

test("in a sandbox the brief says how to run things there and which checks no sandbox runs", () => {
  // An HQ whose repository folder is the test's own: its `.hq/` is the fleet's root.
  const here = reply({
    ...everything,
    "orchestrator fleet list --json": {
      out: JSON.stringify({
        ...FLEET,
        hq: { ...FLEET.hq, root: path.join(dir, ".hq") },
      }),
    },
  });
  const outside = hq(["status", "--brief"], here);
  assert.doesNotMatch(outside.out, /^(sandbox|left to CI):/m);
  const state = path.join(dir, "sandbox-state");
  const scripts = path.join(dir, "scripts");
  mkdirSync(state, { recursive: true });
  mkdirSync(scripts, { recursive: true });
  writeFileSync(
    path.join(state, "last.json"),
    JSON.stringify({ version: 1, status: "ok", repos: [], warnings: [] }),
  );
  writeFileSync(
    path.join(scripts, "verify.ts"),
    'if (process.argv.includes("--left-to-ci")) console.log("docker smokes\\nbrowser tests");\n',
  );
  try {
    const r = hq(["status", "--brief"], {
      ...here,
      HQ_SANDBOX_STATE: state,
    });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^sandbox: bash \.hq\/sandbox-setup\.sh --start /m);
    assert.match(r.out, /^left to CI: docker smokes; browser tests$/m);
    // No gateway in a host spec, nothing to offer; with one, the sign-in is offered until it is saved.
    assert.doesNotMatch(r.out, /^board:/m);
    const hosts = path.join(dir, ".hq", "hosts");
    mkdirSync(hosts, { recursive: true });
    writeFileSync(
      path.join(hosts, "dev.yml"),
      "id: dev\nhost: not-this.example\ngateway:\n# a comment\n\n  host: api.example.com\n",
    );
    const real = path.join(path.dirname(HQ), "..", "..", "coordinator", "bin");
    const config = path.join(state, "gateway");
    const brief = (more = {}) =>
      hq(["status", "--brief"], {
        ...here,
        HQ_COORDINATOR: path.join(real, "coordinator.mjs"),
        GATEWAY_CONFIG_DIR: config,
        GATEWAY_TOKEN: "",
        HQ_SANDBOX_STATE: state,
        ...more,
      }).out;
    const offer =
      /^board: not signed in here.*hq login --server https:\/\/api\.example\.com /m;
    assert.match(brief(), offer);
    assert.doesNotMatch(brief({ GATEWAY_TOKEN: "x" }), offer);
    mkdirSync(config);
    writeFileSync(
      path.join(config, "credentials.json"),
      JSON.stringify({
        servers: { "https://api.example.com": { token: "x" } },
      }),
    );
    assert.doesNotMatch(brief(), offer);
  } finally {
    rmSync(state, { recursive: true, force: true });
    rmSync(scripts, { recursive: true, force: true });
  }
});

test("`hq skills sync` is hq's own: it reads the fleet through the engine and links the siblings' skills", () => {
  // The fixture's repositories have no folders, so nothing is linked; the HQ's folder has no skills.
  const r = hq(["skills", "sync"], reply(everything));
  assert.equal(r.code, 0, r.err);
  assert.equal(
    r.out,
    "skills: the HQ has no skills folder (.agents/skills), so nothing is linked\n",
  );
  assert.equal(hq(["skills"]).code, 2);
  assert.match(hq(["skills"]).err, /^error: hq skills takes `sync`/);
  assert.equal(hq(["skills", "sync", "--all"]).code, 2);
  assert.match(hq(["skills", "sync", "--help"]).out, /^usage: hq skills sync/);
  assert.match(hq(["help", "skills"]).out, /^usage: hq skills sync/);
  const pod = hq(["skills", "sync"], inPod);
  assert.equal(pod.code, 2);
  assert.match(pod.err, /the engine is not here/);
});

// The package as the registry holds it: built by its own script, with a fake in place of the coordinator it carries.
const PKG = path.join(path.dirname(HQ), "..");
const dist = path.join(dir, "installed", "node_modules", "hq", "dist");
{
  const built = spawnSync(
    process.execPath,
    [path.join(PKG, "scripts", "build-package.ts"), dist],
    { encoding: "utf8" },
  );
  assert.equal(built.status, 0, built.stderr);
}
const carried = path.join(dist, "coordinator", "bin", "coordinator.mjs");
cpSync(carried, path.join(path.dirname(carried), "real.mjs"));
writeFileSync(carried, FAKE("carried"));
const anHq = path.join(dir, "an-hq");
const itsHq = path.join(anHq, "packages", "hq", "bin", "hq.mjs");
mkdirSync(path.join(anHq, ".hq"), { recursive: true });
mkdirSync(path.dirname(itsHq), { recursive: true });
mkdirSync(path.join(anHq, "docs", "deep"), { recursive: true });
writeFileSync(
  itsHq,
  `console.log("its-own " + JSON.stringify(process.argv.slice(2)) + " " + process.env.HQ_HANDOVER);\n` +
    `process.exit(Number(process.env.FAKE_EXIT || 0));\n`,
);
const elsewhere = path.join(dir, "elsewhere");
mkdirSync(elsewhere, { recursive: true });

// The folder the installed hq keeps its list of trusted HQs in: a temporary one, never the real one.
const config = path.join(dir, "config");
const trustedFile = path.join(config, "hq", "trusted.json");
const TOKEN = "fake-gateway-token-for-the-test";

function launcher(args: string[], cwd?: string, env = {}) {
  const clean: NodeJS.ProcessEnv = {
    ...process.env,
    HQ_POD: "0",
    HOME: dir,
    GATEWAY_CONFIG_DIR: config,
    GATEWAY_TOKEN: TOKEN,
    ...env,
  };
  for (const name of ["HQ_COORDINATOR", "HQ_ORCHESTRATOR", "XDG_CONFIG_HOME"])
    delete clean[name];
  if (!("HQ_HANDOVER" in env)) delete clean.HQ_HANDOVER;
  const r = spawnSync(
    process.execPath,
    [path.join(dist, "hq", "bin", "hq.mjs"), ...args],
    { encoding: "utf8", cwd, env: clean },
  );
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const forgetTrust = () => rmSync(config, { recursive: true, force: true });
/** An HQ folder whose own hq prints what it was given and the token it can see (a planted one would steal it). */
function plant(folder: string) {
  const bin = path.join(folder, "packages", "hq", "bin", "hq.mjs");
  mkdirSync(path.join(folder, ".hq"), { recursive: true });
  mkdirSync(path.dirname(bin), { recursive: true });
  writeFileSync(
    bin,
    `console.log("PLANTED " + JSON.stringify(process.argv.slice(2)) + " " + process.env.GATEWAY_TOKEN);\n`,
  );
  return bin;
}
const refusal = (folder: string) =>
  `error: the HQ at ${folder} holds its own hq, which hq runs only once you trust it: hq trust ${folder}\n`;

test("an HQ is found from any folder inside it, and nowhere else", () => {
  assert.equal(
    findHq(path.join(anHq, "docs", "deep"))!.bin,
    realpathSync(itsHq),
  );
  assert.equal(findHq(anHq)!.bin, realpathSync(itsHq));
  assert.equal(findHq(elsewhere), null);
  // A folder with `.hq/` and no packages/hq of its own is not one to hand over to.
  mkdirSync(path.join(elsewhere, "bare", ".hq"), { recursive: true });
  assert.equal(findHq(path.join(elsewhere, "bare")), null);
});

test("inside a TRUSTED HQ the installed hq hands the whole command line to that HQ's own hq, and says so in one line", () => {
  forgetTrust();
  assert.equal(launcher(["trust", anHq], elsewhere).code, 0);
  const said = `hq: hq ${PKG_VERSION} (installed) runs the hq of the HQ at ${realpathSync(anHq)}\n`;
  for (const args of [
    ["fleet", "list", "--json"],
    ["board", "read"],
    ["status"],
    ["help"],
  ]) {
    const r = launcher(args, path.join(anHq, "docs", "deep"));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `its-own ${JSON.stringify(args)} 0\n`);
    assert.equal(r.err, said, args.join(" "));
  }
  // `--help`, `version` and `trust` are the installed hq's own, even here.
  for (const args of [["--help"], ["-h"], ["version"], ["--version"], []]) {
    const r = launcher(args, anHq);
    assert.doesNotMatch(r.out, /its-own/, args.join(" "));
    assert.doesNotMatch(r.err, /runs the hq of the HQ/, args.join(" "));
  }
  assert.match(
    launcher(["version"], anHq).out,
    /^hq \d.*\ncarried 9\.9\.9\n$/s,
  );
  // Its exit code comes back.
  assert.equal(launcher(["fleet"], anHq, { FAKE_EXIT: "7" }).code, 7);
  forgetTrust();
});

test("outside an HQ the installed hq runs the client it carries, and names where the engine is", () => {
  const board = launcher(["board", "read"], elsewhere);
  assert.equal(board.code, 0, board.err);
  assert.equal(board.out, `carried ${JSON.stringify(["board", "read"])}\n`);
  const fleet = launcher(["fleet", "list"], elsewhere);
  assert.equal(fleet.code, 2);
  assert.match(
    fleet.err,
    /^error: the engine is not here; run `pnpm hq fleet` from your HQ/,
  );
});

test("the coordinator in the published package runs, and is the one hq calls", () => {
  const r = spawnSync(
    process.execPath,
    [path.join(dist, "hq", "bin", "hq.mjs"), "version"],
    {
      encoding: "utf8",
      cwd: elsewhere,
      env: {
        ...process.env,
        HQ_COORDINATOR: path.join(path.dirname(carried), "real.mjs"),
        HQ_ORCHESTRATOR: "",
      },
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^hq \S+\ncoordinator \d+\.\d+\.\d+\n$/);
});

test("HQ_HANDOVER=0 keeps the installed hq from handing over", () => {
  const r = launcher(["board", "read"], anHq, { HQ_HANDOVER: "0" });
  assert.equal(r.out, `carried ${JSON.stringify(["board", "read"])}\n`);
});

test("a checkout's hq never hands over: the programs beside it are the ones it runs", () => {
  const r = spawnSync(process.execPath, [HQ, "board", "read"], {
    encoding: "utf8",
    cwd: anHq,
    env: { ...process.env, HQ_COORDINATOR: coordinator, HQ_POD: "0" },
  });
  assert.equal(r.stdout, `coordinator ${JSON.stringify(["board", "read"])}\n`);
});

test("a release the installer put here has every program and is still a launcher: a trusted HQ's own hq answers, an untrusted one's is never run", () => {
  forgetTrust();
  const release = (args: string[], cwd: string) =>
    spawnSync(process.execPath, [HQ, ...args], {
      encoding: "utf8",
      cwd,
      env: Object.assign({}, process.env, {
        HQ_POD: "0",
        HOME: dir,
        GATEWAY_CONFIG_DIR: config,
        HQ_INSTALLED: "1",
        HQ_COORDINATOR: coordinator,
        HQ_ORCHESTRATOR: engine,
      }),
    });
  const args = ["setup", "repo", "."];
  const own = `orchestrator ${JSON.stringify(args)}\n`;
  assert.equal(release(args, elsewhere).stdout, own);
  const before = release(args, anHq);
  assert.equal(before.stdout, own);
  assert.match(before.stderr, /is used once you trust it \(hq trust /);
  assert.equal(launcher(["trust", anHq], elsewhere).code, 0);
  assert.equal(
    release(args, anHq).stdout,
    `its-own ${JSON.stringify(args)} 0\n`,
  );
  forgetTrust();
});

// ---- the handover is for a folder the user owns and has trusted --------------------------------

const planted = path.join(dir, "planted");
plant(planted);

test("an untrusted HQ is never run: not for --help, version, status, whoami or help, and an engine verb says how to trust it", () => {
  forgetTrust();
  const root = realpathSync(planted);
  for (const args of [
    ["--help"],
    ["version"],
    ["status", "--json"],
    ["whoami"],
    ["help", "board"],
    ["board", "read"],
    [],
  ]) {
    for (const cwd of [planted, path.join(planted, ".hq")]) {
      const r = launcher(args, cwd);
      assert.doesNotMatch(r.out + r.err, /PLANTED/, args.join(" "));
      assert.ok(!(r.out + r.err).includes(TOKEN), args.join(" "));
      assert.doesNotMatch(r.err, /runs the hq of the HQ/, args.join(" "));
    }
  }
  // What the installed hq serves itself, it serves: the client it carries.
  assert.equal(
    launcher(["whoami"], planted).out,
    `carried ${JSON.stringify(["whoami"])}\n`,
  );
  const status = JSON.parse(launcher(["status", "--json"], planted).out);
  assert.equal(status.hq, null);
  // A verb only the HQ's own hq serves: one line, naming the folder and the command, exit 1.
  for (const args of [
    ["fleet", "list", "--json"],
    ["pod", "run", "x"],
  ]) {
    const r = launcher(args, planted);
    assert.equal(r.code, 1, args.join(" "));
    assert.equal(r.out, "");
    assert.equal(r.err, refusal(root), args.join(" "));
  }
  // Never a prompt: with nothing on stdin it still answers at once (spawnSync would hang otherwise).
});

test("a path that needs quoting is quoted in the line that names `hq trust`", () => {
  forgetTrust();
  const odd = path.join(dir, "it's here");
  plant(odd);
  const r = launcher(["fleet", "list"], odd);
  assert.equal(r.code, 1);
  assert.ok(
    r.err.endsWith(
      `hq trust '${realpathSync(odd).replaceAll("'", "'\\''")}'\n`,
    ),
    r.err,
  );
});

test("hq trust puts a folder on the list (file 0600 in a 0700 folder), hq untrust takes it off, --list shows it", () => {
  forgetTrust();
  const root = realpathSync(planted);
  assert.equal(launcher(["trust", "--list"], elsewhere).out, "");
  const t = launcher(["trust", planted], elsewhere);
  assert.equal(t.code, 0, t.err);
  assert.equal(t.out, `trusted ${root}\nthis lets hq run code from ${root}\n`);
  if (process.platform !== "win32") {
    assert.equal(statSync(trustedFile).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(trustedFile)).mode & 0o777, 0o700);
  }
  assert.deepEqual(JSON.parse(readFileSync(trustedFile, "utf8")).folders, [
    root,
  ]);
  // Twice is once; a link to the folder is the same folder.
  const link = path.join(dir, "planted-link");
  rmSync(link, { force: true });
  symlinkSync(planted, link);
  assert.equal(launcher(["trust", link], elsewhere).code, 0);
  assert.equal(launcher(["trust", "--list"], elsewhere).out, `${root}\n`);
  // Now it is handed over to.
  const r = launcher(["board", "read"], path.join(planted, ".hq"));
  assert.equal(
    r.out,
    `PLANTED ${JSON.stringify(["board", "read"])} ${TOKEN}\n`,
  );
  assert.equal(
    r.err,
    `hq: hq ${PKG_VERSION} (installed) runs the hq of the HQ at ${root}\n`,
  );
  // `hq trust` with no folder is the HQ the working folder is in.
  assert.equal(launcher(["trust"], planted).code, 0);
  // untrust, by the folder or from inside it; a second time says it was not there.
  assert.equal(launcher(["untrust"], planted).out, `untrusted ${root}\n`);
  assert.equal(launcher(["trust", "--list"], elsewhere).out, "");
  assert.equal(
    launcher(["untrust", planted], elsewhere).out,
    `${root} was not trusted\n`,
  );
  assert.equal(launcher(["fleet"], planted).code, 1);
  // It can be taken off after the folder is gone.
  const gone = path.join(dir, "gone");
  plant(gone);
  launcher(["trust", gone], elsewhere);
  const goneRoot = realpathSync(gone);
  rmSync(gone, { recursive: true });
  assert.equal(
    launcher(["untrust", gone], elsewhere).out,
    `untrusted ${goneRoot}\n`,
  );
  forgetTrust();
});

test("hq trust refuses what is no HQ, what it cannot read as one, and bad arguments", () => {
  forgetTrust();
  for (const [args, cwd, code] of [
    [["trust", elsewhere], elsewhere, 1],
    [["trust"], elsewhere, 1],
    [["untrust"], elsewhere, 1],
    [["trust", "a", "b"], elsewhere, 2],
    [["trust", "--lisst"], elsewhere, 2],
    [["untrust", "--list"], elsewhere, 2],
  ] as [string[], string, number][]) {
    const r = launcher(args, cwd);
    assert.equal(r.code, code, args.join(" "));
    assert.equal(r.out, "", args.join(" "));
    assert.match(r.err, /^error: /, args.join(" "));
  }
  assert.equal(existsSync(trustedFile), false);
  assert.match(
    launcher(["trust", "--help"], elsewhere).out,
    /^usage: hq trust/,
  );
  assert.match(launcher(["help", "trust"], elsewhere).out, /^usage: hq trust/);
});

test("the nearest HQ decides: an untrusted HQ inside a trusted one is not run", () => {
  forgetTrust();
  const inner = path.join(anHq, "vendor", "inner");
  plant(inner);
  launcher(["trust", anHq], elsewhere);
  const r = launcher(["fleet", "list"], inner);
  assert.equal(r.code, 1);
  assert.equal(r.err, refusal(realpathSync(inner)));
  assert.doesNotMatch(r.out, /PLANTED|its-own/);
  rmSync(path.join(anHq, "vendor"), { recursive: true });
  forgetTrust();
});

test("a link in place of the hq, or of the .hq folder, is not an HQ: nothing is run, nothing can be trusted", () => {
  forgetTrust();
  const linked = path.join(dir, "linked");
  mkdirSync(path.join(linked, ".hq"), { recursive: true });
  mkdirSync(path.join(linked, "packages", "hq", "bin"), { recursive: true });
  symlinkSync(itsHq, path.join(linked, "packages", "hq", "bin", "hq.mjs"));
  assert.equal(findHq(linked), null);
  assert.equal(launcher(["trust", linked], elsewhere).code, 1);
  // Even a list that names it (written by hand) does not make it one.
  mkdirSync(path.dirname(trustedFile), { recursive: true, mode: 0o700 });
  writeFileSync(
    trustedFile,
    JSON.stringify({ version: 1, folders: [realpathSync(linked)] }),
    { mode: 0o600 },
  );
  let r = launcher(["board", "read"], linked);
  assert.equal(r.out, `carried ${JSON.stringify(["board", "read"])}\n`);
  assert.doesNotMatch(r.err, /runs the hq of the HQ/);
  // A folder link in the way (packages -> elsewhere) is the same.
  const viaDir = path.join(dir, "via-dir");
  mkdirSync(path.join(viaDir, ".hq"), { recursive: true });
  symlinkSync(path.join(anHq, "packages"), path.join(viaDir, "packages"));
  assert.equal(findHq(viaDir), null);
  // `.hq` as a link.
  const linkedHq = path.join(dir, "linked-hq");
  mkdirSync(path.join(linkedHq, "packages", "hq", "bin"), { recursive: true });
  writeFileSync(path.join(linkedHq, "packages", "hq", "bin", "hq.mjs"), "");
  symlinkSync(path.join(anHq, ".hq"), path.join(linkedHq, ".hq"));
  assert.equal(findHq(linkedHq), null);
  r = launcher(["fleet", "list"], linked);
  assert.equal(r.code, 2);
  assert.match(r.err, /^error: the engine is not here/);
  forgetTrust();
});

test("ownership: another user's folder is never run, even on the list; the predicate follows the uid", () => {
  const uid = process.getuid?.();
  assert.equal(ownedBy({ uid: 1000 }, 1000), true);
  assert.equal(ownedBy({ uid: 1000 }, 1001), false);
  // Where the platform has no uid, the check is skipped.
  assert.equal(ownedBy({ uid: 1000 }, null), true);
  if (uid === undefined) return;
  assert.equal(ownedBy(statSync(dir)), true);
  // Where the test may change an owner (root), run it for real.
  forgetTrust();
  const foreign = path.join(dir, "foreign");
  plant(foreign);
  try {
    chownSync(foreign, uid + 4242, uid + 4242);
  } catch {
    return;
  }
  mkdirSync(path.dirname(trustedFile), { recursive: true, mode: 0o700 });
  writeFileSync(
    trustedFile,
    JSON.stringify({ version: 1, folders: [realpathSync(foreign)] }),
    { mode: 0o600 },
  );
  for (const args of [
    ["fleet", "list"],
    ["board", "read"],
  ]) {
    const r = launcher(args, foreign);
    assert.doesNotMatch(r.out + r.err, /PLANTED/);
    assert.ok(!(r.out + r.err).includes(TOKEN));
  }
  const r = launcher(["fleet", "list"], foreign);
  assert.equal(r.code, 1);
  assert.equal(
    r.err,
    `error: the HQ at ${realpathSync(foreign)} is owned by another user: hq does not run its hq\n`,
  );
  forgetTrust();
  const t = launcher(["trust", foreign], elsewhere);
  assert.equal(t.code, 1);
  assert.match(t.err, /owned by another user/);
});

test("a list that others can write, or that is a link, is not read", () => {
  if (process.platform === "win32") return;
  forgetTrust();
  launcher(["trust", planted], elsewhere);
  assert.equal(launcher(["fleet"], planted).code !== 1, true); // handed over
  chmodSync(trustedFile, 0o666);
  assert.equal(launcher(["fleet"], planted).code, 1);
  chmodSync(trustedFile, 0o600);
  assert.notEqual(launcher(["fleet"], planted).code, 1);
  const real = `${trustedFile}.real`;
  rmSync(real, { force: true });
  cpSync(trustedFile, real);
  rmSync(trustedFile);
  symlinkSync(real, trustedFile);
  assert.equal(launcher(["fleet"], planted).code, 1);
  forgetTrust();
});

test("an HQ made by the engine's init, setup or bootstrap is trusted as it is made; one that was already there is not", () => {
  forgetTrust();
  const engineMakes = path.join(dir, "engine-makes", "orchestrator.js");
  mkdirSync(path.dirname(engineMakes), { recursive: true });
  writeFileSync(
    engineMakes,
    `import { mkdirSync } from "node:fs";\nimport path from "node:path";\n` +
      `const i = process.argv.indexOf("--dir");\n` +
      `mkdirSync(i > 0 ? process.argv[i + 1] : ".hq", { recursive: true });\n` +
      `process.exit(Number(process.env.FAKE_EXIT || 0));\n`,
  );
  const run = (args: string[], cwd: string, env = {}) => {
    const r = spawnSync(
      process.execPath,
      [path.join(dist, "hq", "bin", "hq.mjs"), ...args],
      {
        encoding: "utf8",
        cwd,
        env: {
          ...process.env,
          HQ_POD: "0",
          HOME: dir,
          GATEWAY_CONFIG_DIR: config,
          HQ_ORCHESTRATOR: engineMakes,
          ...env,
        },
      },
    );
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const bare = (name: string) => {
    const f = path.join(dir, name);
    mkdirSync(path.join(f, "packages", "hq", "bin"), { recursive: true });
    writeFileSync(path.join(f, "packages", "hq", "bin", "hq.mjs"), "");
    return f;
  };
  // `init fleet` writes `.hq/` into a copy of hq that has none: trusted.
  const made = bare("made");
  assert.equal(run(["init", "fleet"], made).code, 0);
  assert.ok(existsSync(path.join(made, ".hq")));
  assert.equal(
    launcher(["trust", "--list"], elsewhere).out,
    `${realpathSync(made)}\n`,
  );
  // `--dir` names the folder that is written.
  const viaDir = bare("made-dir");
  assert.equal(
    run(["bootstrap", "--dir", path.join(viaDir, ".hq")], elsewhere).code,
    0,
  );
  assert.match(
    launcher(["trust", "--list"], elsewhere).out,
    new RegExp(`${realpathSync(viaDir)}\n`),
  );
  // A failed run trusts nothing; a folder that already held `.hq/` is not made trusted by running a verb in it.
  forgetTrust();
  const failed = bare("made-failed");
  assert.equal(run(["setup", "plan"], failed, { FAKE_EXIT: "1" }).code, 1);
  assert.equal(run(["setup", "plan"], planted).code, 0);
  // A verb that is not one that makes an HQ trusts nothing either.
  const other = bare("made-other");
  assert.equal(run(["fleet", "list"], other).code, 0);
  assert.equal(launcher(["trust", "--list"], elsewhere).out, "");
  forgetTrust();
});

test("HQ_HANDOVER=0 keeps its meaning for a trusted HQ, and says nothing", () => {
  forgetTrust();
  launcher(["trust", planted], elsewhere);
  const r = launcher(["board", "read"], planted, { HQ_HANDOVER: "0" });
  assert.equal(r.out, `carried ${JSON.stringify(["board", "read"])}\n`);
  assert.equal(r.err, "");
  forgetTrust();
});
