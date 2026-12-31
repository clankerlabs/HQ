import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { ROOT } from "./helpers/repository.ts";

/**
 * Structural invariants over `.github/workflows`, asserted against the YAML.
 *
 * Each rule guards against a control REPORTING GREEN WHILE ENFORCING NOTHING:
 * a passing gate and an absent gate look the same, which makes every other
 * assurance in CI untrustworthy. The failures it rules out: a preflight that
 * pipes its verdict into `tee`, so every `sys.exit(1)` exits 0; a job that
 * runs a tool it never installed while `|| echo "{}"` swallows the "command
 * not found"; several workflows mutating one stack with no shared mutex; and
 * a workflow without the least-privilege floor the others declare.
 *
 * The rules apply to every workflow in the tree, so a new reusable workflow
 * (`orchestrator-deploy.yml`, the release workflow) is born under them rather
 * than retrofitted.
 *
 * Only the root `.github` is scanned: it is the one that runs.
 */

const DIR = path.join(ROOT, ".github", "workflows");
const FILES = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
  .sort();

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  shell?: string;
  env?: Record<string, unknown>;
};
type Job = {
  steps?: Step[];
  env?: Record<string, unknown>;
  permissions?: unknown;
  "timeout-minutes"?: number;
};

/** The top-level keys these rules read; `yaml.parse` returns `any`, this is the shape it must satisfy. */
type Workflow = {
  jobs?: Record<string, Job>;
  permissions?: string | Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  env?: Record<string, unknown>;
};

const parsed = new Map<string, Workflow>();
const raw = new Map<string, string>();
for (const f of FILES) {
  const text = fs.readFileSync(path.join(DIR, f), "utf8");
  raw.set(f, text);
  parsed.set(f, yaml.parse(text) as Workflow);
}

function jobs(f: string): [string, Job][] {
  return Object.entries((parsed.get(f)?.jobs ?? {}) as Record<string, Job>);
}

it("finds workflows to scan, so the suite cannot be vacuous", () => {
  // Zero files would pass every `expect([]).toEqual([])` below forever. The
  // The floor is ONE: a count of this tree's own workflows would be a fact
  // about the tree, not a property of the rules.
  assert.ok(FILES.length >= 1);
});

it("the scan is of the ROOT .github, never the vendored subtree", () => {
  // A symlink from .github into a vendored tree would make every rule here
  // assert someone else's workflows and none of ours.
  assert.equal(
    fs.lstatSync(path.join(ROOT, ".github")).isSymbolicLink(),
    false,
  );
  assert.equal(fs.lstatSync(DIR).isSymbolicLink(), false);
  assert.equal(
    fs.realpathSync(DIR).startsWith(path.join(ROOT, "vendor")),
    false,
  );
});

