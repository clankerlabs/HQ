import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { LOCAL_USES } from "./helpers/local-uses";

/** The engine checkout's `repository:` in the reusable workflows: the repository the workflow was loaded from, or the explicit input. */
const ENGINE_CHECKOUT =
  "${{ inputs.orchestrator_repository || job.workflow_repository }}";

/**
 * Every `uses:` in `.github/` is pinned to a 40-character commit SHA: the
 * reusable workflow `orchestrator-deploy.yml`, the `setup-orchestrator` composite,
 * and -- because the rule is only worth having if it is universal -- every
 * other workflow and composite action in this tree.
 *
 * WHY. `orchestrator-deploy.yml` and `setup-orchestrator` run on an ADOPTER's runner
 * with the adopter's cloud credentials in the environment (docs/byoc.md,
 * crossing #1). Every action they pull in runs with that same environment.
 * A `@v4` is a mutable pointer: whoever can move the tag ships code into the
 * adopter's run, silently. A SHA is content-addressed -- the bytes that run
 * are the bytes that were reviewed -- and the `# vX.Y.Z` comment beside it
 * is what a reviewer reads to know which release the SHA is. docs/quickstart.md
 * asks adopters to hold US to the same standard: pin
 * `clankerlabs/HQ/.github/workflows/orchestrator-deploy.yml@<sha>`.
 *
 * Exempt: local references (`./…`). They name a directory in the checkout
 * the job already trusts -- `./.github/actions/setup-orchestrator` in this
 * repo's own CI, `./.factory/.github/actions/setup-orchestrator` in the reusable
 * workflow (the clankerlabs/HQ checkout at `orchestrator_ref`), and
 * `./.github/workflows/orchestrator-deploy.yml` in orchestrator-pod.yml, and the
 * two scheduled checks in drift.yml and previews.yml -- so there is no
 * second pointer to pin; the checkout's ref IS the pin.
 *
 * `@v1` -- the float release.yml moves (docs/releasing.md) -- is what the
 * DOGFOOD path resolves by default (`orchestrator_ref: v1` in orchestrator-deploy.yml,
 * overridden to the dispatched commit by orchestrator-pod.yml) and what the
 * quickstart shows as the one-line first try. It is deliberately NOT a
 * `uses:` target anywhere in this tree: a workflow here that pulled itself
 * in by float would be one edit away from running whatever `v1` points at,
 * and this test would have nothing to say about it.
 */
const ROOT = path.resolve(__dirname, "..");
const GITHUB = path.join(ROOT, ".github");
const WORKFLOWS = path.join(GITHUB, "workflows");
const ACTIONS = path.join(GITHUB, "actions");

const SHA_PINNED = /^[^@\s]+@[0-9a-f]{40}$/;

function actionFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...actionFiles(p));
    else if (entry.name === "action.yml" || entry.name === "action.yaml")
      out.push(p);
  }
  return out;
}

const FILES = [
  ...fs
    .readdirSync(WORKFLOWS)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .map((f) => path.join(WORKFLOWS, f)),
  ...actionFiles(ACTIONS),
].sort();

const rel = (p: string) => path.relative(ROOT, p);

type Step = { uses?: string };
type Doc = {
  runs?: { using?: string; steps?: Step[] };
  jobs?: Record<string, { uses?: string; steps?: Step[] }>;
};

/** Every `uses:` in a workflow (job-level reusable workflows AND steps) or a composite action. */
function usesIn(file: string): string[] {
  const doc = yaml.parse(fs.readFileSync(file, "utf8")) as Doc;
  const out: string[] = [];
  for (const s of doc.runs?.steps ?? []) if (s.uses) out.push(s.uses);
  for (const job of Object.values(doc.jobs ?? {})) {
    if (job.uses) out.push(job.uses);
    for (const s of job.steps ?? []) if (s.uses) out.push(s.uses);
  }
  return out;
}

