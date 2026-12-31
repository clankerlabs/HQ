import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { devcontainersIn } from "../devcontainer/find.ts";
import type { AppDefinition } from "../index.ts";
import { parseJsonc } from "../devcontainer/jsonc.ts";
import { readDevcontainer } from "../devcontainer/read.ts";
import { pickCustomizations } from "../schema/customizations.ts";
import { engineRangeProblem } from "../replica/engine-range.ts";
import type { DoctorFinding, DoctorReport } from "./doctor.ts";
import { loadDefinition } from "../infra/repo.ts";
import { listOutputEdges, type OutputEdge } from "../infra/cross-outputs.ts";
import { assertStateAccount } from "../infra/state.ts";
import {
  PLACEHOLDER_ACCOUNT,
  UNPINNED,
  slugOf,
  toolkitVersion,
} from "../init/init.ts";
import { checkDeclaredSecrets, stripComments } from "./repo-doctor-secrets.ts";
import { fleetEntries, renderDiscoveryLine } from "../fleet/discover.ts";
import { commitShaRequest, parseFleetText } from "../fleet/read.ts";
import { repoFetchRequest } from "../fleet/host-ref.ts";
import { isSha, normaliseRepoUrl } from "../schema/fleet.ts";
import { CONFIG_FILE } from "../fleet/repo-files.ts";
import { ENGINE_REPOSITORY_PATTERN } from "../replica/replica.ts";
import {
  DEPENDENCY_FILE,
  LOCKFILE,
  dependencyPins,
  lockedDependencyCommit,
} from "../fleet/dependency-pin.ts";
import { buildStaticContract } from "../infra/static-contract.ts";
import { replicaFindings, type ReplicaContext } from "../replicator/targets.ts";
import { checkStandard } from "../standard/check.ts";
import { loadStandard } from "../standard/load.ts";
import { searchDirsFor } from "../standard/run.ts";
import {
  checkStandardRemote,
  extractStandardDeclaration,
  parseTree,
  treeRequest,
} from "../standard/remote.ts";

/**
 * `orchestrator doctor --dir <repo>` and `orchestrator doctor --fleet <factory.yml>`:
 * do the files a repository owns agree with each other, with the engine that
 * runs them and with the state account they name?
 *
 *   one repository (`--dir`, offline): the dev-container file, `orchestrator.config.ts`,
 *     `.orchestrator/static-site.json` and `.github/workflows/*` — the stages the callers name vs the
 *     stages the config declares, the Pages projects and zones the contract names vs the
 *     config's, the state account each of them names, the engine range, the release pins
 *   the fleet (`--fleet`, reads each entry's files at its pinned ref, writes nothing): the state
 *     account per repository, which trust domains share one, the engine range per entry
 *
 * A finding that is two files disagreeing names BOTH paths. Where a value is
 * computed in code (a hostname built from a stage) the check reads the file's
 * text, so it says only what the text says; the report names which.
 */

const DEVCONTAINER_FILE = ".devcontainer/devcontainer.json";
const INFRA_FILE = CONFIG_FILE;
const WORKFLOWS_DIR = ".github/workflows";

export type { OutputEdge };

// ── facts read from a config's TEXT ─────────────────────────────────────────

export interface ConfigFacts {
  name?: string | undefined;
  engine?: string | undefined;
  accountId?: string | undefined;
  /** Every zone passed to `orchestrator.hostnames("<zone>", …)`. */
  zones: string[];
}