describe("least privilege is the floor, everywhere", () => {
  // `permissions: contents: read` on EVERY workflow. A job that
  // genuinely needs more (a release pushing a GHCR package) elevates at the
  // JOB, where the reader can see exactly which steps hold the token.
  it("every workflow declares top-level `permissions` with `contents: read`", () => {
    const bad: string[] = [];
    for (const f of FILES) {
      const p = parsed.get(f)?.permissions;
      if (!p || typeof p !== "object" || p.contents !== "read") {
        bad.push(`${f}: permissions=${JSON.stringify(p)}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it("no workflow grants write at the top level, and none takes write-all", () => {
    const bad: string[] = [];
    for (const f of FILES) {
      const p = parsed.get(f)?.permissions;
      if (p === "write-all") bad.push(`${f}: write-all`);
      if (p && typeof p === "object") {
        for (const [scope, level] of Object.entries(p)) {
          if (level === "write") bad.push(`${f}: top-level ${scope}: write`);
        }
      }
      for (const [name, job] of jobs(f)) {
        if (job.permissions === "write-all")
          bad.push(`${f} :: ${name}: write-all`);
      }
    }
    assert.deepEqual(bad, []);
  });
});

describe("every workflow holds a mutex", () => {
  // Two runs of one workflow against one host, one Pulumi stack or one Pages
  // project race, and the loser leaves a checkpoint describing neither world.
  // The rule is universal, so a new workflow (`orchestrator-deploy.yml`
  // included) cannot ship without a mutex.
  it("declares a top-level concurrency group", () => {
    const missing = FILES.filter((f) => {
      const c = parsed.get(f)?.concurrency;
      return !c || typeof c !== "object" || !c.group;
    });
    assert.deepEqual(missing, []);
  });

  it("a workflow that runs pulumi never cancels in progress", () => {
    // Cancelling mid-`pulumi up` is the failure the mutex prevents, not a
    // way of resolving it.
    const bad: string[] = [];
    for (const f of FILES) {
      if (!/\bpulumi\s+[a-z]/.test(raw.get(f)!)) continue;
      const touchesState = jobs(f).some(([, job]) =>
        (job.steps ?? []).some((s) =>
          /(^|\s|\$\()pulumi\s+(up|destroy|refresh|import|stack\s+(rm|import|delete))\b/m.test(
            s.run ?? "",
          ),
        ),
      );
      if (!touchesState) continue;
      if (parsed.get(f)?.concurrency?.["cancel-in-progress"] !== false)
        bad.push(f);
    }
    assert.deepEqual(bad, []);
  });

  it("no workflow runs `pulumi cancel`", () => {
    // It "resolved" a race by destroying the other run's transaction.
    const bad = FILES.filter((f) => /^\s*pulumi cancel/m.test(raw.get(f)!));
    assert.deepEqual(bad, []);
  });
});

describe("a step that pipes its verdict must not swallow the verdict", () => {
  // `bash -e {0}` (the runner's implicit shell) has no pipefail, so
  // `python3 … | tee` reports tee's 0 and a refusal on the left of the pipe
  // vanishes. `shell: bash` is `bash --noprofile --norc -eo pipefail {0}`.
  it("every piped step sets a pipefail-bearing shell", () => {
    const bad: string[] = [];
    for (const f of FILES) {
      for (const [jobName, job] of jobs(f)) {
        for (const step of job.steps ?? []) {
          const body = step.run;
          if (!body || !body.includes("|")) continue;
          // NARROW ON PURPOSE. Most pipes are `echo "$JSON" | python3 -c …`,
          // whose LHS cannot meaningfully fail; the DEFECT is a pipe whose
          // left-hand side renders a VERDICT (calls exit 1) into `tee`.
          const decides = /sys\.exit\(1\)|(^|\n)\s*exit 1\b/.test(body);
          const pipesAVerdict = /\|\s*tee\b/.test(body) && decides;
          if (!pipesAVerdict) continue;
          const safe =
            step.shell === "bash" ||
            /set\s+-[a-z]*o\s+pipefail|set\s+-o\s+pipefail/.test(body);
          if (!safe)
            bad.push(`${f} :: ${jobName} :: ${step.name ?? "(unnamed)"}`);
        }
      }
    }
    assert.deepEqual(bad, []);
  });
});

describe("a job that runs pulumi must be able to run pulumi", () => {
  const PULUMI_CALL = /(^|\s|\$\()pulumi\s+[a-z]/m;

  it("installs the CLI and carries a token wherever it invokes pulumi", () => {
    const missingInstall: string[] = [];
    const missingToken: string[] = [];
    for (const f of FILES) {
      for (const [jobName, job] of jobs(f)) {
        const steps = job.steps ?? [];
        const invokes = steps.filter((s) => s.run && PULUMI_CALL.test(s.run));
        if (invokes.length === 0) continue;
        const jobText = JSON.stringify(job);
        // A composite action (`.github/actions/setup-orchestrator`) may
        // install it on the job's behalf -- from this checkout
        // (`./.github/actions/…`) or from the clankerlabs/HQ checkout the
        // reusable workflow makes beside the caller's tree
        // (`./.factory/.github/actions/…`). Either way it is a LOCAL path
        // under the workspace, and tests/workflow-tool-pinning.test.ts scans
        // the composite itself for the pin.
        const installs =
          jobText.includes("get.pulumi.com") ||
          steps.some((s) =>
            /^\.\/(.+\/)?\.github\/actions\//.test(s.uses ?? ""),
          );
        if (!installs) missingInstall.push(`${f} :: ${jobName}`);
        // A `pulumi version` smoke needs no token; anything that opens a
        // stack does. The token may sit on the job, the step, or workflow env.
        const opensStack = invokes.some((s) =>
          /pulumi\s+(up|preview|destroy|refresh|stack|config|state|import|login|whoami|env)\b/.test(
            s.run!,
          ),
        );
        if (!opensStack) continue;
        const wfEnv = JSON.stringify(parsed.get(f)?.env ?? {});
        const hasToken =
          jobText.includes("PULUMI_ACCESS_TOKEN") ||
          wfEnv.includes("PULUMI_ACCESS_TOKEN") ||
          // s3 state + passphrase is the BYOC alternative.
          jobText.includes("PULUMI_CONFIG_PASSPHRASE") ||
          wfEnv.includes("PULUMI_CONFIG_PASSPHRASE");
        if (!hasToken) missingToken.push(`${f} :: ${jobName}`);
      }
    }
    assert.deepEqual(
      { missingInstall, missingToken },
      {
        missingInstall: [],
        missingToken: [],
      },
    );
  });

  it("never swallows a pulumi read into an empty object", () => {
    // `|| echo "{}"` on a credential read is what turned a missing CLI into a
    // silently-skipped smoke suite. Reads that feed CREDENTIALS must
    // be loud.
    const bad: string[] = [];
    for (const f of FILES) {
      if (
        /pulumi\s+(config|stack output)[^\n]*\|\|\s*echo\s+["']?\{\}/.test(
          raw.get(f)!,
        )
      ) {
        bad.push(f);
      }
    }
    assert.deepEqual(bad, []);
  });
});

describe("destructive jobs are bounded in time", () => {
  // GitHub's default is SIX HOURS, which is how long a job can sit holding a
  // decrypted provider key while a host is half-torn-down.
  const DESTRUCTIVE = /destroy|teardown|purge|reset|empty-r2|delete/i;

  it("a job that destroys something declares timeout-minutes", () => {
    const bad: string[] = [];
    for (const f of FILES) {
      for (const [name, job] of jobs(f)) {
        const text = JSON.stringify(job);
        if (!DESTRUCTIVE.test(name) && !DESTRUCTIVE.test(text)) continue;
        if (!job["timeout-minutes"]) bad.push(`${f} :: ${name}`);
      }
    }
    assert.deepEqual(bad, []);
  });
});

describe("no `pulumi up` runs without the DNS gate in front of it", () => {
  // An apply with no gate, run with `--skip-preview`, computes no plan to
  // inspect, and that is how an apex DNS deletion reaches production. The
  // engine runs the gate before every HOST `up`/`converge` from inside the
  // Automation API program; this rule covers the OTHER path — a workflow
  // calling the CLI directly — so that it cannot bypass the gate the engine
  // enforces.
  const GATE = "assert-no-dns-deletions";

  /** One shell command from `lines[i]`, following `\` continuations. */
  function commandAt(lines: string[], i: number): string {
    const out = [lines[i]!];
    while (
      out[out.length - 1]!.trimEnd().endsWith("\\") &&
      i + 1 < lines.length
    ) {
      out.push(lines[++i]!);
    }
    return out.join("\n");
  }

  function commands(body: string, verb: RegExp): string[] {
    const lines = body.split("\n");
    const found: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (verb.test(lines[i]!)) found.push(commandAt(lines, i));
    }
    return found;
  }

  const applySteps: { where: string; body: string }[] = [];
  for (const f of FILES) {
    for (const [jobName, job] of jobs(f)) {
      for (const step of job.steps ?? []) {
        const body = step.run;
        if (!body) continue;
        if (commands(body, /^\s*pulumi up\b/).length === 0) continue;
        applySteps.push({
          where: `${f} :: ${jobName} :: ${step.name ?? "(unnamed)"}`,
          body,
        });
      }
    }
  }

  it("every step invoking `pulumi up` also invokes the gate", () => {
    // No apply count is pinned here: ZERO CLI applies is the
    // intended state (the engine owns `up`), so a count would only ever be a
    // regression alarm for something this repo does not want.
    const ungated = applySteps
      .filter((s) => !s.body.includes(GATE))
      .map((s) => s.where);
    assert.deepEqual(ungated, []);
  });

  it("a targeted apply is gated by an equally targeted preview", () => {
    // An untargeted preview plans a DIFFERENT thing than a targeted apply, so
    // it would gate the wrong plan — green while the real apply deletes.
    const mismatched: string[] = [];
    for (const { where, body } of applySteps) {
      const count = (cmds: string[]) =>
        cmds.reduce((n, c) => n + (c.match(/--target /g) ?? []).length, 0);
      const upT = count(commands(body, /^\s*pulumi up\b/));
      const pvT = count(
        commands(body, /^\s*pulumi preview\b/).filter((c) =>
          c.includes("--json"),
        ),
      );
      if (upT !== pvT) mismatched.push(`${where} (up=${upT}, preview=${pvT})`);
    }
    assert.deepEqual(mismatched, []);
  });

  it("the gate is never piped — its exit code is the whole contract", () => {
    for (const f of FILES) {
      for (const line of raw.get(f)!.split("\n")) {
        if (!line.includes(GATE)) continue;
        assert.doesNotMatch(line, /\|\s*(tee|head|tail)/);
      }
    }
  });
});

describe("every `run:` block parses as bash (bash -n)", () => {
  // A quoting slip inside an inline `node -e '…'` (an apostrophe in a
  // comment) passes review and fails only on the runner.
  // `bash -n` catches every unbalanced quote and heredoc before a push.
  // Composite actions' steps included: they run the same way.
  const actionFiles: string[] = [];
  const actionsDir = path.join(ROOT, ".github", "actions");
  if (fs.existsSync(actionsDir))
    for (const d of fs.readdirSync(actionsDir)) {
      const p = path.join(actionsDir, d, "action.yml");
      if (fs.existsSync(p)) actionFiles.push(p);
    }
  const blocks: { where: string; run: string }[] = [];
  for (const f of FILES) {
    const wf = parsed.get(f)!;
    for (const [jn, job] of Object.entries(wf.jobs ?? {}))
      for (const [i, s] of (job.steps ?? []).entries())
        if (s.run && (s.shell ?? "bash").startsWith("bash"))
          blocks.push({
            where: `${f} → ${jn}[${i}] ${s.name ?? ""}`,
            run: s.run,
          });
  }
  for (const p of actionFiles) {
    const doc = yaml.parse(fs.readFileSync(p, "utf8")) as {
      runs?: { steps?: Step[] };
    };
    for (const [i, s] of (doc.runs?.steps ?? []).entries())
      if (s.run && (s.shell ?? "bash").startsWith("bash"))
        blocks.push({
          where: `${path.relative(ROOT, p)} → [${i}] ${s.name ?? ""}`,
          run: s.run,
        });
  }

  it("is not vacuous", () => {
    assert.ok(blocks.length > 20);
  });

  for (const [where, run] of blocks.map((b) => [b.where, b.run]))
    it(`${where}`, () => {
      const r = spawnSync("bash", ["-n"], { input: run, encoding: "utf8" });
      assert.deepEqual(
        { status: r.status, stderr: r.stderr },
        {
          status: 0,
          stderr: "",
        },
      );
    });
});

describe("the reusable workflow's infra actions stay inside the same bounds", () => {
  // `infra-deploy` and `infra-remove` apply and delete a repository's own
  // environments from the same job as the host verbs, so the floor (bounded
  // time, a queued never-cancelled mutex, no write permission) is asserted
  // for that file by name: a later split into a second job must carry it too.
  const f = "orchestrator-deploy.yml";

  it("every job of orchestrator-deploy.yml is time-bounded and the mutex never cancels", () => {
    assert.ok(jobs(f).length >= 1);
    for (const [, job] of jobs(f))
      assert.equal(typeof job["timeout-minutes"], "number");
    assert.equal(parsed.get(f)?.concurrency?.["cancel-in-progress"], false);
    assert.ok(
      String(parsed.get(f)?.concurrency?.group).includes(
        "format('infra:{0}:{1}', github.repository, inputs.stage)",
      ),
    );
  });

  it("holds no write permission anywhere, at the workflow or at a job", () => {
    assert.deepEqual(parsed.get(f)?.permissions, {
      contents: "read",
      packages: "read",
    });
    for (const [, job] of jobs(f)) assert.equal(job.permissions, undefined);
  });
});
