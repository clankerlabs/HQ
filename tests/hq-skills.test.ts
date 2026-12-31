import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { tempDir } from "@clankerlabs/common/testing";
import { ROOT, read } from "./helpers/repository.ts";
import {
  checkHq,
  loadHqSet,
} from "../packages/orchestrator/src/standard/hq.ts";
import { STANDARDS_DIR } from "../packages/orchestrator/src/standard/load.ts";
import { run, type Io } from "../packages/orchestrator/src/cli.ts";
import {
  FLEET_DIR,
  FLEET_FILE,
} from "../packages/orchestrator/src/fleet/fleet-file.ts";

/**
 * This repository holds an HQ (its `.hq/` folder holds the fleet file) and is the one source of the default
 * skills every other HQ is given (`.agents/skills`, `packages/orchestrator/standards/hq/`). The
 * defaults are two (`setup`, `write-skill`); the other skills are this repository's own, kept out of
 * the public copy, and the checks that need the whole set (the owner table, the scripts) run only
 * where it is.
 *
 * - its `.hq/` passes the rule it ships (`hq-skills`), except for the findings about its own
 *   rules files and skills (the exemptions in `orchestrator.config.ts`);
 * - every script a skill ships parses, and the ones that decide something are EXECUTED on
 *   small fixtures;
 * - the default skills, the worker rules and the HQ templates name nobody: the names are
 *   read from `replica.json` and the fleet file, never written here.
 */
const set = loadHqSet();
const SKILLS = path.join(ROOT, set.skills.dir);
/** Every skill on disk: the defaults, and in this repository the ones it keeps for itself. */
const SKILL_NAMES = fs
  .readdirSync(SKILLS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
/** The owner table belongs to the whole set, so it marks the copy that holds it. */
const FULL = fs.existsSync(path.join(SKILLS, "owners.json"));
const itFull = FULL ? it : it.skip;
const describeFull = FULL ? describe : describe.skip;
const tmp = () => tempDir("hq-skills-");

function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? filesUnder(path.join(dir, e.name))
        : [path.join(dir, e.name)],
    );
}

const node = (args: string[], opts: { cwd?: string; env?: object } = {}) =>
  spawnSync(process.execPath, args, {
    encoding: "utf8",
    cwd: opts.cwd ?? ROOT,
    env: { ...process.env, ...opts.env },
  });

describe("this repository holds an HQ", () => {
  // This repository is the SOURCE of the default skills, not a user of them: its own agent
  // context is the one minimal rules file (a comparison of three sets of agent text found no run
  // that opened a skill), so the HQ's rules file and skills folder, and the line in its own rules
  // file that names them, are exempted in orchestrator.config.ts, each with a reason. The public
  // copy holds no HQ of its own (an adopter's is made by `init fleet`) and exempts nothing.
  const HQ = path.join(ROOT, FLEET_DIR);
  const hasHq = fs.existsSync(path.join(HQ, FLEET_FILE));
  const itHq = hasHq ? it : it.skip;

  itHq(
    "`.hq/` passes hq-skills, bar what orchestrator.config.ts exempts with a reason",
    () => {
      const exempt = ["AGENTS.md", ".agents/skills", "CLAUDE.md"];
      const findings = checkHq({ dir: HQ });
      assert.deepEqual(
        findings.filter((f) => !exempt.includes(f.path)),
        [],
      );
      // A copy of a default skill inside this `.hq/` would be a second copy: there is one, at the root.
      assert.equal(fs.existsSync(path.join(HQ, set.skills.dir)), false);
    },
  );

  it("holds every default skill", () => {
    for (const name of set.skills.defaults)
      assert.deepEqual(
        [name, fs.existsSync(path.join(SKILLS, name, set.skills.file))],
        [name, true],
      );
  });

  itFull("the owner table names a skill for every command it lists", () => {
    // Who explains which command (`owners.json`). That each command a skill cites is a real
    // one, shown by its owner alone, is checked where the whole CLI is known.
    const owners = JSON.parse(read(`${set.skills.dir}/owners.json`)) as {
      hq: Record<string, string>;
    };
    // One table, for the one command: the parts' own names have none.
    assert.deepEqual(Object.keys(owners).sort(), ["comment", "hq"]);
    const all = Object.entries(owners.hq);
    assert.ok(all.length > 20);
    for (const [command, skill] of all)
      assert.deepEqual([command, SKILL_NAMES.includes(skill)], [command, true]);
  });
});

