import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { FLEET_DIR, FLEET_FILE } from "./fleet/fleet-file.js";
import { HOST_ID } from "./init-host.js";
import { renderTemplate, TEMPLATE_DIR, UNPINNED } from "./init.js";
import { REPLICA, docsPage } from "./replica.js";

/**
 * `hq init workflow --host <id> [--dir <repo>] [--ref <sha>] [--release <tag>]` writes
 * `orchestrator.yml` in `.github/workflows` of the repository that holds the HQ: the host's caller, one
 * job that calls the engine's reusable workflow with the actions a person runs from the Actions tab.
 *
 * It is written ONCE and is the host owner's from then on: a host and its pods are the one thing a
 * standard does not render (docs/standard.md), so nothing re-renders or checks this file against a
 * template later. What the verb saves is the hand copy: the two pins (`uses:` and `orchestrator_ref`)
 * are one commit, filled from the release the engine checkout runs (`engine-pin.ts`), or the
 * placeholder `hq doctor` names when there is none. Never overwrites.
 */
export const WORKFLOW_FILE = path.join(
  ".github",
  "workflows",
  "orchestrator.yml",
);

export interface InitWorkflowOptions {
  /** The repository's root: the folder that holds `.github/` and the HQ (`.hq/`). */
  dir: string;
  /** The host's id: `host: ./hosts/<id>.yml`, relative to the fleet file. */
  host?: string | undefined;
  /** The engine commit both pins name. Unset: the placeholder. */
  ref?: string | undefined;
  /** The release tag that commit is, written as a comment beside each pin. */
  release?: string | undefined;
}

export interface InitWorkflowResult {
  ok: boolean;
  /** The file written, relative to `dir`. */
  written: string[];
  errors: string[];
  next: string[];
}

const COMMIT = /^[0-9a-f]{40}$/;

/** The caller's text for a host and an engine pin. */
export function renderWorkflow(o: {
  host: string;
  ref?: string | undefined;
  release?: string | undefined;
}): string {
  const ref = o.ref ?? UNPINNED;
  return renderTemplate(
    fs.readFileSync(path.join(TEMPLATE_DIR, "orchestrator.yml.tpl"), "utf8"),
    {
      docsPage: docsPage("quickstart"),
      engineRepository: REPLICA.engineRepository,
      ref,
      releaseComment: o.release && ref !== UNPINNED ? ` # ${o.release}` : "",
      host: `./hosts/${o.host}.yml`,
    },
  );
}

export function initWorkflow(opts: InitWorkflowOptions): InitWorkflowResult {
  const errors: string[] = [];
  const fail = (): InitWorkflowResult => ({
    ok: false,
    written: [],
    errors,
    next: [],
  });
  const host = opts.host ?? "";
  if (!HOST_ID.test(host))
    errors.push(
      "--host is required: the id of the host spec `.hq/hosts/<id>.yml` (lowercase letters, digits and dashes, at most 32, starting with a letter)",
    );
  if (opts.ref !== undefined && !COMMIT.test(opts.ref))
    errors.push(
      `--ref \`${opts.ref}\` is not a 40-character commit: the reusable workflow refuses anything else, because a branch or a tag would run whatever it points at that day`,
    );
  if (errors.length) return fail();

  const dir = path.resolve(opts.dir);
  const file = path.join(dir, WORKFLOW_FILE);
  if (fs.existsSync(file)) {
    errors.push(
      `refusing to overwrite: ${WORKFLOW_FILE} already exists in ${dir}. Nothing was written; it is yours, so change its pins or its host by hand.`,
    );
    return fail();
  }
  const text = renderWorkflow({ host, ref: opts.ref, release: opts.release });
  // Never write a file GitHub would not load: the template is ours, so this guards the template.
  yaml.parse(text);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { flag: "wx" });

  const hq = path.join(dir, FLEET_DIR);
  const next: string[] = [];
  if (opts.ref === undefined)
    next.push(
      `pin the engine: put the 40-character commit of the release you run in place of ${UNPINNED}, on the \`uses:\` line and in \`orchestrator_ref\` (or write the file again with --ref <sha> --release <tag>)`,
    );
  if (!fs.existsSync(path.join(hq, "hosts", `${host}.yml`)))
    next.push(
      `create the host spec it names, \`${path.join(FLEET_DIR, "hosts", `${host}.yml`)}\`: \`hq init host --id ${host} --profile ssh|hetzner|aws --zone <dns zone> --dir ${FLEET_DIR}\``,
    );
  if (!fs.existsSync(path.join(hq, FLEET_FILE)))
    next.push(
      `the pod actions read the fleet file \`${path.join(FLEET_DIR, FLEET_FILE)}\`: \`hq init fleet --host ${host} --repo <owner/name> --users <login> --dir ${FLEET_DIR}\``,
    );
  next.push(
    "store the state token as the Actions secret `REPLICATOR_STATE_TOKEN` (Settings, Secrets and variables, Actions), then commit and push the file: it shows in the Actions tab as Orchestrator",
  );
  return { ok: true, written: [WORKFLOW_FILE], errors: [], next };
}

export function renderInitWorkflow(r: InitWorkflowResult): string {
  if (!r.ok) return r.errors.map((e) => `error: ${e}`).join("\n");
  return [
    `wrote ${r.written.join(", ")}`,
    "next:",
    ...r.next.map((n, i) => `  ${i + 1}. ${n}`),
  ].join("\n");
}
