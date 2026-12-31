import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { renderTemplate, TEMPLATE_DIR } from "./init.ts";
import { HOST_ID } from "./init-host.ts";
import { REPLICA, docsPage, schemaId } from "../replica/replica.ts";
import {
  FleetSchema,
  memberName,
  normaliseRepoUrl,
  POD_WORKSPACE_DIR,
  type Fleet,
} from "../schema/fleet.ts";
import { GITHUB_LOGIN_PATTERN, GITHUB_REPO_PATTERN } from "../schema/refs.ts";
import { syncHq } from "../standard/hq.ts";
import { WORKFLOW_FILE } from "./init-workflow.ts";
import {
  FLEET_DIR,
  FLEET_FILE,
  FLEET_FILE_TEMPLATE,
  FLEET_SCHEMA_FILE,
} from "../fleet/fleet-file.ts";

/**
 * `orchestrator init fleet --host <id> --repo <owner/name>[@<ref>] … [--workspace …]
 * [--default <owner/name>] (--users <login,…> | --org <organisation>) [--dir <folder>]`
 * writes `<dir>/factory.yml` (`dir` is the HQ folder, `.hq` by default): the fleet file of a host that gives each
 * engineer a pod — one `repos[]` entry per repository (a workspace entry has no
 * container), who may hold a pod on each, and the pod's first repository.
 * It is checked against the fleet schema before it is written, never
 * overwrites, and ends with what a person still has to do, derived from what
 * was written and from the host spec beside it. The folder that holds the
 * fleet file is the HQ, so the HQ's files are laid down beside it (the rules
 * file, the link, the default skills: `standard/hq.ts`), none overwritten.
 *
 * The file is DATA (`templates/init/factory.yml.tpl` + `repo.yml.tpl`).
 * Nothing is pinned to a commit (a branch is resolved at every sync) and no ssh
 * port is written: ports follow the entries' positions.
 */
export const DEFAULT_REF = "main";

export interface InitFleetOptions {
  /** The folder the file lands in (and where `hosts/<id>.yml` is looked for). */
  dir: string;
  /** The host's id: `host: ./hosts/<id>.yml`. */
  host?: string | undefined;
  /** `owner/name` or `owner/name@ref`: the repositories that get a container. */
  repos?: readonly string[] | undefined;
  /** `owner/name` or `owner/name@ref`: repositories that are cloned and get no container. */
  workspaces?: readonly string[] | undefined;
  /** The container repository a fresh pod shows first. Default: the first `repos`. */
  default?: string | undefined;
  /** Logins that may hold a pod. */
  users?: readonly string[] | undefined;
  /** A GitHub organisation whose members may hold a pod. */
  org?: string | undefined;
  /** Several repositories and no server yet: the file names no host (`setup host` adds the line). */
  noHost?: boolean | undefined;
  /** Write nothing: the text is in the result. */
  dryRun?: boolean | undefined;
}

export interface InitFleetResult {
  ok: boolean;
  /** The file written, relative to `dir`. */
  written: string[];
  errors: string[];
  next: string[];
  /** The file's text (absent on a refusal). */
  text?: string;
  /** What the file parses to (absent on a refusal). */
  fleet?: Fleet;
}

interface Entry {
  arg: string;
  slug: string;
  url: string;
  ref: string;
  workspace: boolean;
}

/** `owner/name[@ref]`: the slug is the engine's own pattern; the ref is checked by the fleet schema. */
function parseEntry(
  arg: string,
  workspace: boolean,
  flag: string,
  errors: string[],
): Entry | undefined {
  const at = arg.indexOf("@");
  const slug = at === -1 ? arg : arg.slice(0, at);
  const ref = at === -1 ? DEFAULT_REF : arg.slice(at + 1);
  if (!GITHUB_REPO_PATTERN.test(slug) || slug.endsWith(".git")) {
    errors.push(
      `${flag} \`${arg}\` is not a repository: write \`owner/name\` or \`owner/name@ref\``,
    );
    return undefined;
  }
  if (ref === "") {
    errors.push(`${flag} \`${arg}\` has an empty ref after \`@\``);
    return undefined;
  }
  return { arg, slug, url: normaliseRepoUrl(slug)!.url, ref, workspace };
}

/** A YAML scalar: plain when it is made of safe characters, a double-quoted string otherwise. */
function scalar(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)
    ? value
    : JSON.stringify(value);
}