describeFull("the scripts the skills ship", () => {
  const scripts = filesUnder(SKILLS).filter((f) =>
    f.includes(`${path.sep}scripts${path.sep}`),
  );

  it("there are some, each named by its own skill's steps", () => {
    assert.ok(scripts.length >= 2);
    for (const f of scripts) {
      const skillDir = path.dirname(path.dirname(f));
      const rel = path.relative(ROOT, f).split(path.sep).join("/");
      assert.deepEqual(
        [
          rel,
          fs
            .readFileSync(path.join(skillDir, set.skills.file), "utf8")
            .includes(rel),
        ],
        [rel, true],
      );
    }
  });

  for (const rel of scripts.map((f) => path.relative(ROOT, f)))
    it(`${rel} parses`, () => {
      const r = node(["--check", rel]);
      assert.deepEqual([r.status, r.stderr], [0, ""]);
    });

  describe("verify.mjs, executed with a stand-in package manager", () => {
    const script = path.join(SKILLS, "verify", "scripts", "verify.mjs");

    /** A repository whose scripts are run by `fakepm`, which records what it was asked and fails where told. */
    function repo(pkg: object, failing: string[] = []) {
      const dir = tmp();
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      const log = path.join(dir, "calls.log");
      fs.writeFileSync(
        path.join(bin, "fakepm"),
        `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + " @" + process.cwd() + "\\n");
process.exit(${JSON.stringify(failing)}.includes(process.argv[3]) ? 7 : 0);
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
      fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
      const run = (args: string[] = [], cwd = dir) =>
        node([script, ...args], {
          cwd,
          env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` },
        });
      const calls = () =>
        fs.existsSync(log)
          ? fs
              .readFileSync(log, "utf8")
              .trim()
              .split("\n")
              .map((l) => l.split(" @")[0])
          : [];
      return { dir, run, calls, log };
    }
    const scriptsOf = (...names: string[]) =>
      Object.fromEntries(names.map((n) => [n, "true"]));

    it("runs lint, knip, the type check and the tests in that order, with the package manager the file names", () => {
      const r = repo({
        packageManager: "fakepm@1.0.0",
        scripts: scriptsOf("test", "build", "knip", "check:types", "lint"),
      });
      const out = r.run();
      assert.equal(out.status, 0);
      assert.deepEqual(r.calls(), [
        "run lint",
        "run knip",
        "run check:types",
        "run test",
      ]);
    });

    it("a `verify` script is the whole check; `typecheck` stands in for `check:types`", () => {
      const withVerify = repo({
        packageManager: "fakepm@1.0.0",
        scripts: scriptsOf("verify", "lint", "test"),
      });
      assert.equal(withVerify.run().status, 0);
      assert.deepEqual(withVerify.calls(), ["run verify"]);
      const other = repo({
        packageManager: "fakepm@1.0.0",
        scripts: scriptsOf("typecheck", "test"),
      });
      assert.equal(other.run().status, 0);
      assert.deepEqual(other.calls(), ["run typecheck", "run test"]);
    });

    it("stops at the first failure and exits with that command's code", () => {
      const r = repo(
        {
          packageManager: "fakepm@1.0.0",
          scripts: scriptsOf("lint", "check:types", "test"),
        },
        ["check:types"],
      );
      const out = r.run();
      assert.equal(out.status, 7);
      assert.deepEqual(r.calls(), ["run lint", "run check:types"]);
      assert.ok(
        out.stderr.includes("FAILED at fakepm run check:types"),
        out.stderr,
      );
    });

    it("--list prints what would run and runs nothing; pnpm is the default", () => {
      const r = repo({ scripts: scriptsOf("lint", "test") });
      const out = r.run(["--list"]);
      assert.equal(out.status, 0);
      assert.deepEqual(out.stdout.trim().split("\n"), [
        "pnpm run lint",
        "pnpm run test",
      ]);
      assert.deepEqual(r.calls(), []);
    });

    it("finds the nearest package.json from a folder below it, and from --dir", () => {
      const r = repo({
        packageManager: "fakepm@1.0.0",
        scripts: scriptsOf("test"),
      });
      assert.equal(r.run([], path.join(r.dir, "src", "deep")).status, 0);
      assert.equal(
        r.run(["--dir", path.join(r.dir, "src")], os.tmpdir()).status,
        0,
      );
      assert.deepEqual(fs.readFileSync(r.log, "utf8").trim().split("\n"), [
        `run test @${fs.realpathSync(r.dir)}`,
        `run test @${fs.realpathSync(r.dir)}`,
      ]);
    });

    it("a repository with none of the scripts is not reported as verified", () => {
      const r = repo({ scripts: scriptsOf("build") });
      const out = r.run();
      assert.equal(out.status, 2);
      assert.ok(out.stderr.includes("nothing was checked"), out.stderr);
    });
  });

  describe("ci-audit.mjs, with nothing run", () => {
    const script = path.join(SKILLS, "diagnose-ci", "scripts", "ci-audit.mjs");

    it("--print fills in the repository from the folder's remote and passes the audit's flags through", () => {
      const dir = tmp();
      spawnSync("git", ["init", "-q"], { cwd: dir });
      spawnSync(
        "git",
        ["remote", "add", "origin", "git@example.test:acme/api.git"],
        { cwd: dir },
      );
      const out = node([script, "--dir", dir, "--print", "--runs", "20"], {
        env: { GITHUB_REPOSITORY: "" },
      });
      assert.deepEqual(
        [out.status, out.stdout.trim()],
        [0, "pnpm hq ci audit --runs 20 --repo acme/api"],
      );
      const given = node(
        [script, "--dir", dir, "--print", "--repo", "acme/web", "--json"],
        { env: { GITHUB_REPOSITORY: "" } },
      );
      assert.equal(
        given.stdout.trim(),
        "pnpm hq ci audit --repo acme/web --json",
      );
    });

    it("without a token it stops before the engine is started, and names no value", () => {
      const out = node([script, "--repo", "acme/api"], {
        env: { GITHUB_TOKEN: "", GITHUB_REPOSITORY: "" },
      });
      assert.equal(out.status, 2);
      assert.ok(out.stderr.includes("GITHUB_TOKEN is not set"), out.stderr);
    });
  });
});

