// hq routes and does nothing else: each verb reaches the program that owns it with the same
// arguments, and its exit code comes back. The programs here are fakes that print what they got.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_PATHS, ENGINE_VERBS, HQ_VERBS, localHq } from "../src/hq.mjs";
import { TOP_WORDS, VERBS } from "../../coordinator/src/verbs.mjs";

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
const FAKE = (name) =>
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

const dir = mkdtempSync(path.join(tmpdir(), "hq-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const coordinator = path.join(dir, "coordinator", "bin", "coordinator.mjs");
const engine = path.join(dir, "orchestrator", "bin", "orchestrator.js");
mkdirSync(path.dirname(coordinator), { recursive: true });
mkdirSync(path.dirname(engine), { recursive: true });
writeFileSync(coordinator, FAKE("coordinator"));
writeFileSync(engine, FAKE("orchestrator"));
// The engine's release is its ENGINE_VERSION constant; its package.json version is never bumped.
mkdirSync(path.join(dir, "orchestrator", "src"), { recursive: true });
writeFileSync(
  path.join(dir, "orchestrator", "src", "engine-range.ts"),
  'export const ENGINE_VERSION = "1.2.3";\n',
);
writeFileSync(
  path.join(dir, "orchestrator", "package.json"),
  JSON.stringify({ version: "0.0.0" }),
);

function hq(args, env = {}) {
  const r = spawnSync(process.execPath, [HQ, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      HQ_COORDINATOR: coordinator,
      HQ_ORCHESTRATOR: engine,
      HQ_POD: "0",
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
  ]) {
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

test("help lists every verb, with or without the word", () => {
  for (const args of [[], ["help"], ["--help"], ["-h"]]) {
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
  ]) {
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
  version: 1,
  hq: { repository: "acme/hq", entry: "acme/hq", root: dir },
  layout: { root: path.dirname(dir), rootValue: "..", source: "default" },
  agents: null,
  repos: [{ name: "api" }, { name: "web" }],
  discover: 0,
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
const reply = (map) => ({ FAKE_REPLY: JSON.stringify(map) });
const lines = (objs) => objs.map((o) => JSON.stringify(o)).join("\n") + "\n";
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
    hq: null,
    gateways: [],
    pod: null,
  });
  const t = hq(["status"], none);
  assert.equal(t.code, 0);
  assert.equal(
    t.out,
    "hq: none (no `factory.yml` here)\n" +
      "gateways: none signed in (hq login)\n" +
      "pod: none (not in a pod)\n",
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

test("`hq status` takes --json and nothing else", () => {
  const r = hq(["status", "--all"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /^error: hq status takes --json only/);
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
    gateways: [SIGNED_IN[1]],
  });
});

// The package installed on its own (the registry, a tarball) is a launcher: a copy of this package
// with nothing beside it, the client it carries in dist/coordinator, and an HQ to stand in.
const PKG = path.join(path.dirname(HQ), "..");
const installed = path.join(dir, "installed", "node_modules", "hq");
for (const entry of ["bin", "src", "package.json"])
  cpSync(path.join(PKG, entry), path.join(installed, entry), {
    recursive: true,
  });
const carried = path.join(
  installed,
  "dist",
  "coordinator",
  "bin",
  "coordinator.mjs",
);
mkdirSync(path.dirname(carried), { recursive: true });
writeFileSync(carried, FAKE("carried"));
// The client's verb table travels with it (scripts/vendor-coordinator.mjs copies src/ whole).
mkdirSync(path.join(installed, "dist", "coordinator", "src"), {
  recursive: true,
});
cpSync(
  path.join(PKG, "..", "coordinator", "src", "verbs.mjs"),
  path.join(installed, "dist", "coordinator", "src", "verbs.mjs"),
);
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

function launcher(args, cwd, env = {}) {
  const clean = { ...process.env, HQ_POD: "0", ...env };
  for (const name of ["HQ_COORDINATOR", "HQ_ORCHESTRATOR"]) delete clean[name];
  if (!("HQ_HANDOVER" in env)) delete clean.HQ_HANDOVER;
  const r = spawnSync(
    process.execPath,
    [path.join(installed, "bin", "hq.mjs"), ...args],
    { encoding: "utf8", cwd, env: clean },
  );
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("an HQ is found from any folder inside it, and nowhere else", () => {
  assert.equal(localHq(path.join(anHq, "docs", "deep")), itsHq);
  assert.equal(localHq(anHq), itsHq);
  assert.equal(localHq(elsewhere), null);
  // A folder with `.hq/` and no packages/hq of its own is not one to hand over to.
  mkdirSync(path.join(elsewhere, "bare", ".hq"), { recursive: true });
  assert.equal(localHq(path.join(elsewhere, "bare")), null);
});

test("inside an HQ the installed hq hands the whole command line to that HQ's own hq, and says so in one line", () => {
  const said = `hq: hq ${PKG_VERSION} (installed) runs the hq of the HQ at ${realpathSync(anHq)}\n`;
  for (const args of [
    ["fleet", "list", "--json"],
    ["board", "read"],
    ["status"],
    ["help"],
    ["version"],
  ]) {
    const r = launcher(args, path.join(anHq, "docs", "deep"));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `its-own ${JSON.stringify(args)} 0\n`);
    assert.equal(r.err, said, args.join(" "));
  }
  // Its exit code comes back.
  assert.equal(launcher(["fleet"], anHq, { FAKE_EXIT: "7" }).code, 7);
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