export function initFleet(opts: InitFleetOptions): InitFleetResult {
  const errors: string[] = [];
  const fail = (): InitFleetResult => ({
    ok: false,
    written: [],
    errors,
    next: [],
  });

  const host = opts.host ?? "";
  if (opts.noHost !== true && !HOST_ID.test(host))
    errors.push(
      "--host is required: the id of the host spec `hosts/<id>.yml` (lowercase letters, digits and dashes, at most 32, starting with a letter)",
    );

  const repoArgs = opts.repos ?? [];
  if (repoArgs.length === 0)
    errors.push(
      "--repo is required: at least one repository that gets a container (`--repo owner/name[@ref]`, repeated or comma-separated)",
    );
  const entries: Entry[] = [];
  for (const a of repoArgs) {
    const e = parseEntry(a, false, "--repo", errors);
    if (e) entries.push(e);
  }
  for (const a of opts.workspaces ?? []) {
    const e = parseEntry(a, true, "--workspace", errors);
    if (e) entries.push(e);
  }
  const seen = new Set<string>();
  for (const e of entries) {
    const key = e.slug.toLowerCase();
    if (seen.has(key))
      errors.push(
        `\`${e.slug}\` is listed twice: one entry per repository (a repository is a container or a workspace clone, not both)`,
      );
    seen.add(key);
  }

  const containers = entries.filter((e) => !e.workspace);
  let defaultUrl = containers[0]?.url;
  if (opts.default !== undefined) {
    const want = opts.default.toLowerCase();
    const found = containers.find((e) => e.slug.toLowerCase() === want);
    if (found) defaultUrl = found.url;
    else
      errors.push(
        `--default \`${opts.default}\` is not one of the --repo entries (the first repository a pod shows is one that has a container)`,
      );
  }

  const users = (opts.users ?? []).map((u) => u.trim());
  if (users.length && opts.org !== undefined)
    errors.push(
      "--users and --org are alternatives: name the logins that may hold a pod, or the organisation whose members may, not both",
    );
  else if (!users.length && opts.org === undefined)
    errors.push(
      "--users or --org is required: a fleet entry says who may hold a pod (`--users a,b` or `--org <organisation>`)",
    );
  for (const u of users)
    if (!GITHUB_LOGIN_PATTERN.test(u))
      errors.push(`--users \`${u}\` is not a GitHub login`);
  if (opts.org !== undefined && !GITHUB_LOGIN_PATTERN.test(opts.org))
    errors.push(`--org \`${opts.org}\` is not a GitHub organisation`);
  if (errors.length) return fail();

  const dir = path.resolve(opts.dir);
  const file = path.join(dir, FLEET_FILE);
  if (fs.existsSync(file)) {
    errors.push(
      `refusing to overwrite: ${FLEET_FILE} already exists in ${dir}. Nothing was written; add the repository to it by hand.`,
    );
    return fail();
  }

  const access =
    opts.org !== undefined
      ? `{ github: { org: ${opts.org} } }`
      : `{ github: { users: [${users.join(", ")}] } }`;
  const repoTemplate = fs.readFileSync(
    path.join(TEMPLATE_DIR, "repo.yml.tpl"),
    "utf8",
  );
  const text = renderTemplate(
    fs.readFileSync(path.join(TEMPLATE_DIR, FLEET_FILE_TEMPLATE), "utf8"),
    {
      docsPage: docsPage("fleet"),
      schemaUrl: schemaId(FLEET_SCHEMA_FILE),
      host: opts.noHost === true ? undefined : `./hosts/${host}.yml`,
      default: defaultUrl!,
      repos: entries
        .map((e) =>
          renderTemplate(repoTemplate, {
            url: e.url,
            ref: scalar(e.ref),
            workspace: e.workspace ? "1" : undefined,
            workspaceDir: POD_WORKSPACE_DIR,
            name: memberName(e.url),
            access,
          }).replace(/\n+$/, ""),
        )
        .join("\n"),
    },
  );

  // Never write a file the engine would then refuse.
  const parsed = FleetSchema.safeParse(yaml.parse(text));
  if (!parsed.success) {
    for (const i of parsed.error.issues) {
      const at = i.path[0] === "repos" ? entries[Number(i.path[1])] : undefined;
      const where = at ? ` (${at.arg})` : "";
      errors.push(`${i.path.join(".") || "(file)"}${where}: ${i.message}`);
    }
    return fail();
  }
  if (opts.dryRun === true)
    return {
      ok: true,
      written: [],
      errors: [],
      next: [],
      text,
      fleet: parsed.data,
    };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text, { flag: "wx" });
  // The folder is now the HQ (it holds the fleet file): it also gets the rules file, the
  // link and the default skills, so an agent started here can work on every repository
  // listed. Nothing that exists is overwritten (`standard/hq.ts`).
  const hq = syncHq({ dir, write: true });
  // The rules file tells an agent to run `pnpm hq …`: this folder needs that script. It runs
  // the engine's checkout beside this folder's repository (never overwritten when one exists).
  const wroteScript = writeOrchestratorScript(dir);
  return {
    ok: true,
    written: [
      FLEET_FILE,
      ...hq.created,
      ...(wroteScript ? ["package.json"] : []),
    ],
    errors: [],
    next: [
      ...(wroteScript
        ? [
            `check out the engine beside the repository that holds this folder (\`${REPLICA.engineRepository}\` as \`../${engineFolder()}\`) and install it there (\`pnpm install --frozen-lockfile\`): the \`hq\` script of \`package.json\` runs it, so \`pnpm hq fleet list\` works here`,
          ]
        : []),
      imagesStep(),
      ...nextSteps(parsed.data, entries, opts.dir, dir, host),
      ...hq.next,
    ],
    fleet: parsed.data,
  };
}

