import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { UNPINNED } from "../init.js";

/**
 * The `workflow-*` rules of `orchestrator standard check`: what every workflow and composite action of a
 * repository must satisfy, whether the standard rendered it or the repository took it over
 * (`standard.own`). They are the guards CLANKER.NET's own jest suites held for its workflows
 * (`tests/sha-pinned-uses.test.ts`, `tests/workflow-hardening.test.ts`), lifted so that every
 * repository gets the same ones from one implementation.
 *
 * The YAML is read as data: a comment that names a secret or a verb is not a use of it.
 */

type WorkflowRule =
  | "workflow-pin"
  | "workflow-permissions"
  | "workflow-trigger"
  | "workflow-secrets"
  | "workflow-injection"
  | "workflow-concurrency";

export interface WorkflowFinding {
  rule: WorkflowRule;
  /** From the repository's root. */
  path: string;
  message: string;
  fix: string;
}

type Doc = Record<string, unknown>;
type Step = Record<string, unknown>;

const isObject = (v: unknown): v is Doc =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function files(dir: string): string[] {
  const out: string[] = [];
  const workflows = path.join(dir, ".github", "workflows");
  if (fs.existsSync(workflows))
    for (const f of fs.readdirSync(workflows).sort())
      if (/\.ya?ml$/.test(f)) out.push(path.posix.join(".github/workflows", f));
  const walk = (rel: string) => {
    const abs = path.join(dir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return;
    for (const e of fs
      .readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const next = path.posix.join(rel, e.name);
      if (e.isDirectory()) walk(next);
      else if (/^action\.ya?ml$/.test(e.name)) out.push(next);
    }
  };
  walk(".github/actions");
  return out;
}

/** Every `uses:` of a document: job-level reusable workflows, steps, and the steps of a composite action. */
function usesOf(doc: Doc): string[] {
  const out: string[] = [];
  const steps = (v: unknown) => {
    if (Array.isArray(v))
      for (const s of v)
        if (isObject(s) && typeof s.uses === "string") out.push(s.uses);
  };
  if (isObject(doc.runs)) steps(doc.runs.steps);
  if (isObject(doc.jobs))
    for (const job of Object.values(doc.jobs))
      if (isObject(job)) {
        if (typeof job.uses === "string") out.push(job.uses);
        steps(job.steps);
      }
  return out;
}

/** Every step of a document, with where it is: a workflow's jobs or a composite action. */
function stepsOf(doc: Doc): Step[] {
  const out: Step[] = [];
  const add = (v: unknown) => {
    if (Array.isArray(v)) for (const s of v) if (isObject(s)) out.push(s);
  };
  if (isObject(doc.runs)) add(doc.runs.steps);
  if (isObject(doc.jobs))
    for (const job of Object.values(doc.jobs))
      if (isObject(job)) add(job.steps);
  return out;
}

function triggersOf(doc: Doc): string[] {
  // YAML 1.1 reads a bare `on` as true; the `yaml` package keeps the word, and both are accepted.
  const on = doc.on ?? (doc as Record<string, unknown>)["true"];
  if (typeof on === "string") return [on];
  if (Array.isArray(on))
    return on.filter((t): t is string => typeof t === "string");
  return isObject(on) ? Object.keys(on) : [];
}

/**
 * A workflow expression that carries text an outsider controls. A branch or tag name is one: anyone
 * who may push a branch may name it with shell metacharacters, so `github.ref_name`, `github.ref` and
 * `github.head_ref` never go into a shell line either.
 */
const UNTRUSTED =
  /(github\.event\.(issue|pull_request|comment|review|review_comment|discussion|pages|commits|head_commit|workflow_run|inputs)\b[^}]*\b(title|body|ref|label|default_branch|message|email|name|page_name|head_branch|display_title)\b|github\.event\.inputs\.|github\.(head_ref|ref_name|ref)\b|(^|[^.\w])inputs\.)/;

/** What publishes or applies: a workflow that does it must queue its runs, never cancel one in flight. */
const APPLYING_RUN =
  /\b(infra\s+(deploy|remove)|infra-(deploy|remove)|host\s+(up|converge)\b|wrangler\s+(deploy|publish|pages\s+deploy)|pages\s+(deploy|publish))/;

/**
 * The commands of a shell body: no comment line (a word in a comment is not a command), a command
 * continued with `\` read as one line, and no rehearsal (`--dry-run` builds or plans and applies nothing).
 */
