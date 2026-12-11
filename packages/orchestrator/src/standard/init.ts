import * as fs from "node:fs";
import * as path from "node:path";
import {
  initRepo,
  type InitOptions,
  type InitProfile,
  type InitResult,
} from "../init.js";
import { loadStandard, templatePath, type LoadedStandard } from "./load.js";
import { standardSync } from "./sync.js";

/**
 * `orchestrator init --profile <standard>`: what `init` writes (the dev-container file and the
 * environments config) plus the files the standard starts a repository with (its rendered
 * pipelines among them), and a config that declares the standard. Never overwrites: if any file of either set
 * exists nothing is written. `repo` is the engine's own; a distribution's or a repository's
 * set (`--standards <dir>`) works the same way. `environments` is a kind of repository
 * (`static-site`, `worker`, `site-and-worker`): the config is then that profile's, and
 * declares the standard too; without it the config is the bare one the standard writes.
 */
export function initStandard(
  opts: InitOptions,
  standardOrId: string | LoadedStandard,
  searchDirs?: readonly string[],
  environments?: InitProfile,
): InitResult {
  const standard =
    typeof standardOrId === "string"
      ? loadStandard(standardOrId, searchDirs)
      : standardOrId;
  const dir = path.resolve(opts.dir);
  const clash = standard.files
    .map((f) => f.path)
    .filter((rel) => fs.existsSync(path.join(dir, rel)));
  if (clash.length)
    return {
      ok: false,
      written: [],
      existing: clash,
      errors: [
        `refusing to overwrite: ${clash.join(", ")} already exist${clash.length === 1 ? "s" : ""} in ${dir}. Nothing was written; run \`orchestrator standard adopt\` to bring an existing tree to the standard.`,
      ],
      next: [],
      values: { name: "", zone: "", engineRange: "" },
    };
  const r = initRepo({
    ...opts,
    profile: environments,
    static: false,
    ...(environments === undefined
      ? { configTemplate: "orchestrator.config.standard.ts.tpl" }
      : {}),
    standardProfile: standard.id,
    templates: Object.fromEntries(
      Object.entries(standard.init).map(([k, v]) => [
        k,
        templatePath(standard, v),
      ]),
    ),
  });
  if (!r.ok) return r;
  const synced = standardSync({
    dir,
    standard,
    name: r.values.name,
    ref: opts.ref,
    release: opts.release,
    write: true,
  });
  const kinds = standard.units.map((u) => u.kind);
  return {
    ...r,
    written: [...r.written, ...synced.created],
    next: [
      ...r.next,
      `add a unit with ${kinds.map((k) => `\`orchestrator standard new ${k} <name>\``).join(" or ")}, then \`${standard.packageManager?.name ?? "pnpm"} install\``,
      "run `orchestrator standard check --strict` (the rendered CI runs it too)",
      "turn the other pipelines on when you need them, in `standard.values` of orchestrator.config.ts: `deploy: true` (the release and the stage workflows), `drift: true`, `previews: true`; then `orchestrator standard sync --write` (docs/standard.md)",
    ],
  };
}

/** `init --profile repo`, the engine's own standard. */
export function initMonorepo(opts: InitOptions): InitResult {
  return initStandard(opts, "repo");
}