/** What a config's text says about its app, engine range, state account and zones — for a file that cannot be loaded (a fleet entry read from GitHub). */
export function extractConfigFacts(source: string): ConfigFacts {
  const text = stripComments(source);
  const consts = new Map<string, string>();
  for (const m of text.matchAll(
    /\bconst\s+([A-Za-z_]\w*)\s*=\s*["']([0-9a-f]{32})["']/g,
  ))
    consts.set(m[1]!, m[2]!);
  const acc =
    /\bstate:\s*\{\s*accountId:\s*(?:["']([0-9a-f]{32})["']|([A-Za-z_]\w*))/.exec(
      text,
    );
  return {
    name: /orchestrator\.app\(\s*\{[\s\S]*?\bname:\s*["']([^"']+)["']/.exec(
      text,
    )?.[1],
    engine: /\bengine:\s*["']([^"']+)["']/.exec(text)?.[1],
    accountId: acc ? (acc[1] ?? consts.get(acc[2]!)) : undefined,
    zones: [...text.matchAll(/\bhostnames\(\s*["']([^"']+)["']/g)].map(
      (m) => m[1]!,
    ),
  };
}

// ── one repository ──────────────────────────────────────────────────────────

export interface RepoDoctorOptions {
  dir: string;
  env?: NodeJS.ProcessEnv;
  /** Read the config's definition (default: bundle and import it, the same read `orchestrator infra` makes). */
  loadDefinition?: (file: string) => Promise<AppDefinition>;
  listEdges?: (text: string) => OutputEdge[];
  /**
   * The names stored for a stage of this app (never a value), which the `replicas` report reads
   * to say whether each target's App is configured. Absent: the report says it did not check.
   */
  storedNames?: (def: AppDefinition) => Promise<ReadonlySet<string>>;
  /** The text of a replica target's source marker, when it can be read locally (default: a checkout beside this repository). */
  readReplicaSource?: (repository: string) => string | undefined;
  /** The manifest classification check (see `ReplicaContext.classifyManifest`). Absent: not made. */
  classifyManifest?: ReplicaContext["classifyManifest"];
}

class Findings {
  readonly list: DoctorFinding[] = [];
  add(
    area: DoctorFinding["area"],
    level: DoctorFinding["level"],
    message: string,
    files?: string[],
  ) {
    this.list.push({ area, level, message, ...(files ? { files } : {}) });
  }
  report(): DoctorReport {
    return {
      findings: this.list,
      ok: !this.list.some((f) => f.level === "skew"),
    };
  }
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

const inZone = (host: string, zone: string) =>
  host === zone || host.endsWith(`.${zone}`);

interface WorkflowCall {
  file: string;
  job: string;
  uses: string;
  stages: { value: string; origin: string }[];
  config?: string | undefined;
  stateAccount?: string | undefined;
  ref?: string | undefined;
}

const SHARED_WORKFLOW = new RegExp(
  `^${ENGINE_REPOSITORY_PATTERN}/\\.github/workflows/orchestrator-[a-z-]+\\.yml@(.+)$`,
  "i",
);

/** The calls to the shared workflows in one caller file, and every pin in it. */
export function workflowCalls(
  file: string,
  text: string,
): { calls: WorkflowCall[]; pins: string[]; problem?: string } {
  let doc: Record<string, unknown>;
  try {
    doc = (yaml.parse(text) ?? {}) as Record<string, unknown>;
  } catch (e) {
    return {
      calls: [],
      pins: [],
      problem: `${file} is not valid YAML: ${(e as Error).message}`,
    };
  }
  const dispatch = (
    (doc.on as Record<string, unknown> | undefined)?.workflow_dispatch as
      | { inputs?: Record<string, { options?: string[] }> }
      | undefined
  )?.inputs;
  const calls: WorkflowCall[] = [];
  const pins: string[] = [];
  // A workflow that keeps the engine's commit in one env value (`ENGINE_REF`,
  // `TOOLKIT_REF`) and reads it everywhere else as an expression: the value is the
  // pin. A job's env counts too; an expression is not a pin.
  const envPins = (env: unknown) => {
    if (!env || typeof env !== "object") return;
    for (const [k, v] of Object.entries(env as Record<string, unknown>))
      if (
        /(?:^|_)(?:ENGINE|TOOLKIT)_REF$/.test(k) &&
        typeof v === "string" &&
        !v.includes("${{")
      )
        pins.push(v.trim());
  };
  envPins(doc.env);
  const jobs = (doc.jobs ?? {}) as Record<
    string,
    { uses?: string; with?: Record<string, unknown>; env?: unknown }
  >;
  for (const def of Object.values(jobs)) envPins(def?.env);
  for (const [job, def] of Object.entries(jobs)) {
    // a reusable workflow of the repository's own, handed the engine's commit
    const engineRef = def?.with?.engine_ref;
    if (typeof engineRef === "string" && !engineRef.includes("${{"))
      pins.push(engineRef.trim());
    const m =
      typeof def?.uses === "string" ? SHARED_WORKFLOW.exec(def.uses) : null;
    if (!m) continue;
    pins.push(m[1]!.trim());
    const w = def.with ?? {};
    const stage = typeof w.stage === "string" ? w.stage : undefined;
    const stages: WorkflowCall["stages"] = [];
    if (stage !== undefined) {
      const input = /^\$\{\{\s*inputs\.([A-Za-z_][\w-]*)\s*\}\}$/.exec(stage);
      if (!input) {
        if (!stage.includes("${{"))
          stages.push({ value: stage, origin: `job \`${job}\`` });
      } else
        for (const o of dispatch?.[input[1]!]?.options ?? [])
          stages.push({
            value: String(o),
            origin: `workflow_dispatch input \`${input[1]}\` option of job \`${job}\``,
          });
    }
    calls.push({
      file,
      job,
      uses: def.uses!,
      stages,
      config: typeof w.config === "string" ? w.config : undefined,
      stateAccount:
        typeof w.state_account === "string" ? w.state_account : undefined,
      ref:
        typeof w.orchestrator_ref === "string" ? w.orchestrator_ref : undefined,
    });
    // a ref the workflow computes (`${{ github.sha }}`) is not a pin
    if (
      typeof w.orchestrator_ref === "string" &&
      !w.orchestrator_ref.includes("${{")
    )
      pins.push(w.orchestrator_ref.trim());
  }
  return { calls, pins };
}

export async function repoDoctor(
  opts: RepoDoctorOptions,
): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const dir = path.resolve(opts.dir);
  const out = new Findings();
  const read = (rel: string) => {
    const f = path.join(dir, rel);
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined;
  };
  const file = devcontainersIn(dir)[0] ?? DEVCONTAINER_FILE;
  const devText = read(file);
  const infraText = read(INFRA_FILE);
  const wfDir = path.join(dir, WORKFLOWS_DIR);
  const wfFiles = fs.existsSync(wfDir)
    ? fs
        .readdirSync(wfDir)
        .filter((f) => /\.ya?ml$/.test(f))
        .sort()
    : [];

  const have = [
    devText !== undefined ? file : undefined,
    infraText !== undefined ? INFRA_FILE : undefined,
  ].filter(Boolean);
  if (have.length === 0) {
    out.add(
      "repo",
      "skew",
      `${dir} has neither ${DEVCONTAINER_FILE} nor ${INFRA_FILE}: run \`hq init --dir ${opts.dir}\` to scaffold them`,
    );
    return out.report();
  }
  out.add(
    "repo",
    "ok",
    `${dir}: ${have.join(", ")}${wfFiles.length ? `, ${wfFiles.length} workflow(s)` : ""}`,
  );
  // ── the dev-container file ────────────────────────────────────────────────
  let devEngine: string | undefined;
  let devTemplates: string[] = [];
  if (devText !== undefined) {
    const parsed = (() => {
      try {
        return parseJsonc(devText) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })();
    const picked = pickCustomizations(
      parsed?.customizations as Record<string, unknown> | undefined,
    );
    const raw = picked?.value as { engine?: unknown } | undefined;
    devEngine = typeof raw?.engine === "string" ? raw.engine : undefined;
    const r = readDevcontainer(devText, {
      label: file,
      hostRef: "./hosts/doctor.yml",
      skipEngineRange: true,
      env,
    });
    if (!r.ok) out.add("repo", "skew", r.errors.join("; "), [file]);
    else {
      out.add(
        "repo",
        "ok",
        `${file} reads as a container of ${r.manifest.repo.name}`,
      );
      devTemplates = [
        r.manifest.hostnames.default,
        r.manifest.hostnames.port,
      ].filter((t): t is string => typeof t === "string");
    }
  }

  // ── the infra config ──────────────────────────────────────────────────────
  let def: AppDefinition | undefined;
  let zones: string[] = [];
  if (infraText !== undefined) {
    zones = extractConfigFacts(infraText).zones;
    try {
      def = await (opts.loadDefinition ?? loadDefinition)(
        path.join(dir, INFRA_FILE),
      );
      out.add(
        "repo",
        "ok",
        `${INFRA_FILE}: app ${def.name}, stages ${Object.keys(def.stages).join(", ")}`,
      );
    } catch (e) {
      out.add(
        "repo",
        "skew",
        `${INFRA_FILE} does not load: ${(e as Error).message}`,
        [INFRA_FILE],
      );
    }
  }

  // ── the repository standard ───────────────────────────────────────────────
  if (def?.standard) checkLayout(out, dir, def.standard, def.replicas);

  // ── the replicas ──────────────────────────────────────────────────────────
  if (def?.replicas?.length) {
    let storedNames: ReadonlySet<string> | undefined;
    let storedNamesNote: string | undefined =
      "run with --stage <stage> to read the stored names";
    if (opts.storedNames) {
      try {
        storedNames = await opts.storedNames(def);
      } catch (e) {
        storedNamesNote = `the stored names could not be read: ${(e as Error).message}`;
      }
    }
    for (const f of replicaFindings(def.replicas, INFRA_FILE, {
      dir,
      env,
      storedNames,
      storedNamesNote,
      readSource: opts.readReplicaSource,
      classifyManifest: opts.classifyManifest,
    }))
      out.list.push(f);
  }

  // ── the engine range ──────────────────────────────────────────────────────
  const ranges: [string, string | undefined][] = [
    [file, devEngine],
    [INFRA_FILE, def?.engine],
  ];
  for (const [file, range] of ranges) {
    if (range === undefined) continue;
    const problem = engineRangeProblem(range, `${file}: engine`, env);
    if (problem) out.add("engine-range", "skew", problem, [file]);
    else
      out.add(
        "engine-range",
        "ok",
        `${file}: engine ${range} contains this engine`,
      );
  }
  if (
    devEngine !== undefined &&
    def?.engine !== undefined &&
    devEngine.trim() !== def.engine.trim()
  )
    out.add(
      "engine-range",
      "warn",
      `${DEVCONTAINER_FILE} declares engine ${devEngine} and ${INFRA_FILE} declares ${def.engine}: one repository, one range`,
      [DEVCONTAINER_FILE, INFRA_FILE],
    );
  for (const [file, present] of [
    [DEVCONTAINER_FILE, devText !== undefined],
    [INFRA_FILE, def !== undefined],
  ] as const)
    if (present && ranges.find(([f]) => f === file)?.[1] === undefined)
      out.add(
        "engine-range",
        "warn",
        `${file} declares no engine range: add \`engine: ">=x.y.0 <z.0.0"\` so a bump past what the repository was written for is refused`,
        [file],
      );

  // ── the state account ─────────────────────────────────────────────────────
  const declared = def?.state?.accountId;
  if (def) {
    if (declared === undefined)
      out.add(
        "state",
        "warn",
        `${INFRA_FILE} names no state.accountId: the account then comes only from the runner's token, so a token for another trust domain is not refused`,
        [INFRA_FILE],
      );
    else if (declared === PLACEHOLDER_ACCOUNT)
      out.add(
        "state",
        "skew",
        `${INFRA_FILE}: state.accountId is the scaffold's placeholder ${PLACEHOLDER_ACCOUNT}; set the account that holds your state`,
        [INFRA_FILE],
      );
    else
      try {
        assertStateAccount(def.name, declared, env.ORCHESTRATOR_STATE_ACCOUNT);
        out.add(
          "state",
          "ok",
          `${INFRA_FILE}: state account ${declared.slice(0, 6)}…${env.ORCHESTRATOR_STATE_ACCOUNT ? " matches ORCHESTRATOR_STATE_ACCOUNT" : ""}`,
        );
      } catch (e) {
        out.add("state", "skew", (e as Error).message, [INFRA_FILE]);
      }
  }

  // ── the static contract ───────────────────────────────────────────────────
  if (def) checkStatic(out, def, zones);

  // ── hostnames: the pod's templates vs the zones the config names ──────────
  for (const t of devTemplates) {
    const literal = /\{zone\}|\{[a-z:]+\}/.test(t) ? undefined : t;
    const tail = literal?.split(".").slice(-2).join(".");
    if (tail && zones.length && !zones.some((z) => inZone(literal!, z)))
      out.add(
        "hostnames",
        "warn",
        `${DEVCONTAINER_FILE}: hostname template \`${t}\` is outside every zone ${INFRA_FILE} names (${zones.join(", ")})`,
        [DEVCONTAINER_FILE, INFRA_FILE],
      );
  }

  // ── the callers ───────────────────────────────────────────────────────────
  const allPins: { file: string; pin: string }[] = [];
  for (const f of wfFiles) {
    const rel = path.join(WORKFLOWS_DIR, f);
    const { calls, pins, problem } = workflowCalls(
      rel,
      fs.readFileSync(path.join(dir, rel), "utf8"),
    );
    if (problem) {
      out.add("workflow", "skew", problem, [rel]);
      continue;
    }
    for (const pin of pins) allPins.push({ file: rel, pin });
    for (const c of calls) {
      if (c.config !== undefined && !fs.existsSync(path.join(dir, c.config)))
        out.add(
          "workflow",
          "skew",
          `${rel} (job ${c.job}) runs config \`${c.config}\`, which is not in the repository`,
          [rel],
        );
      if (def)
        for (const s of c.stages)
          if (!(s.value in def.stages))
            out.add(
              "workflow",
              "skew",
              `${rel} targets stage \`${s.value}\` (${s.origin}), but ${INFRA_FILE} declares ${Object.keys(def.stages).join(", ")}`,
              [rel, INFRA_FILE],
            );
      if (
        c.stateAccount &&
        !c.stateAccount.includes("${{") &&
        declared &&
        c.stateAccount !== declared
      )
        out.add(
          "state",
          "skew",
          `${rel} (job ${c.job}) passes state_account ${c.stateAccount}, but ${INFRA_FILE} declares state.accountId ${declared}`,
          [rel, INFRA_FILE],
        );
    }
  }
  const bad = allPins.filter((p) => !isSha(p.pin));
  const badOnce = bad.filter(
    (p, i) => bad.findIndex((q) => q.file === p.file && q.pin === p.pin) === i,
  );
  for (const p of badOnce)
    out.add(
      "workflow",
      "skew",
      p.pin === UNPINNED
        ? `${p.file} still pins the scaffold's placeholder ${UNPINNED}: put the 40-character commit of the release you run on every \`uses:\` and \`orchestrator_ref\``
        : `${p.file} pins \`${p.pin}\`, which is not a 40-character commit (a float lets the next release change what runs in this repository)`,
      [p.file],
    );
  const good = [
    ...new Set(allPins.filter((p) => isSha(p.pin)).map((p) => p.pin)),
  ];
  if (good.length > 1)
    out.add(
      "workflow",
      "skew",
      `the callers pin ${good.length} different commits (${good.map((g) => g.slice(0, 12)).join(", ")}): one repository runs one engine (${[...new Set(allPins.map((p) => p.file))].join(", ")})`,
      [...new Set(allPins.map((p) => p.file))],
    );
  else if (good.length === 1 && bad.length === 0)
    out.add(
      "workflow",
      "ok",
      `callers pin ${good[0]!.slice(0, 12)} on every \`uses:\` and \`orchestrator_ref\``,
    );

  // ── the shared package pin ────────────────────────────────────────────────
  // A root package.json dependency on a folder of the engine repository is one
  // more place the repository names the engine's commit: it must be a commit, the
  // SAME one the callers pin (one repository runs one engine), and the lockfile
  // must have recorded it (`pnpm install` after a move, or the frozen install fails).
  const pkgText = read(DEPENDENCY_FILE);
  const deps = pkgText === undefined ? [] : dependencyPins(pkgText);
  const lockText = deps.length ? read(LOCKFILE) : undefined;
  for (const d of deps) {
    const where = `${DEPENDENCY_FILE} (\`${d.name}\`)`;
    if (!isSha(d.pin)) {
      out.add(
        "dependency",
        "skew",
        `${where} pins the engine repository at \`${d.pin}\`, which is not a 40-character commit: a branch or tag moves under the repository`,
        [DEPENDENCY_FILE],
      );
      continue;
    }
    if (good.length === 1 && bad.length === 0 && good[0] !== d.pin)
      out.add(
        "dependency",
        "skew",
        `${where} pins ${d.pin.slice(0, 12)}, but the callers pin ${good[0]!.slice(0, 12)}: one repository runs one engine (\`hq fleet bump --dir . --write\` moves both)`,
        [DEPENDENCY_FILE, ...new Set(allPins.map((p) => p.file))],
      );
    const locked =
      lockText === undefined
        ? undefined
        : lockedDependencyCommit(lockText, d.path);
    if (lockText === undefined)
      out.add(
        "dependency",
        "warn",
        `${where}: no ${LOCKFILE} beside it, so the pin is not what an install resolves`,
        [DEPENDENCY_FILE],
      );
    else if (locked === undefined)
      out.add(
        "dependency",
        "skew",
        `${LOCKFILE} does not record \`${d.name}\` from the engine repository: run \`pnpm install\` and commit the lockfile`,
        [DEPENDENCY_FILE, LOCKFILE],
      );
    else if (locked !== d.pin)
      out.add(
        "dependency",
        "skew",
        `${LOCKFILE} resolved \`${d.name}\` at ${locked.slice(0, 12)}, but ${DEPENDENCY_FILE} pins ${d.pin.slice(0, 12)}: run \`pnpm install\` and commit the lockfile`,
        [DEPENDENCY_FILE, LOCKFILE],
      );
    else if (!(good.length === 1 && bad.length === 0 && good[0] !== d.pin))
      out.add(
        "dependency",
        "ok",
        `\`${d.name}\` pins the engine repository at ${d.pin.slice(0, 12)}${good.length === 1 ? ", the callers' commit" : ""}, and ${LOCKFILE} resolved the same`,
      );
  }

  // ── the declared secrets ──────────────────────────────────────────────────
  for (const f of checkDeclaredSecrets(dir, def))
    out.add(f.area, f.level, f.message, f.files);

  // ── cross-repository outputs ──────────────────────────────────────────────
  const edges =
    infraText !== undefined
      ? (opts.listEdges ?? listOutputEdges)(infraText)
      : [];
  out.add(
    "edges",
    "ok",
    edges.length
      ? `output dependencies: ${edges.map((e) => `${e.app}/${e.stage}.${e.key}`).join(", ")}`
      : "output dependencies: none",
  );
  return out.report();
}

/** The tree against the standard the config declares: one finding per rule that fires (`orchestrator standard check` has the fixes). */
function checkLayout(
  out: Findings,
  dir: string,
  declared: NonNullable<AppDefinition["standard"]>,
  replicas: AppDefinition["replicas"],
) {
  let report;
  try {
    report = checkStandard({
      dir,
      standard: loadStandard(declared.profile, searchDirsFor(dir, declared)),
      ...(replicas ? { replicas } : {}),
      ...(declared.exempt ? { exempt: declared.exempt } : {}),
      ...(declared.values ? { values: declared.values } : {}),
      ...(declared.own ? { own: declared.own } : {}),
    });
  } catch (e) {
    out.add("layout", "skew", `standard: ${(e as Error).message}`, [
      INFRA_FILE,
    ]);
    return;
  }
  if (!report.findings.length)
    out.add(
      "layout",
      "ok",
      `standard ${report.standard.id} (version ${report.standard.version}): the tree follows it, ${report.exempted.length} path(s) exempt`,
    );
  for (const f of report.findings)
    out.add(
      "layout",
      f.severity === "error" ? "skew" : "warn",
      `standard [${f.rule}] ${f.message}: ${f.fix}`,
      [f.path],
    );
}

/**
 * The `static` block of the config: the contract the engine would hand the toolkit builds,
 * every target names a project for every environment the block declares, no two targets
 * share a project, and a canonical URL stays inside a zone the config names. There is no
 * second file to disagree with: the project names are the constants `run` uses.
 */
function checkStatic(out: Findings, def: AppDefinition, zones: string[]) {
  const st = def.static;
  if (st === undefined) return;
  try {
    buildStaticContract(def, toolkitVersion());
  } catch (e) {
    out.add("static", "skew", (e as Error).message, [INFRA_FILE]);
    return;
  }
  const envs = Object.keys(st.environments);
  out.add(
    "static",
    "ok",
    `${INFRA_FILE}: static environments ${envs.join(", ")}, ${st.targets.length} target(s)`,
  );
  const seen = new Map<string, string>();
  for (const t of st.targets) {
    for (const env of envs) {
      const spec = t.environments[env];
      if (!spec) {
        out.add(
          "static",
          "skew",
          `${INFRA_FILE}: static target \`${t.key}\` has no project for environment \`${env}\``,
          [INFRA_FILE],
        );
        continue;
      }
      if (typeof spec.project !== "string") continue;
      const was = seen.get(`${env}/${spec.project}`);
      if (was !== undefined)
        out.add(
          "static",
          "skew",
          `${INFRA_FILE}: static targets \`${was}\` and \`${t.key}\` publish to the same Pages project \`${spec.project}\` in ${env}`,
          [INFRA_FILE],
        );
      seen.set(`${env}/${spec.project}`, t.key);
    }
    for (const env of Object.keys(t.environments))
      if (!envs.includes(env))
        out.add(
          "static",
          "skew",
          `${INFRA_FILE}: static target \`${t.key}\` names an environment \`${env}\` that static.environments does not declare (${envs.join(", ")})`,
          [INFRA_FILE],
        );
  }
  if (zones.length)
    for (const env of envs) {
      const host = hostOf(st.environments[env]?.baseUrl);
      if (host && !zones.some((z) => inZone(host, z)))
        out.add(
          "static",
          "warn",
          `${INFRA_FILE}: static environment ${env} serves ${host}, which is outside every zone the config names (${zones.join(", ")})`,
          [INFRA_FILE],
        );
    }
}

// ── the fleet ───────────────────────────────────────────────────────────────

export interface FleetDoctorOptions {
  /** The fleet file's path. */
  file: string;
  env?: NodeJS.ProcessEnv;
  readFile?: (p: string) => string;
  fetchText: (url: string, headers: Record<string, string>) => Promise<string>;
  listEdges?: (text: string) => OutputEdge[];
}

interface EntryFacts {
  slug: string;
  org: string;
  owner?: string | undefined;
  facts: ConfigFacts;
  edges: OutputEdge[];
}

const NOT_FOUND = /HTTP 404/;

export async function fleetDoctor(
  opts: FleetDoctorOptions,
): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const out = new Findings();
  const text = (opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8")))(
    path.resolve(opts.file),
  );
  const parsed = parseFleetText(text, opts.file);
  if (!parsed.fleet) {
    out.add("fleet", "skew", parsed.errors.join("; "), [opts.file]);
    return out.report();
  }
  const entries: EntryFacts[] = [];
  // The entries the fleet really has: the explicit list plus what `discover`
  // rules joined — read the way `fleet status` reads them.
  const expanded = await fleetEntries(parsed.fleet, {
    fetchText: opts.fetchText,
    env,
  });
  for (const d of expanded.discovery)
    out.add(
      "fleet",
      d.status === "unreachable" ? "warn" : "ok",
      d.status === "unreachable"
        ? `${renderDiscoveryLine(d)}: repositories it lists were not checked`
        : renderDiscoveryLine(d),
      [opts.file],
    );
  for (const f of expanded.pending)
    out.add(
      "fleet",
      "ok",
      `${f.slug}@${f.ref}: found by a discover rule, not joined (autoJoin: plan-only), not read`,
    );
  for (const { repo, source } of expanded.entries) {
    const id = normaliseRepoUrl(repo.url)!;
    const label = `${id.slug}@${repo.ref}${source === "discovered" ? " (discovered)" : ""}`;
    if (!repo.enabled) {
      out.add("fleet", "ok", `${label}: disabled in ${opts.file}, not read`);
      continue;
    }
    let sha: string;
    try {
      sha = isSha(repo.ref)
        ? repo.ref
        : (
            await opts.fetchText(...argsOf(commitShaRequest(id, repo.ref, env)))
          ).trim();
      if (!isSha(sha))
        throw new Error(`\`${sha.slice(0, 40)}\` is not a commit`);
    } catch (e) {
      out.add(
        "fleet",
        "warn",
        `${label}: unreachable, its files were not checked (${(e as Error).message})`,
      );
      continue;
    }
    const fetchAt = async (rel: string): Promise<string | undefined> => {
      try {
        return await opts.fetchText(
          ...argsOf(
            repoFetchRequest(
              {
                kind: "repo",
                owner: id.owner,
                repo: id.name,
                ref: sha,
                path: rel,
              },
              env,
            ),
          ),
        );
      } catch (e) {
        if (NOT_FOUND.test((e as Error).message)) return undefined;
        out.add(
          "fleet",
          "warn",
          `${label}: ${rel} could not be read (${(e as Error).message})`,
        );
        return undefined;
      }
    };
    const infra = await fetchAt(INFRA_FILE);
    const dev =
      typeof repo.devcontainer === "string"
        ? await fetchAt(repo.devcontainer)
        : undefined;
    let devEngine: string | undefined;
    if (dev !== undefined)
      try {
        const p = pickCustomizations(
          (parseJsonc(dev) as { customizations?: Record<string, unknown> })
            .customizations,
        )?.value as { engine?: unknown } | undefined;
        devEngine = typeof p?.engine === "string" ? p.engine : undefined;
      } catch {
        /* the file is `validate`'s to refuse */
      }
    const facts =
      infra !== undefined ? extractConfigFacts(infra) : { zones: [] };
    for (const [file, range] of [
      [
        typeof repo.devcontainer === "string"
          ? repo.devcontainer
          : DEVCONTAINER_FILE,
        devEngine,
      ],
      [INFRA_FILE, facts.engine],
    ] as const) {
      if (range === undefined) continue;
      const problem = engineRangeProblem(
        range,
        `${label}: ${file}: engine`,
        env,
      );
      if (problem)
        out.add("engine-range", "skew", problem, [`${id.slug}:${file}`]);
    }
    if (infra === undefined) {
      out.add(
        "state",
        "ok",
        `${label}: no ${INFRA_FILE} at ${sha.slice(0, 12)} (no environments of its own)`,
      );
      continue;
    }
    await checkFleetLayout(out, {
      label,
      slug: id.slug,
      infra,
      fetchAt,
      tree: () => opts.fetchText(...argsOf(treeRequest(id, sha, env))),
    });
    entries.push({
      slug: id.slug,
      org: id.owner.toLowerCase(),
      owner: repo.owner,
      facts,
      edges: (opts.listEdges ?? listOutputEdges)(infra),
    });
  }

  // one account is one trust domain
  const byAccount = new Map<string, EntryFacts[]>();
  for (const e of entries) {
    if (!e.facts.accountId) {
      out.add(
        "state",
        "warn",
        `${e.slug}: ${INFRA_FILE} names no state.accountId, so its account is whatever the runner's token belongs to`,
        [`${e.slug}:${INFRA_FILE}`],
      );
      continue;
    }
    byAccount.set(e.facts.accountId, [
      ...(byAccount.get(e.facts.accountId) ?? []),
      e,
    ]);
  }
  for (const [account, group] of byAccount) {
    const names = new Map<string, string[]>();
    for (const e of group)
      names.set(e.facts.name ?? e.slug, [
        ...(names.get(e.facts.name ?? e.slug) ?? []),
        e.slug,
      ]);
    for (const [app, slugs] of names)
      if (slugs.length > 1)
        out.add(
          "state",
          "skew",
          `${slugs.join(" and ")} both declare app \`${app}\` in state account ${account.slice(0, 6)}…: they would write the same state`,
          slugs.map((s) => `${s}:${INFRA_FILE}`),
        );
    const orgs = new Set(group.map((e) => e.org));
    const teams = new Set(group.map((e) => e.owner ?? ""));
    const list = group.map((e) => e.slug).join(", ");
    if (orgs.size > 1)
      out.add(
        "state",
        "skew",
        `state account ${account.slice(0, 6)}… is shared by organisations ${[...orgs].join(", ")} (${list}): one token opens every secret in an account, so each trust domain needs its own`,
        group.map((e) => `${e.slug}:${INFRA_FILE}`),
      );
    else if (teams.size > 1)
      out.add(
        "state",
        "warn",
        `state account ${account.slice(0, 6)}… is shared by teams ${[...teams].map((t) => t || "(no owner)").join(", ")} (${list}): one token opens every team's secrets`,
        group.map((e) => `${e.slug}:${INFRA_FILE}`),
      );
    else
      out.add("state", "ok", `state account ${account.slice(0, 6)}…: ${list}`);
  }

  // cross-repository outputs
  const apps = new Map(entries.map((e) => [e.facts.name, e]));
  let edgeCount = 0;
  for (const e of entries)
    for (const edge of e.edges) {
      edgeCount++;
      const target = apps.get(edge.app);
      if (!target)
        out.add(
          "edges",
          "skew",
          `${e.slug} reads ${edge.app}/${edge.stage}.${edge.key}, but no repository of the fleet declares app \`${edge.app}\``,
          [`${e.slug}:${INFRA_FILE}`],
        );
      else if (target.facts.accountId !== e.facts.accountId)
        out.add(
          "edges",
          "skew",
          `${e.slug} reads ${edge.app}/${edge.stage}.${edge.key} from ${target.slug}, which keeps its state in another account: outputs are readable inside one account only`,
          [`${e.slug}:${INFRA_FILE}`, `${target.slug}:${INFRA_FILE}`],
        );
    }
  out.add(
    "edges",
    "ok",
    edgeCount
      ? `output dependencies: ${edgeCount}`
      : "output dependencies: none",
  );
  return out.report();
}

/**
 * One fleet entry's tree against the standard its config declares, read through the host's
 * API (the commit's tree listing and the few files a rule reads): the same check
 * `standard check` runs on a checkout, so the fleet's report and a repository's agree.
 */
async function checkFleetLayout(
  out: Findings,
  e: {
    label: string;
    slug: string;
    infra: string;
    fetchAt: (rel: string) => Promise<string | undefined>;
    tree: () => Promise<string>;
  },
): Promise<void> {
  const files = [`${e.slug}:${INFRA_FILE}`];
  const declared = extractStandardDeclaration(e.infra);
  if (declared === undefined) {
    out.add(
      "layout",
      "ok",
      `${e.label}: declares no standard in ${INFRA_FILE}, its layout was not checked`,
    );
    return;
  }
  if ("error" in declared) {
    out.add(
      "layout",
      "warn",
      `${e.label}: ${declared.error}, so its layout was not checked here (run \`hq standard check\` in the repository)`,
      files,
    );
    return;
  }
  let report;
  try {
    const tree = parseTree(await e.tree());
    if (tree.truncated) {
      out.add(
        "layout",
        "warn",
        `${e.label}: its file listing was cut short by the host, so its layout was not checked here (run \`hq standard check\` in the repository)`,
        files,
      );
      return;
    }
    // A `source` is a folder of the repository: it cannot be read through the host's API, so
    // the standard is the one the engine's own sets hold under that name, and the line says so.
    if (declared.source)
      out.add(
        "layout",
        "warn",
        `${e.label}: declares its standard's source as ${declared.source}, which this check cannot read through the host's API; the engine's own ${declared.profile} was used (run \`hq standard check\` in the repository)`,
        files,
      );
    const standard = loadStandard(declared.profile);
    report = await checkStandardRemote({
      tree,
      standard,
      ...(declared.exempt ? { exempt: [...declared.exempt] } : {}),
      ...(declared.values ? { values: declared.values } : {}),
      ...(declared.own ? { own: declared.own } : {}),
      name: slugOf(e.slug.split("/").pop() ?? e.slug),
      read: e.fetchAt,
    });
    if (declared.version !== undefined && declared.version !== standard.version)
      out.add(
        "layout",
        "warn",
        `${e.label}: declares version ${declared.version} of standard ${standard.id}, this engine ships version ${standard.version}`,
        files,
      );
  } catch (err) {
    out.add(
      "layout",
      "warn",
      `${e.label}: its layout could not be checked (${(err as Error).message})`,
      files,
    );
    return;
  }
  // What a set renders and what the repository took over: said once, beside the verdict.
  const rendered = report.rendered
    ? `, ${report.rendered.matching}/${report.rendered.total} rendered file(s) match`
    : "";
  const own = report.own?.length
    ? `, own: ${report.own.map((o) => `${o.path} (${o.reason})`).join("; ")}`
    : "";
  if (!report.findings.length)
    out.add(
      "layout",
      "ok",
      `${e.label}: standard ${report.standard.id} (version ${report.standard.version}): the tree follows it, ${report.exempted.length} path(s) exempt${rendered}${own}`,
    );
  for (const f of report.findings)
    out.add(
      "layout",
      f.severity === "error" ? "skew" : "warn",
      `${e.label}: standard [${f.rule}] ${f.message}: ${f.fix}`,
      [`${e.slug}:${f.path}`],
    );
}

function argsOf(r: {
  url: string;
  headers: Record<string, string>;
}): [string, Record<string, string>] {
  return [r.url, r.headers];
}