const code = (run: string): string =>
  run
    .replace(/\\\n/g, " ")
    .split("\n")
    .filter((l) => !/^\s*#/.test(l) && !/(^|\s)--dry-run\b/.test(l))
    .join("\n");
const APPLYING_ACTION = new Set([
  "release",
  "deploy",
  "infra-deploy",
  "infra-remove",
  "host-up",
  "host-converge",
  "provision",
]);

const STATE_TOKEN = "REPLICATOR_STATE_TOKEN";
/** A step or job `if:` that excludes a pull request's run. */
const PULL_REQUEST_GUARD = /github\.event_name\s*!=\s*'pull_request'/;
/** Whether any expression in this piece of a workflow reads the state token. */
const readsStateToken = (piece: unknown, names: readonly string[]): boolean =>
  [...JSON.stringify(piece).matchAll(/\$\{\{([\s\S]*?)\}\}/g)].some((m) =>
    names.some((n) => new RegExp(`\\bsecrets\\.${n}\\b`).test(m[1]!)),
  );

const PERMISSION_SCOPES = new Set(["read", "none"]);

export function checkWorkflows(
  dir: string,
  secretsAllowed: readonly string[],
  /** The names the repository's workflows hold the state token under: the standard's, and its own `stateSecret`. */
  stateNames: readonly string[] = [STATE_TOKEN],
): WorkflowFinding[] {
  const out: WorkflowFinding[] = [];
  const allowed = new Set([...secretsAllowed, "GITHUB_TOKEN"]);
  for (const rel of files(dir)) {
    let doc: unknown;
    try {
      doc = parseYaml(fs.readFileSync(path.join(dir, rel), "utf8"));
    } catch {
      continue; // GitHub refuses a file that does not parse; this check has nothing to add.
    }
    if (!isObject(doc)) continue;
    const add = (rule: WorkflowRule, message: string, fix: string) =>
      out.push({ rule, path: rel, message, fix });
    const isWorkflow = isObject(doc.jobs);

    // workflow-pin: a remote action or reusable workflow is one commit, never a tag or a branch.
    for (const u of usesOf(doc)) {
      if (u.startsWith("./")) {
        if (u.split("/").includes(".."))
          add(
            "workflow-pin",
            `\`uses: ${u}\` leaves the repository`,
            "name a folder of this repository, or of `.factory/` (the engine checkout)",
          );
      } else if (u.startsWith("docker://")) {
        if (!/@sha256:[0-9a-f]{64}$/.test(u))
          add(
            "workflow-pin",
            `\`uses: ${u}\` is an image by tag`,
            "pin the image by digest (`@sha256:…`)",
          );
      } else if (u.endsWith(`@${UNPINNED}`)) {
        // The placeholder `init` writes before the release is known: `orchestrator doctor` refuses it,
        // and the person is told to pin it, so the check does not say the same thing twice.
      } else if (!/^[^@\s]+@[0-9a-f]{40}$/.test(u))
        add(
          "workflow-pin",
          `\`uses: ${u}\` is not pinned to a commit`,
          "pin it to the 40-character commit of the release you reviewed, with the version in a comment",
        );
    }

    if (isWorkflow) {
      // workflow-permissions: least privilege at the top; a job widens it by NAME.
      const perm = doc.permissions;
      if (perm === undefined)
        add(
          "workflow-permissions",
          "the workflow declares no top-level `permissions`",
          "add `permissions: { contents: read }` and widen only a job that needs more, by name",
        );
      else if (!isObject(perm))
        add(
          "workflow-permissions",
          `top-level \`permissions: ${String(perm)}\` is not a list of scopes`,
          "name the scopes: `permissions: { contents: read }`",
        );
      else
        for (const [scope, level] of Object.entries(perm))
          if (!PERMISSION_SCOPES.has(String(level)))
            add(
              "workflow-permissions",
              `top-level \`permissions.${scope}: ${String(level)}\` grants more than read to every job`,
              "keep the top level at read and grant it on the one job that needs it",
            );
      for (const [name, job] of Object.entries(doc.jobs as Doc))
        if (
          isObject(job) &&
          typeof job.permissions === "string" &&
          /-all$/.test(job.permissions)
        )
          add(
            "workflow-permissions",
            `job \`${name}\` takes \`permissions: ${job.permissions}\``,
            "name the scopes the job needs",
          );

      // workflow-trigger: a trigger that runs a stranger's code with this repository's secrets.
      if (triggersOf(doc).includes("pull_request_target"))
        add(
          "workflow-trigger",
          "the workflow runs on `pull_request_target`, which gives code from a fork this repository's token and secrets",
          "use `pull_request` (no secrets), or a `workflow_dispatch` a maintainer starts",
        );

      // workflow-trigger: a run for a pull request holds no state token. The token opens every secret
      // stored for the stage, so a step or job that reads it in a workflow a pull request starts must
      // say it is skipped for one (`if: github.event_name != 'pull_request'`).
      if (triggersOf(doc).includes("pull_request"))
        for (const [name, job] of Object.entries(doc.jobs as Doc)) {
          if (!isObject(job)) continue;
          const { steps, ...rest } = job;
          const jobGuarded = PULL_REQUEST_GUARD.test(String(job.if ?? ""));
          const open =
            (!jobGuarded && readsStateToken(rest, stateNames)) ||
            (Array.isArray(steps) &&
              steps.some(
                (st) =>
                  isObject(st) &&
                  !jobGuarded &&
                  !PULL_REQUEST_GUARD.test(String(st.if ?? "")) &&
                  readsStateToken(st, stateNames),
              ));
          if (open)
            add(
              "workflow-trigger",
              `job \`${name}\` reads the state token (${STATE_TOKEN}) in a workflow that runs for a pull request, so a pull request's own copy of the workflow can read it`,
              "keep the token out of the pull_request run: guard the step with `if: github.event_name != 'pull_request'`, or move the job to a workflow with no pull_request trigger",
            );
        }

      // workflow-concurrency: what publishes or applies queues; a cancelled apply leaves a half-made environment.
      const applying =
        stepsOf(doc).some(
          (s) => typeof s.run === "string" && APPLYING_RUN.test(code(s.run)),
        ) ||
        Object.values(doc.jobs as Doc).some(
          (j) =>
            isObject(j) &&
            isObject(j.with) &&
            typeof j.with.action === "string" &&
            APPLYING_ACTION.has(j.with.action),
        ) ||
        Object.values(doc.jobs as Doc).some(
          (j) =>
            isObject(j) &&
            isObject(j.with) &&
            typeof j.with.action === "string" &&
            j.with.action.includes("'release'"),
        );
      if (applying) {
        const c = doc.concurrency;
        const group = isObject(c)
          ? c.group
          : typeof c === "string"
            ? c
            : undefined;
        const cancel = isObject(c) ? c["cancel-in-progress"] : false;
        if (!group)
          add(
            "workflow-concurrency",
            "the workflow publishes or applies and holds no `concurrency` group",
            "add `concurrency: { group: <name>, cancel-in-progress: false }`",
          );
        else if (cancel !== false && cancel !== undefined)
          add(
            "workflow-concurrency",
            `the concurrency group \`${String(group)}\` cancels a run in flight, and this workflow publishes or applies`,
            "set `cancel-in-progress: false`: a newer run waits for the one that is applying",
          );
      }
    }

    // workflow-secrets: only the secrets the set allows.
    // Only inside an expression: `secrets.x` in prose or a shell line is not a read of a secret.
    const expressions = [
      ...JSON.stringify(doc).matchAll(/\$\{\{(.*?)\}\}/g),
    ].map((m) => m[1]!);
    const seen = new Set<string>();
    for (const m of expressions.flatMap((e) => [
      ...e.matchAll(/\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)/g),
    ])) {
      const name = m[1]!;
      if (allowed.has(name) || seen.has(name)) continue;
      seen.add(name);
      add(
        "workflow-secrets",
        `the file reads the secret \`${name}\`, which the standard does not allow`,
        `use one of ${secretsAllowed.join(", ") || "none: the standard allows no secret"}, or have the set allow \`${name}\``,
      );
    }
    if (isWorkflow)
      for (const [name, job] of Object.entries(doc.jobs as Doc))
        if (isObject(job) && job.secrets === "inherit")
          add(
            "workflow-secrets",
            `job \`${name}\` passes \`secrets: inherit\`, which hands the called workflow every secret`,
            "pass the one secret it needs by name",
          );

    // workflow-injection: text an outsider controls never goes into a shell line.
    for (const s of stepsOf(doc)) {
      const bodies: string[] = [];
      if (typeof s.run === "string") bodies.push(s.run);
      if (
        isObject(s.with) &&
        typeof s.with.script === "string" &&
        String(s.uses ?? "").startsWith("actions/github-script")
      )
        bodies.push(s.with.script);
      // Up to the first `}}`: a `}` inside the expression (`format('{0}', …)`) does not end it.
      for (const body of bodies)
        for (const m of body.matchAll(/\$\{\{([\s\S]*?)\}\}/g))
          if (UNTRUSTED.test(m[1]!)) {
            add(
              "workflow-injection",
              `a \`run:\` interpolates \`\${{${m[1]}}}\`, text a person outside the repository can write`,
              "pass it through `env:` and read it as a shell variable",
            );
            break;
          }
    }
  }
  return out;
}
