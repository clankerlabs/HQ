import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { REPLICA } from "../replica.js";
import { UNPINNED, renderTemplate, slugOf } from "../init.js";
import { ENVIRONMENT_NAME, SECRET_NAME } from "../schema/standard.js";
import type { ReplicaDeclaration } from "../replicator-config.js";
import { templatePath, type StandardLike } from "./load.js";
import {
  REPLICAS_WORKFLOW,
  jobTemplateText,
  renderReplicas,
} from "./replicas.js";

/**
 * The `rendered` tier: files a set renders with the repository's values. A set declares the values its
 * templates read (`values` in the standard), a repository sets them (`standard.values`), and the file a
 * repository holds is the render byte for byte, headed by the set, its version and the template's digest,
 * unless the repository took the path over (`standard.own`).
 */

/** What a repository declares: a word or a flag per value. */
export type DeclaredValues = Readonly<Record<string, string | boolean>>;

interface ValueProblem {
  name: string;
  message: string;
}

export interface ResolveOptions {
  /** The repository's folder: the `name` built-in is its slug unless `name` is given. */
  dir: string;
  name?: string | undefined;
  /** What the repository declares (`standard.values`). */
  declared?: DeclaredValues | undefined;
  /** Values the caller already knows (`sync` passes `ref`, `release`, `typescript`, `packageManager`): beneath the declared ones. */
  builtins?: Record<string, string> | undefined;
  /** A commit value nobody set renders as the placeholder `init` writes, for a caller that tells the person to pin it. */
  lenient?: boolean | undefined;
  /** The config's `replicas`: `replicas.yml` is rendered when there is at least one, one job each. Not a `standard.values` entry: it is read from the config's own block. */
  replicas?: readonly ReplicaDeclaration[] | undefined;
}

export interface ResolvedValues {
  values: Record<string, string>;
  problems: ValueProblem[];
}

const COMMIT = /^[0-9a-f]{40}$/;
const ACCOUNT = /^[0-9a-f]{32}$/i;

/** Why `v` is not a `d`, or undefined when it is. */
function wrongType(
  d: StandardLike["values"][string],
  v: string | boolean,
): string | undefined {
  switch (d.type) {
    case "boolean":
      return typeof v === "boolean" ? undefined : "must be true or false";
    case "enum":
      return typeof v === "string" && (d.options ?? []).includes(v)
        ? undefined
        : `must be one of ${(d.options ?? []).join(", ")}`;
    case "commit":
      // The placeholder `init` writes is a state of its own: the files render with it and `doctor` refuses it.
      return typeof v === "string" && (COMMIT.test(v) || v === UNPINNED)
        ? undefined
        : "must be a commit (40 hex characters)";
    case "account":
      return typeof v === "string" && ACCOUNT.test(v)
        ? undefined
        : "must be an account id (32 hex characters)";
    case "environment":
      // Empty: no environment. A name is put into a workflow's YAML as it is, so it holds no YAML.
      return typeof v === "string" && (v === "" || ENVIRONMENT_NAME.test(v))
        ? undefined
        : "must be a GitHub environment name (letters, digits, spaces, dots, dashes and underscores)";
    case "secret":
      return typeof v === "string" && SECRET_NAME.test(v)
        ? undefined
        : "must be a secret name (capital letters, digits and underscores)";
    default:
      return typeof v === "string" ? undefined : "must be a string";
  }
}

/**
 * The values a set's templates read: the built-ins, then the set's declared defaults, then what the
 * repository declares. A name the repository sets that the set does not declare, a value of the wrong
 * type and a value with neither a default nor a declaration are problems, each named.
 */
