import * as fs from "node:fs";
import * as path from "node:path";
import { ENGINE_VERSION, parseVersion } from "../replica/engine-range.ts";
import { WRANGLER_VERSION } from "../infra/static-contract.ts";
export { WRANGLER_VERSION };
import { CONFIG_FILE } from "../fleet/repo-files.ts";
import { BASE_IMAGE_REF, docsPage, schemaId } from "../replica/replica.ts";
import { loadStandard, templatePath } from "../standard/load.ts";
import { FLEET_FILE } from "../fleet/fleet-file.ts";

/**
 * `orchestrator init [--dir <repo>] [--name <app>] [--zone <dns zone>]
 * [--profile static-site|worker|site-and-worker] [--account <id>] [--ref <sha>]
 * [--release <tag>]`: writes the files a repository owns — a dev-container
 * file with the orchestrator block and a `orchestrator.config.ts` for its
 * environments. It writes no workflow: a repository's pipelines are RENDERED files of a standard
 * (`standard sync`, and `init --profile <standard>` writes them with the rest), so there is one
 * way to have them and nothing here calls a workflow of another repository. A PROFILE adds
 * what a kind of repository needs: `static-site` a `static` publishing block in the
 * config, `worker` an edge Worker script and its `secrets`, `site-and-worker` both.
 * `--static` is `--profile static-site`; no profile at all is the bare config.
 *
 * The files are DATA (`packages/orchestrator/templates/init/*.tpl`), filled with
 * `%%name%%`; a line starting `%%?name%%` is kept only when that value is set (several in a row: all of them).
 * The verb never overwrites: if any file it would write exists, it writes
 * nothing and lists them.
 */

export const TEMPLATE_DIR = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "templates",
  "init",
);

/** Not a release: written into the workflow when `--ref` is absent, and refused by `orchestrator doctor` until it is replaced. */
export const UNPINNED = "REPLACE_WITH_RELEASE_SHA";

export const PROFILES = ["static-site", "worker", "site-and-worker"] as const;
export type InitProfile = (typeof PROFILES)[number];

export const PLACEHOLDER_ACCOUNT = "00000000000000000000000000000000";
const DEFAULT_ZONE = "example.com";

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const ZONE = /^[a-z0-9.-]+\.[a-z]{2,}$/;

export interface InitOptions {
  /** The repository's root. Created when it does not exist. */
  dir: string;
  /** The app's name; default: the directory's name, made lowercase and dashed. */
  name?: string | undefined;
  /** The DNS zone the stages' hostnames live in; default a placeholder. */
  zone?: string | undefined;
  /** What kind of repository this is: `static-site`, `worker` or `site-and-worker`. Default: the bare config. */
  profile?: string | undefined;
  /** An alias of `profile: "static-site"`. */
  static?: boolean | undefined;
  /** The Cloudflare account that holds the state (32 hex characters). */
  account?: string | undefined;
  /** The engine commit a standard's pipelines pin (`standard.values.engineRef`; 40 hex characters). */
  ref?: string | undefined;
  /** The release's name, written beside the pin (`v1.26.0`). */
  release?: string | undefined;
  /** A config template to write instead of the profile's (`standard init`: the one that declares the standard). */
  configTemplate?: string | undefined;
  /**
   * Skeletons by name, as absolute paths (`standard init` passes the set's `init` map): a name listed
   * here replaces the engine's. Default: the engine's `repo` set.
   */
  templates?: Readonly<Record<string, string>> | undefined;
  /** The standard the written config declares (`standard init`): the template's `%%standardProfile%%`, in a profile's config too. */
  standardProfile?: string | undefined;
}

export interface InitResult {
  ok: boolean;
  /** Files written, relative to `dir`. */
  written: string[];
  /** Files that already exist (every one is listed; nothing is written). */
  existing: string[];
  errors: string[];
  /** What to do next, in order. */
  next: string[];
  /** The values the files carry. */
  values: { name: string; zone: string; engineRange: string };
}