describe("every `uses:` under .github is a 40-character SHA, or a local path", () => {
  it("scans the reusable workflow, the composite, and everything beside them", () => {
    const names = FILES.map(rel);
    expect(names).toContain(
      path.join(".github", "workflows", "orchestrator-deploy.yml"),
    );
    expect(names).toContain(
      path.join(".github", "actions", "setup-orchestrator", "action.yml"),
    );
    // Not vacuous: there are remote actions to check.
    const remote = FILES.flatMap(usesIn).filter((u) => !u.startsWith("./"));
    expect(remote.length).toBeGreaterThanOrEqual(5);
  });

  it("no remote `uses:` is a tag, a branch, or a float", () => {
    const bad: string[] = [];
    for (const f of FILES) {
      for (const u of usesIn(f)) {
        if (u.startsWith("./")) continue;
        if (!SHA_PINNED.test(u)) bad.push(`${rel(f)}: uses: ${u}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every SHA-pinned `uses:` carries the human-readable version", () => {
    // `uses: owner/repo@<sha> # vX.Y.Z` -- the comment is not decoration: it
    // is how a reviewer knows what the SHA is.
    const bad: string[] = [];
    for (const f of FILES) {
      const lines = fs.readFileSync(f, "utf8").split("\n");
      for (const [i, line] of lines.entries()) {
        const m = /^\s*(?:-\s+)?uses:\s*(\S+)\s*(.*)$/.exec(line);
        if (!m || m[1]!.startsWith("./")) continue;
        if (!/^#\s*v?\d+(\.\d+)*/.test(m[2]!))
          bad.push(`${rel(f)}:${i + 1}: ${line.trim()}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every local reference is one the design names", () => {
    const local = new Set(
      FILES.flatMap(usesIn).filter((u) => u.startsWith("./")),
    );
    expect([...local].filter((u) => !LOCAL_USES.includes(u))).toEqual([]);
  });

  it("the reusable workflow runs the composite from the clankerlabs/HQ checkout at orchestrator_ref, never a float", () => {
    const wf = yaml.parse(
      fs.readFileSync(path.join(WORKFLOWS, "orchestrator-deploy.yml"), "utf8"),
    ) as {
      on: {
        workflow_call: {
          inputs: Record<string, { default?: string; required?: boolean }>;
        };
      };
      jobs: Record<
        string,
        { steps: { uses?: string; with?: Record<string, unknown> }[] }
      >;
    };
    const steps = Object.values(wf.jobs).flatMap((j) => j.steps);
    const engine = steps.find(
      (s) =>
        s.uses?.startsWith("actions/checkout@") &&
        s.with?.repository === ENGINE_CHECKOUT,
    )!;
    expect(engine).toBeDefined();
    expect(engine.with?.ref).toBe("${{ inputs.orchestrator_ref }}");
    expect(engine.with?.path).toBe(".factory");
    expect(engine.with?.["persist-credentials"]).toBe(false);
    expect(
      steps.some(
        (s) => s.uses === "./.factory/.github/actions/setup-orchestrator",
      ),
    ).toBe(true);
    // No float: the input is REQUIRED and the first step refuses anything but a
    // 40-character commit; orchestrator-pod.yml passes the dispatched commit.
    expect(wf.on.workflow_call.inputs.orchestrator_ref).toMatchObject({
      required: true,
    });
    expect(wf.on.workflow_call.inputs.orchestrator_ref).not.toHaveProperty(
      "default",
    );
  });

  it("the reusable workflow's remote set is the two checkouts and the one App-token action", () => {
    // `infra-*` reuses the caller and engine checkouts the host verbs already
    // run; the only other action is the SHA-pinned installation-token minter a
    // caller that names a stored GitHub App reaches (`github_app_from`). It
    // must not bring a second action of anyone else's onto an adopter's runner.
    const text = fs.readFileSync(
      path.join(WORKFLOWS, "orchestrator-deploy.yml"),
      "utf8",
    );
    const remote = [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)]
      .map((m) => m[1]!)
      .filter((u) => !u.startsWith("./"))
      .map((u) => u.split("@")[0]);
    expect(remote.sort()).toEqual([
      "actions/checkout",
      "actions/checkout",
      "actions/create-github-app-token",
    ]);
  });
});