describe("the HQ is named nowhere", () => {
  /** The names this replica and its fleet go by: read, never written here. */
  function ours(): string[] {
    const names = new Set<string>();
    const repository = (slug: string) =>
      slug.split("/").forEach((p) => names.add(p));
    const d = JSON.parse(read("replica.json")) as Record<string, unknown>;
    const engine = String(d.engineRepository);
    names.add(engine);
    repository(engine);
    // `registry/namespace`: the namespace is ours, the registry is not.
    String(d.imageNamespace)
      .split("/")
      .slice(1)
      .forEach((p) => names.add(p));
    for (const key of ["docsUrl", "schemaBase", "defaultApiOrigin"]) {
      const url = new URL(String(d[key]));
      // A page kept on a code host lives under the repository's path there: the host is not ours.
      if (url.pathname.toLowerCase().includes(engine.toLowerCase())) continue;
      names.add(url.hostname);
      names.add(url.hostname.split(".").slice(-2).join("."));
    }
    const fleetFile = path.join(ROOT, FLEET_DIR, FLEET_FILE);
    if (fs.existsSync(fleetFile)) {
      const fleet = parseYaml(fs.readFileSync(fleetFile, "utf8")) as {
        repos?: { url?: string }[];
      };
      for (const r of fleet.repos ?? []) {
        const m = /([^/:]+)\/([^/]+?)(?:\.git)?$/.exec(r.url ?? "");
        if (m) repository(`${m[1]}/${m[2]}`);
      }
    }
    return [...names].filter((n) => n.length > 2);
  }

  const SCANNED = [
    ...SKILL_NAMES.flatMap((n) => filesUnder(path.join(SKILLS, n))),
    ...(FULL ? [path.join(SKILLS, "owners.json")] : []),
    ...set.managed.map((m) => path.join(ROOT, m.path)),
    ...filesUnder(path.join(STANDARDS_DIR, "hq")),
    // What the public copy carries in place of this repository's own rules: its template here, the
    // root file there (the copy has no replicas folder).
    path.join(
      ROOT,
      fs.existsSync(path.join(ROOT, "replicas", "hq", "public", "AGENTS.md"))
        ? path.join("replicas", "hq", "public", "AGENTS.md")
        : "AGENTS.md",
    ),
  ];
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The fleet file's own name is taken out of a line before the line is read.
  const matchers = ours().map(
    (n) => new RegExp(`(?<![A-Za-z0-9])${escape(n)}(?![A-Za-z0-9])`, "i"),
  );
  const named = (line: string) => {
    const rest = line.split(FLEET_FILE).join("");
    return matchers.find((re) => re.test(rest))?.exec(rest)?.[0];
  };

  it("the names are read from the replica and the fleet, and the guard can see one", () => {
    assert.ok(ours().length > 1);
    const [first] = ours();
    assert.notEqual(named(`see ${first} for more`), undefined);
    assert.equal(named(`cd ../${first} && ls`), first);
    assert.equal(named(`edit ${FLEET_FILE}, then validate`), undefined);
  });

  it("no default skill, worker rule, owner table or HQ template carries one", () => {
    assert.ok(SCANNED.length > (FULL ? 15 : 5));
    const hits: string[] = [];
    for (const file of SCANNED) {
      const text = fs.readFileSync(file, "utf8");
      text.split("\n").forEach((line, i) => {
        const hit = named(line);
        if (hit) hits.push(`${path.relative(ROOT, file)}:${i + 1}: ${hit}`);
      });
    }
    assert.deepEqual(hits, []);
  });
});