export function resolveValues(
  standard: StandardLike,
  opts: ResolveOptions,
): ResolvedValues {
  const values: Record<string, string> = {
    name: opts.name ?? slugOf(path.basename(path.resolve(opts.dir))),
    engineRepo: REPLICA.engineRepository,
    // The branch whose deploys are production is the set's convention, read by the templates too.
    productionBranch: standard.conventions?.productionBranch ?? "main",
    ...opts.builtins,
  };
  const problems: ValueProblem[] = [];
  const decls = standard.values ?? {};
  const declared = opts.declared ?? {};
  for (const name of Object.keys(declared))
    if (!(name in decls) && !(name in values))
      problems.push({
        name,
        message: `\`standard.values.${name}\` is not a value of the ${standard.id} standard (it declares: ${Object.keys(decls).join(", ") || "none"})`,
      });
  for (const [name, d] of Object.entries(decls)) {
    const given = declared[name];
    if (given !== undefined) {
      const bad = wrongType(d, given);
      if (bad) problems.push({ name, message: `\`${name}\` ${bad}` });
      else values[name] = String(given);
    } else if (d.default !== undefined) values[name] = String(d.default);
    // A repository that is the engine runs it from its own commit: there is no older pin to name.
    else if (name === "engineRef" && declared.engineSelf === true)
      values[name] = "";
    else if (opts.lenient && d.type === "commit") values[name] = UNPINNED;
    else
      problems.push({
        name,
        message: `\`${name}\` is not set (${d.why}): declare it as \`standard.values.${name}\``,
      });
  }
  // The CI runs on a push to the production branch by itself only where nothing else calls it there: the
  // release workflow (`deploy`) calls it for the same commit, so a second trigger would run the suite twice.
  values.ciPushTrigger = values.deploy === "true" ? "" : "true";
  // A release starts on a push or on its timer, never both.
  values.deployOnPush = values.deployCron ? "" : "true";
  // A job that runs a stage asks for the run's identity only where a stage signs in with it.
  values.stageIdentity = values.idToken === "true" ? "true" : "";
  // The CI mints the engine's read token from the state token only where the CI can read that
  // token: not when it is kept in an environment, which a CI run never enters.
  values.ciHostApp = values.environment ? "" : (values.hostApp ?? "");
  // The commit the pipelines check the engine out at: the pin, or the commit the run is on.
  const self = values.engineSelf === "true";
  values.engineCheckoutRef = self
    ? "${{ github.sha }}"
    : (values.engineRef ?? "");
  // The repository the engine is checked out of: the one the workflow runs in when it IS the engine (a copy
  // of it under another owner or name has no commit upstream), else the engine's repository.
  values.engineCheckoutRepo = self
    ? "${{ github.repository }}"
    : (values.engineRepo ?? "");
  // The token that reads the engine: the repository's own, or the one the host app mints when there is a host app.
  values.engineTokenExpr = values.hostApp
    ? "secrets.FACTORY_GITHUB_TOKEN || steps.engine_app.outputs.token || github.token"
    : "secrets.FACTORY_GITHUB_TOKEN || github.token";
  // The same two for the CI, which has the host app's step only where `ciHostApp` keeps it (a pull request
  // never mints it, so the repository's own token is the fallback).
  values.ciEngineTokenExpr = values.ciHostApp
    ? "secrets.FACTORY_GITHUB_TOKEN || steps.engine_app.outputs.token || github.token"
    : "secrets.FACTORY_GITHUB_TOKEN || github.token";
  values.ciGitTokenExpr = values.ciHostApp
    ? "steps.engine_app.outputs.token || secrets.FACTORY_GITHUB_TOKEN"
    : "secrets.FACTORY_GITHUB_TOKEN";
  // The publish pipeline: a package released from a public copy is checked out under `copy/` and published from
  // there; one released from this repository's own tree is built here (`publishOwn`), by the root scripts named.
  values.publishOwn = values.publishCopy ? "" : "true";
  values.publishPath = values.publishCopy
    ? `copy/${values.publishDir ?? ""}`
    : (values.publishDir ?? "");
  values.engineGitTokenExpr = values.hostApp
    ? "steps.engine_app.outputs.token || secrets.FACTORY_GITHUB_TOKEN"
    : "secrets.FACTORY_GITHUB_TOKEN";
  // The replicas pipeline, last: its jobs read the values above. Its switch and its jobs come from the config's
  // `replicas`, never from a declared value (a `standard.values.replicas` is refused above as a name the set does not declare).
  // `replicasOnTag` is a boolean value, and a template condition reads a non-empty string: false is emptied here.
  values.replicasOnTag = values.replicasOnTag === "false" ? "" : "true";
  const replicated = renderReplicas(standard, opts.replicas, values);
  values.replicas = replicated.replicas;
  values.replicaJobs = replicated.replicaJobs;
  for (const message of replicated.problems)
    problems.push({ name: "replicas", message });
  return { values, problems };
}

/** The comment leader of a file by its extension; a format with no comments carries no header. */
function leader(file: string): string | undefined {
  const ext = path.extname(file).toLowerCase();
  if ([".yml", ".yaml", ".sh", ".toml", ".env"].includes(ext)) return "#";
  if ([".ts", ".js", ".mjs", ".cjs", ".tsx"].includes(ext)) return "//";
  return undefined;
}

/** The first twelve hex characters of the template's digest: what the header names, so a changed template changes the render. */
export function templateDigest(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** The header a rendered file carries (two comment lines), or none for a format that has no comments. */
function header(
  file: string,
  standard: StandardLike,
  template: string,
  text: string,
): string {
  const c = leader(file);
  if (!c) return "";
  return `${c} orchestrator standard ${standard.id}@${standard.version}, template ${template.split("/").pop()} ${templateDigest(text)}\n${c} Rendered: change \`standard.values\`, layer a template in your set, or list this path under \`standard.own\` with a reason.\n`;
}

export interface RenderedFile {
  path: string;
  text: string;
  why: string;
}

/** What one entry of the set renders to for these values: the header, then the template filled in. */
export function renderEntry(
  standard: StandardLike,
  entry: StandardLike["rendered"][number],
  values: Record<string, string>,
): RenderedFile {
  const source = fs.readFileSync(
    templatePath(standard, entry.template),
    "utf8",
  );
  const body = renderTemplate(source, values);
  // The replicas workflow is two templates: a change to the job template is a change of the render too.
  const digested =
    entry.path === REPLICAS_WORKFLOW
      ? source + jobTemplateText(standard)
      : source;
  const head = header(entry.path, standard, entry.template, digested);
  // A script's `#!` stays the first line.
  const text = body.startsWith("#!")
    ? body.replace(/^(#![^\n]*\n)/, `$1${head}`)
    : `${head}${body}`;
  return { path: entry.path, text, why: entry.why };
}

/** The first line at which `have` differs from `want`, for a finding that says where. */
export function firstDifference(want: string, have: string): string {
  const a = want.split("\n");
  const b = have.split("\n");
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++)
    if (a[i] !== b[i])
      return `line ${i + 1}: expected \`${(a[i] ?? "(end of file)").slice(0, 80)}\`, found \`${(b[i] ?? "(end of file)").slice(0, 80)}\``;
  return "the files are identical";
}

/**
 * The entries of the set's `rendered` list that apply to a repository: one with a `when` is rendered
 * only when that boolean value is true. A path the set names but does not render is not required.
 */
export function activeRendered(
  standard: StandardLike,
  values: Record<string, string>,
): StandardLike["rendered"] {
  return standard.rendered.filter((e) => !e.when || values[e.when] === "true");
}
