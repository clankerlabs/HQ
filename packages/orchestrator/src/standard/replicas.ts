import * as fs from "node:fs";
import * as path from "node:path";
import type { ReplicaDeclaration } from "../replicator/targets.ts";
import { renderTemplate } from "../init/init.ts";
import { templatePath, type StandardLike } from "./load.ts";

/**
 * The replicas pipeline of the `repo` standard: `replicas.yml`, rendered ONLY for a repository whose
 * `orchestrator.config.ts` declares at least one replica (`replicas`, the replicator design page). It is the one
 * rendered file whose body repeats: one job per replica, named after it. A template has no loop, so the
 * file is two templates, `replicas.yml.tpl` (the workflow around the jobs) and `replicas.job.yml.tpl`
 * (one job), and the job template is filled once per replica into the value `replicaJobs`.
 *
 * Nothing here reads a stored value or opens a connection: the jobs name the replica, its target, its
 * manifest and its declared values, and the composite action `.github/actions/replicator` does the rest
 * at run time.
 */
export const REPLICAS_WORKFLOW = ".github/workflows/replicas.yml";
const JOB_TEMPLATE = "replicas.job.yml.tpl";

/** The job template that sits beside the workflow template of the set's `replicas.yml` entry, or undefined when the set renders none. */
function jobTemplate(standard: StandardLike): string | undefined {
  const entry = standard.rendered.find((e) => e.path === REPLICAS_WORKFLOW);
  if (!entry) return undefined;
  return path.join(
    path.dirname(templatePath(standard, entry.template)),
    JOB_TEMPLATE,
  );
}

/** The text of the job template, for the digest the rendered file's header names (a changed job template is a changed render). */
export function jobTemplateText(standard: StandardLike): string {
  const file = jobTemplate(standard);
  return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

/**
 * A value that is put into a workflow. Declared values are checked where they are declared
 * (`replicaProblems`); what is left is what a workflow reads as an expression: `${{` in a string
 * would be evaluated by Actions, so a replica that carries one is refused here, at render time.
 */
function expressionProblem(where: string, text: string): string | undefined {
  return /\$\{\{|\}\}/.test(text)
    ? `${where} must not contain \`\${{\` or \`}}\`: a workflow would read it as an expression`
    : undefined;
}

/** `JSON.stringify` is a YAML double-quoted scalar: a name, a path or a display name goes in as one word. */
const scalar = (text: string): string => JSON.stringify(text);

export interface ReplicaRender {
  /** `true` when at least one replica is declared (the `when` of the workflow's entry), else empty. */
  replicas: string;
  /** The jobs, one per replica, indented as the workflow's `jobs:` block wants them; empty without replicas. */
  replicaJobs: string;
  problems: string[];
}

/** The two values the workflow template reads, from the declared replicas. Never throws: a replica it cannot render is a problem. */
export function renderReplicas(
  standard: StandardLike,
  replicas: readonly ReplicaDeclaration[] | undefined,
  values: Record<string, string>,
): ReplicaRender {
  if (!replicas?.length) return { replicas: "", replicaJobs: "", problems: [] };
  const file = jobTemplate(standard);
  // A set that does not render `replicas.yml` has nothing to fill: the declaration is the config's business.
  if (!file || !fs.existsSync(file))
    return { replicas: "", replicaJobs: "", problems: [] };
  const source = fs.readFileSync(file, "utf8");
  const problems: string[] = [];
  const jobs: string[] = [];
  for (const [i, r] of replicas.entries()) {
    const at = `replicas[${i}] (${r.name})`;
    for (const p of [
      expressionProblem(`${at}: manifest`, r.manifest),
      expressionProblem(`${at}: repository`, r.repository),
      ...(r.ownerName === undefined
        ? []
        : [expressionProblem(`${at}: ownerName`, r.ownerName)]),
    ])
      if (p) problems.push(p);
    const declared = Object.fromEntries(
      Object.entries(r.values ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    );
    jobs.push(
      renderTemplate(source, {
        ...values,
        replicaName: r.name,
        replicaRepository: scalar(r.repository),
        replicaManifest: scalar(r.manifest),
        replicaMode: r.mode,
        replicaOwnerName: r.ownerName === undefined ? "" : scalar(r.ownerName),
        replicaValues: scalar(JSON.stringify(declared)),
      }).replace(/\n+$/, ""),
    );
  }
  return {
    replicas: "true",
    replicaJobs: jobs.join("\n\n"),
    problems,
  };
}