/**
 * What a person does about the HQ's own images before the first host. An HQ is a repository of its own, which
 * holds the workflow folder GitHub reads, so the pipeline is that repository's.
 */
function imagesStep(): string {
  return "build the HQ's own images before the first host: add the `images.yml` workflow to the repository that holds this HQ (`hq standard sync` renders it for a repository that declares `standard.values.images: true`) and run it once";
}

/** The folder the engine's checkout has beside the HQ's repository: the last segment of its repository. */
function engineFolder(): string {
  return REPLICA.engineRepository.split("/").pop() ?? "engine";
}

/** `package.json` with the `hq` script, written only when the folder has none. */
function writeOrchestratorScript(dir: string): boolean {
  const file = path.join(dir, "package.json");
  if (fs.existsSync(file)) return false;
  const doc = {
    name:
      path
        .basename(path.resolve(dir))
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, "-") || "hq",
    private: true,
    scripts: {
      hq: `node ../../${engineFolder()}/packages/hq/bin/hq.mjs`,
    },
  };
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { flag: "wx" });
  return true;
}

/** Does the host spec file hold a `gateway:` block? `undefined` when there is no readable spec beside the fleet. */
function hostHasGateway(specFile: string): boolean | undefined {
  if (!fs.existsSync(specFile)) return undefined;
  try {
    const raw = yaml.parse(fs.readFileSync(specFile, "utf8")) as unknown;
    const gateway =
      typeof raw === "object" && raw !== null
        ? (raw as Record<string, unknown>).gateway
        : undefined;
    return typeof gateway === "object" && gateway !== null;
  } catch {
    return undefined;
  }
}

/** What is left for a person, derived from the file that was written and the host spec beside it. */
function nextSteps(
  fleet: Fleet,
  entries: readonly Entry[],
  dirArg: string,
  dir: string,
  host: string,
): string[] {
  const next: string[] = [];
  const containers = entries.filter((e) => !e.workspace);
  next.push(
    `give each repository that gets a container a dev-container file, committed at the ref its entry names: \`hq init devcontainer --dir <checkout>\` in ${containers.map((e) => `\`${e.slug}\``).join(", ")} (a fleet entry whose file is missing is refused)`,
  );
  const specFile = path.join(dir, "hosts", `${host}.yml`);
  if (!fs.existsSync(specFile))
    next.push(
      `create the host spec the file names, \`${path.join(dirArg, "hosts", `${host}.yml`)}\`: \`hq init host --profile ssh|hetzner|aws --id ${host} --zone <dns zone> --dir ${dirArg}\``,
    );
  next.push(
    `check it: \`hq validate ${path.join(dirArg, FLEET_FILE)}\` (add \`--offline\` when there is no network: it then reads no repository)`,
  );
  // The host's workflow sits in the repository that holds the HQ (the folder above `.hq`).
  if (
    path.basename(dir) === FLEET_DIR &&
    !fs.existsSync(path.join(path.dirname(dir), WORKFLOW_FILE))
  )
    next.push(
      `write the host's workflow, which runs every host and pod action from the Actions tab: \`hq init workflow --host ${host} --dir ${path.join(dirArg, "..")}\` (both pins the release this engine checkout runs)`,
    );
  if (hostHasGateway(specFile)) {
    const byOrg = fleet.repos[0]?.access.github?.org !== undefined;
    next.push(
      `install the host's GitHub App on ${entries.length === 1 ? "the repository" : "every repository listed"}${byOrg ? " (with Members read, because access names an organisation)" : ""}: people sign in with push access to one of them`,
    );
  }
  return next;
}

export function renderInitFleet(r: InitFleetResult): string {
  if (!r.ok) return r.errors.map((e) => `error: ${e}`).join("\n");
  const hqFiles = r.written.filter((f) => f !== FLEET_FILE);
  return [
    `wrote ${FLEET_FILE}`,
    ...(hqFiles.length
      ? [
          "wrote the HQ's files (the rules and the skills an agent reads here; nothing was overwritten):",
          ...hqFiles.map((f) => `  ${f}`),
        ]
      : []),
    "next:",
    ...r.next.map((n, i) => `  ${i + 1}. ${n}`),
  ].join("\n");
}