/** One forwarded port of a dev-container file: its label, number, whether it is public and the path probed after provision. */
export interface InitPort {
  label: string;
  port: number;
  public?: boolean | undefined;
  health?: string | undefined;
}

/** What a repository starts with when no port is named: one public `web` port on 3000. */
export const DEFAULT_PORTS: readonly InitPort[] = [
  { label: "web", port: 3000, public: true, health: "/" },
];

/** `{ "a": 1 }` on one line for one entry, one entry per line (indented under a key at `indent`) for several. */
function jsonObject(entries: string[], indent: number): string {
  if (entries.length === 0) return "{}";
  if (entries.length === 1) return `{ ${entries[0]} }`;
  const pad = " ".repeat(indent);
  return `{\n${entries.map((e) => `${pad}  ${e}`).join(",\n")}\n${pad}}`;
}

/**
 * The template values the dev-container file's ports are written from
 * (`forwardPorts`, `portsAttributes`, `customizations.orchestrator.ports`). The
 * FIRST port is the default one: it is served at the pod's own name.
 */
export function devcontainerPortValues(
  ports: readonly InitPort[],
  /** Write `"default": true` on the first port. `orchestrator init` leaves it implied (the first `forwardPorts` entry is the default). */
  explicitDefault = true,
): Record<"forwardPorts" | "portsAttributes" | "ports", string> {
  const routed = ports.map((p, i) => {
    const fields = [
      ...(p.public ? ['"public": true'] : []),
      ...(i === 0 && explicitDefault ? ['"default": true'] : []),
      ...(p.health !== undefined
        ? [`"health": ${JSON.stringify(p.health)}`]
        : []),
    ];
    return fields.length
      ? `${JSON.stringify(p.label)}: { ${fields.join(", ")} }`
      : undefined;
  });
  return {
    forwardPorts: `[${ports.map((p) => p.port).join(", ")}]`,
    portsAttributes: jsonObject(
      ports.map((p) => `"${p.port}": { "label": ${JSON.stringify(p.label)} }`),
      2,
    ),
    ports: jsonObject(
      routed.filter((r): r is string => r !== undefined),
      6,
    ),
  };
}

export function slugOf(dirName: string): string {
  const s = dirName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return /^[a-z]/.test(s) ? s.slice(0, 40).replace(/-+$/, "") : `app-${s}`;
}

/** `>=major.minor.0 <major+1.0.0` of the running engine: the range a new repository starts with. */
export function defaultEngineRange(version: string = ENGINE_VERSION): string {
  const v = parseVersion(version)!;
  return `>=${v.major}.${v.minor}.0 <${v.major + 1}.0.0`;
}

/** Fills `%%name%%`; drops a `%%?name%%` line whose value is unset. Throws on a name the template uses and the caller did not give. */
export function renderTemplate(
  text: string,
  values: Record<string, string | undefined>,
): string {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    let line = raw;
    // Each leading `%%?name%%` is a condition and all of them must hold: `%%?a%%%%?b%%` needs both.
    let kept = true;
    for (let cond = /^%%\?([A-Za-z][A-Za-z0-9]*)%%/.exec(line); cond; ) {
      if (!values[cond[1]!]) kept = false;
      line = line.slice(cond[0].length);
      cond = /^%%\?([A-Za-z][A-Za-z0-9]*)%%/.exec(line);
    }
    if (!kept) continue;
    out.push(
      line.replace(/%%([A-Za-z][A-Za-z0-9]*)%%/g, (_, k: string) => {
        const v = values[k];
        if (v === undefined)
          throw new Error(`template value \`${k}\` is not set`);
        return v;
      }),
    );
  }
  return out.join("\n");
}