describe("the default skills stand alone", () => {
  // The public copy ships the defaults and none of this repository's other skills, so a default
  // skill, the worker rules and the HQ templates never send the reader to one of those.
  const others = SKILL_NAMES.filter((n) => !set.skills.defaults.includes(n));
  const namesSkill = (text: string, name: string) =>
    new RegExp(
      `\\.agents/skills/${name}\\b|\`${name}\` skill|skill \`${name}\`|--skill ${name}\\b|the ${name} skill`,
    ).test(text);

  it("name no skill the copy does not ship", () => {
    const files = [
      ...set.skills.defaults.flatMap((n) => filesUnder(path.join(SKILLS, n))),
      ...set.managed.map((m) => path.join(ROOT, m.path)),
      ...filesUnder(path.join(STANDARDS_DIR, "hq")),
      path.join(ROOT, "packages/orchestrator/templates/repo/AGENTS.md.tpl"),
    ];
    const hits = files.flatMap((file) =>
      others
        .filter((n) => namesSkill(fs.readFileSync(file, "utf8"), n))
        .map((n) => `${path.relative(ROOT, file)}: ${n}`),
    );
    assert.deepEqual(hits, []);
  });

  it("the guard can see one", () => {
    assert.equal(namesSkill("use the `example` skill", "example"), true);
    assert.equal(
      namesSkill("see .agents/skills/example/scripts/x", "example"),
      true,
    );
    assert.equal(namesSkill("an example skillet", "example"), false);
  });
});

/**
 * The commands the skills show are the CLI's own. A skill that drifts from the CLI is an agent
 * that fails on step four, so every `hq …` line in a shell block of a skill is a verb `hq` has
 * (`packages/hq/src/commands/help.ts`), and, for the part `hq` passes it to, a verb (and flags) that part
 * has: the engine's `help` text, or the coordinator's verb table (`packages/coordinator/src/commands/table.ts`).
 * No skill shows the parts' own command names, and every verb of the engine that is not an internal
 * one, and `hq status` and `hq doctor`, has exactly one skill that explains it.
 */