/** The version of the static-site toolkit this engine's release carries (packages/orchestrator/src/deploy). */
export function toolkitVersion(): string {
  const file = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "..",
    "packages",
    "orchestrator",
    "src",
    "deploy",
    "package.json",
  );
  return (JSON.parse(fs.readFileSync(file, "utf8")) as { version: string })
    .version;
}

/** The skeletons of the engine's own set, as absolute paths. */
function setSkeletons(): Record<string, string> {
  const std = loadStandard("repo");
  return Object.fromEntries(
    Object.entries(std.init).map(([k, v]) => [k, templatePath(std, v)]),
  );
}

export function initRepo(opts: InitOptions): InitResult {
  const dir = path.resolve(opts.dir);
  const name = opts.name ?? slugOf(path.basename(dir));
  const zone = opts.zone ?? DEFAULT_ZONE;
  const engineRange = defaultEngineRange();
  const values = { name, zone, engineRange };
  const errors: string[] = [];
  if (!NAME.test(name))
    errors.push(
      `--name \`${name}\` must be lowercase letters, digits and dashes (at most 40), starting with a letter`,
    );
  if (!ZONE.test(zone))
    errors.push(`--zone \`${zone}\` is not a DNS zone (\`example.com\`)`);
  if (opts.account !== undefined && !/^[0-9a-f]{32}$/.test(opts.account))
    errors.push(
      `--account \`${opts.account}\` is not a Cloudflare account id (32 hex characters)`,
    );
  if (opts.ref !== undefined && !/^[0-9a-f]{40}$/.test(opts.ref))
    errors.push(
      `--ref \`${opts.ref}\` is not a commit (40 hex characters): the pipelines pin a release's commit, never a branch or a tag`,
    );
  if (
    opts.profile !== undefined &&
    !(PROFILES as readonly string[]).includes(opts.profile)
  )
    errors.push(
      `--profile \`${opts.profile}\` is not one of ${PROFILES.join(", ")}, nor a standard this engine knows (\`hq standard\`; \`--standards <dir>\` adds a set)`,
    );
  if (
    opts.static === true &&
    opts.profile !== undefined &&
    opts.profile !== "static-site"
  )
    errors.push(
      `--static is --profile static-site, which conflicts with --profile ${opts.profile}`,
    );
  if (errors.length)
    return { ok: false, written: [], existing: [], errors, next: [], values };

  const profile = (opts.profile ??
    (opts.static ? "static-site" : undefined)) as InitProfile | undefined;
  const withWorker = profile === "worker" || profile === "site-and-worker";

  const filled: Record<string, string | undefined> = {
    name,
    zone,
    engineRange,
    account: opts.account,
    accountOrPlaceholder: opts.account ?? PLACEHOLDER_ACCOUNT,
    standardProfile: opts.standardProfile,
    // The Worker's one module sits at worker/, a root folder no layout standard knows: the
    // config that declares a standard says so, with the reason, as the standard asks.
    standardExempt:
      opts.standardProfile !== undefined && withWorker
        ? '{ path: "worker", reason: "the edge Worker\'s one module, uploaded as it is (there is no build)" }'
        : "",
    baseImage: BASE_IMAGE_REF,
    schemaUrl: schemaId("devcontainer-customizations.v1.json"),
    docsPage: docsPage("devcontainer"),
    ...devcontainerPortValues(DEFAULT_PORTS, false),
    engineRef: opts.ref ?? UNPINNED,
    release: opts.release ?? (opts.ref ? "release" : "unpinned"),
    apiBoundary: withWorker
      ? "The Worker answers the API; this site is static files only."
      : "None: a browser-only static artifact. No API is deployed.",
  };
  const configTemplate = {
    "static-site": "orchestrator.config.static.ts.tpl",
    worker: "orchestrator.config.worker.ts.tpl",
    "site-and-worker": "orchestrator.config.site-and-worker.ts.tpl",
  } as const;
  const plan: [string, string][] = [
    [".devcontainer/devcontainer.json", "devcontainer.json.tpl"],
    [
      CONFIG_FILE,
      opts.configTemplate ??
        (profile ? configTemplate[profile] : "orchestrator.config.ts.tpl"),
    ],
    ...(withWorker
      ? ([["worker/index.mjs", "worker.mjs.tpl"]] as [string, string][])
      : []),
  ];

  const existing = plan
    .map(([rel]) => rel)
    .filter((rel) => fs.existsSync(path.join(dir, rel)));
  if (existing.length)
    return {
      ok: false,
      written: [],
      existing,
      errors: [
        `refusing to overwrite: ${existing.join(", ")} already exist${existing.length === 1 ? "s" : ""} in ${dir}. Nothing was written; move or delete ${existing.length === 1 ? "it" : "them"} to scaffold again, or edit ${existing.length === 1 ? "it" : "them"} by hand.`,
      ],
      next: [],
      values,
    };

  // A skeleton the set names wins over the engine's file of the same name.
  const skeletons = opts.templates ?? setSkeletons();
  const rendered = plan.map(([rel, tpl]) => [
    rel,
    renderTemplate(
      fs.readFileSync(skeletons[tpl] ?? path.join(TEMPLATE_DIR, tpl), "utf8"),
      filled,
    ),
  ]) as [string, string][];
  for (const [rel, text] of rendered) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text, { flag: "wx" });
  }

  const next: string[] = [];
  // Only a config that declares a standard carries the engine pin (`standard.values.engineRef`).
  if (!opts.ref && opts.standardProfile !== undefined)
    next.push(
      `pin the engine: set \`standard.values.engineRef\` in orchestrator.config.ts (it holds ${UNPINNED}) to the 40-character commit of the release you run, then run \`hq standard sync --write\`; \`hq doctor\` refuses the placeholder`,
    );
  if (!opts.zone)
    next.push(
      `replace the placeholder zone ${DEFAULT_ZONE} with your DNS zone in orchestrator.config.ts`,
    );
  if (!opts.account)
    next.push(
      profile
        ? `replace the placeholder account ${PLACEHOLDER_ACCOUNT} with the Cloudflare account that holds your state (orchestrator.config.ts)`
        : 'add `state: { accountId: "<account>" }` to orchestrator.config.ts so a token for another account is refused',
    );
  if (withWorker)
    next.push(
      "store the Worker's secrets: put `zoneId=<your DNS zone's id>` in a private file (`chmod 600`) and run `hq infra secrets ensure --config orchestrator.config.ts --stage staging --values-file <file>` (`sessionKey` is generated); `hq infra secrets check` lists what a stage still lacks",
    );
  next.push(
    "replace `image` in .devcontainer/devcontainer.json with the image your own CI builds",
    "run `hq doctor --dir .` to check the files agree",
    "run `hq validate .devcontainer/devcontainer.json --host <host>` and `hq infra diff --config orchestrator.config.ts --stage staging`",
    `add the repository to the host owner's fleet file (\`${FLEET_FILE}\`) to give it containers`,
  );
  if (opts.standardProfile === undefined)
    next.push(
      "to run the stages' pipelines from GitHub Actions, have the repository declare a standard and render them: `hq init --profile repo` in a new repository writes them with the rest, and an existing one follows docs/standard.md (`standard.values.deploy: true` renders the release and the stage workflows)",
    );
  return {
    ok: true,
    written: rendered.map(([rel]) => rel),
    existing: [],
    errors: [],
    next,
    values,
  };
}

export function renderInit(r: InitResult): string {
  if (!r.ok) return r.errors.map((e) => `error: ${e}`).join("\n");
  return [
    `wrote ${r.written.length} file(s) for ${r.values.name}:`,
    ...r.written.map((f) => `  ${f}`),
    "next:",
    ...r.next.map((n, i) => `  ${i + 1}. ${n}`),
  ].join("\n");
}