describe("the commands the skills show are the CLI's own", () => {
  const help = (() => {
    const out: string[] = [];
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      env: {} as NodeJS.ProcessEnv,
    };
    void run(["help"], io);
    return out.join("\n");
  })();
  /**
   * hq's own verbs and the engine's (`help.ts`), and the coordinator's verb table (`table.ts`):
   * read from the modules themselves (plain ESM, so a child node loads them).
   */
  const HQ = (() => {
    const r = node([
      "--input-type=module",
      "-e",
      `import * as h from ${JSON.stringify(
        `file://${path.join(ROOT, "packages/hq/src/commands/help.ts")}`,
      )};\n` +
        `import * as v from ${JSON.stringify(
          `file://${path.join(ROOT, "packages/coordinator/src/commands/table.ts")}`,
        )};\n` +
        "console.log(JSON.stringify({ engine: h.ENGINE_VERBS, paths: h.ENGINE_PATHS, own: h.HQ_VERBS, top: v.TOP_WORDS, verbs: Object.fromEntries(Object.entries(v.VERBS).map(([k, e]) => [k, { options: Object.keys(e.options), passthrough: !!e.passthrough }])) }));",
    ]);
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout) as {
      engine: string[];
      /** The engine's verbs under a coordinator word (`pod run`), which hq routes to the engine. */
      paths: string[];
      own: string[];
      top: string[];
      verbs: Record<string, { options: string[]; passthrough: boolean }>;
    };
  })();
  /** The coordinator's verb a command line names: the longest run of its leading words that is one. */
  const coordinatorVerb = (line: string) => {
    const words = line.split(/\s+/);
    let found = "";
    for (let i = 1; i <= words.length; i++) {
      const p = words.slice(0, i).join(" ");
      if (HQ.verbs[p]) found = p;
    }
    return found;
  };
  const owners = (
    FULL ? JSON.parse(read(`${set.skills.dir}/owners.json`)) : { hq: {} }
  ) as { hq: Record<string, string> };

  // A verb the skills name before the CLI has it (a change of its own). It is
  // checked the day the usage text names it: nothing here fails when it does.
  const ARRIVING: string[] = [];
  const ARRIVING_FLAGS: string[] = [];

  /** `<tool> …` lines of the shell blocks, with the skill they are in. */
  function commands(tool: "hq" | "orchestrator" | "coordinator") {
    const found: { skill: string; line: string }[] = [];
    for (const name of SKILL_NAMES) {
      const text = fs.readFileSync(
        path.join(SKILLS, name, set.skills.file),
        "utf8",
      );
      for (const block of text.matchAll(/```(?:sh|bash|shell)\n([\s\S]*?)```/g))
        for (const raw of block[1]!.split("\n")) {
          const m = new RegExp(`^\\s*(?:\\$ )?(?:pnpm )?${tool} (.+)$`).exec(
            raw,
          );
          if (m) found.push({ skill: name, line: m[1]!.trim() });
        }
    }
    return found;
  }
  // The verbs the engine's usage text names, `a b|c` read as `a b` and `a c`: [first word, second word?].
  const usageVerbs = new Set<string>();
  for (const m of help.matchAll(
    /^ {2,10}([a-z][a-z-]*)(?: ([a-z][a-z-]*(?:\|[a-z][a-z-]*)*))?(?=[ \n])/gm,
  )) {
    usageVerbs.add(m[1]!);
    for (const second of (m[2] ?? "").split("|").filter(Boolean))
      usageVerbs.add(`${m[1]} ${second}`);
  }
  /** The verb a command line starts with: its words up to the first flag, argument or file. */
  const verbOf = (line: string) => {
    const verb: string[] = [];
    for (const w of line.replace(/\[[^\]]*\]/g, "").split(/\s+/)) {
      if (w.startsWith("-") || w.startsWith("<") || w.startsWith("./")) break;
      if (w.endsWith(".yml") || w.endsWith(".ts") || w.includes("/")) break;
      verb.push(w);
      if (verb.length === 2) break;
    }
    return verb;
  };
  /** The skill that owns a command: the most specific key (a verb, or a verb and one flag) it matches. */
  const ownerOf = (line: string) => {
    const words = line.split(/\s+/);
    const keys = Object.keys(owners.hq)
      .filter((k) => {
        const [verb, ...flags] = k.split(" --");
        return (
          (line === verb || line.startsWith(`${verb} `)) &&
          flags.every((f) => words.includes(`--${f}`))
        );
      })
      .sort((a, b) => b.length - a.length);
    return keys[0] ? owners.hq[keys[0]] : undefined;
  };
  /** Why `hq <line>` is not a command hq and its part have, or null when it is. */
  const refusal = (line: string): string | null => {
    const [first, second] = verbOf(line);
    if (!first) return "no verb";
    // What follows a bare `--` is the wrapped command's own (`fleet exec -- git status --short`).
    const flags = line.split(/\s--(?:\s|$)/)[0]!.match(/--[a-z][a-z-]*/g) ?? [];
    // The engine's verbs, and `doctor`, whose options are the engine doctor's.
    if (
      HQ.engine.includes(first) ||
      first === "doctor" ||
      HQ.paths.includes(`${first} ${second}`)
    ) {
      const name = verbOf(line).join(" ");
      // An arriving verb is checked whole the day the usage text names it.
      if (ARRIVING.includes(name) && !usageVerbs.has(name)) return null;
      if (!usageVerbs.has(name)) return `the engine has no \`${name}\``;
      const unknown = flags.filter(
        (f) => !ARRIVING_FLAGS.includes(f) && !help.includes(f),
      );
      return unknown.length ? `the engine has no ${unknown.join(" ")}` : null;
    }
    if (first === "status")
      return flags.every((f) => f === "--json" || f === "--brief")
        ? null
        : "status takes --json or --brief";
    if (HQ.own.includes(first)) return null;
    // A verb of the coordinator's table, with the options its row takes. `board` past its own
    // verbs hands the rest to the board's CLI, which has its own words.
    if (HQ.top.includes(first)) {
      const verb = coordinatorVerb(line);
      if (!verb)
        return `the coordinator has no \`${[first, second].filter(Boolean).join(" ")}\``;
      const words = line.split(/\s+/);
      const next = words[verb.split(" ").length];
      // A word that opens a longer verb of the table (`board task …`) must finish it.
      if (
        next &&
        Object.keys(HQ.verbs).some((k) => k.startsWith(`${verb} ${next} `))
      )
        return `the coordinator has no \`${verb} ${next}\``;
      if (HQ.verbs[verb]!.passthrough) return null;
      const unknown = flags.filter(
        (f) => !HQ.verbs[verb]!.options.includes(f.slice(2)),
      );
      return unknown.length ? `hq ${verb} takes no ${unknown.join(" ")}` : null;
    }
    return `hq has no \`${first}\``;
  };

  const shown = commands("hq");
  const old = [...commands("orchestrator"), ...commands("coordinator")];

  it("finds the commands, and the verbs of hq and its parts", () => {
    assert.ok(shown.length > (FULL ? 30 : 5));
    const toCoordinator = shown.filter((c) =>
      HQ.top.includes(verbOf(c.line)[0] ?? ""),
    );
    if (FULL) assert.ok(toCoordinator.length > 5);
    assert.equal(usageVerbs.has("host converge"), true);
    assert.equal(usageVerbs.has("container purge"), true);
    assert.ok(HQ.engine.includes("fleet"));
    assert.deepEqual(
      ["board", "pod", "login"].filter((x) => !HQ.top.includes(x)),
      [],
    );
    assert.ok(HQ.verbs["pod sync"]!.options.includes("once"));
    assert.deepEqual(
      ["status", "doctor"].filter((x) => !HQ.own.includes(x)),
      [],
    );
  });

  it("the check refuses what hq or its part does not have (break) and passes what it has (fix)", () => {
    for (const bad of [
      "frobnicate",
      "fleet frobnicate",
      "fleet list --frobnicate",
      "pod frobnicate",
      "pod",
      "sync --once",
      "pod status --once",
      "token --name ci",
      "board task frobnicate",
      "status --all",
      "pod run --frobnicate -- pnpm test",
    ])
      assert.deepEqual(
        { bad, refused: refusal(bad) !== null },
        {
          bad,
          refused: true,
        },
      );
    for (const ok of [
      "fleet list --json",
      "doctor --dir .",
      "pod sync --once",
      "board list --all",
      "board post dev hello",
      "token create --name ci",
      "agent clear --name pod",
      "login",
      "status --json",
      "version",
      "pod run --host h --user u --plan --json",
      "pod runs --json",
    ])
      assert.deepEqual({ ok, refusal: refusal(ok) }, { ok, refusal: null });
  });

  it("no skill shows the parts' own commands: the command is hq", () => {
    assert.deepEqual(
      old.map((c) => `${c.skill}: ${c.line}`),
      [],
    );
  });

  for (const [skill, line] of shown.map((c) => [c.skill, c.line]))
    it(`${skill}: hq ${line}`, () => {
      assert.deepEqual(
        { line, refusal: refusal(line!) },
        { line, refusal: null },
      );
    });

  itFull(
    "every verb the usage text names has an owning skill, which exists",
    () => {
      // Verbs the owner of a host meets, never a journey: they are in the maintainer skills.
      const INTERNAL = new Set(["resources destroy", "tailnet cleanup"]);
      const missing = [
        ...[...usageVerbs].filter(
          (v) =>
            v.includes(" ") &&
            !INTERNAL.has(v) &&
            /^(ci|container|doctor|fleet|host|infra|init|plan|repo|secrets|setup|standard|validate) /.test(
              v,
            ),
        ),
        // hq's own reports of both parts.
        "status",
        "doctor",
      ].filter(
        (v) =>
          !ownerOf(v) &&
          // a verb with sub-verbs the table names one by one (`infra secrets check`, …)
          !Object.keys(owners.hq).some((k) => k.startsWith(`${v} `)),
      );
      assert.deepEqual(missing, []);
      for (const skill of Object.values(owners.hq))
        assert.ok(SKILL_NAMES.includes(skill));
    },
  );

  itFull("every command a skill shows has an owner", () => {
    // The owner explains it; another skill that shows it names the owner (read in review).
    const unowned = shown
      .filter((c) => !ownerOf(c.line))
      .map((c) => `${c.skill}: hq ${c.line}`);
    assert.deepEqual(unowned, []);
  });
});
