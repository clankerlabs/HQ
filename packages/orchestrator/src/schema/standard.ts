import { z } from "zod";

/**
 * A repository standard: DATA the engine ships (`packages/orchestrator/standards/<id>.json`),
 * read by `orchestrator standard check`. The rules' logic is code (`standard/check.ts`);
 * what a standard says — which files the root holds, which folders hold units, what a
 * unit contains — is here, so a new profile is a file, not a release of the checker.
 *
 * A set of your own (a replica's, a repository's) is a folder of such files and their
 * templates. A file there may `extends` another standard and state only what differs
 * (`StandardOverlay`); the loader merges it (`standard/load.ts`).
 */
export const RULE_IDS = [
  "root-required",
  "root-gitignore",
  "workspaces",
  "package-manager",
  "unit-location",
  "root-folder",
  "build-output",
  "unit-contract",
  "unit-tsconfig",
  "unit-name",
  "managed-file",
  "dev-tools",
  "stale-exemption",
  "standard-version",
  "rendered-file",
  "stale-own",
  "workflow-pin",
  "workflow-permissions",
  "workflow-trigger",
  "workflow-secrets",
  "workflow-injection",
  "workflow-concurrency",
] as const;
export type RuleId = (typeof RULE_IDS)[number];

/**
 * The one rule that is not a layout profile's: it holds for the repository whose root holds the
 * fleet file, whatever profile that repository declares (`HqSet` below, `standard/hq.ts`).
 * Its severity is the HQ set's, so no standard file has to name it.
 */
export const HQ_RULE_ID = "hq-skills";
export type FindingRule = RuleId | typeof HQ_RULE_ID;

export const STANDARD_ID = /^[a-z][a-z0-9-]*$/;

const RelPath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), {
    message: "a path from the repository root, with no `..`",
  });

const RootRequired = z.union([
  z.strictObject({ path: RelPath, why: z.string().min(1) }),
  z.strictObject({
    anyOf: z.array(RelPath).min(2),
    why: z.string().min(1),
  }),
]);

/**
 * The ONE package manager of the repository. Absent: any, and the workspace list is
 * `package.json`'s `workspaces`.
 */
const PackageManager = z.strictObject({
  /** The name `package.json`'s `packageManager` field starts with, such as `pnpm`. */
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  /** The version `init` and `sync` write (`<name>@<version>`); a repository may pin a later one. */
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  /** Its lockfile. */
  lockfile: RelPath,
  /** The file that lists the workspace's members, and makes a folder a workspace root of its own. */
  workspaceFile: RelPath,
  /** Lockfiles of other package managers: none may exist at the root or in a unit. */
  forbidden: z.array(RelPath),
});

const Unit = z.strictObject({ dir: RelPath, kind: z.enum(["app", "package"]) });

/** A file a standard writes: where it goes and the template it is rendered from (a path under the standard's folder). */
const FileEntry = z.strictObject({
  path: RelPath,
  template: RelPath,
  why: z.string().min(1),
});

/** A rendered file: the entry above, rendered only when the boolean value `when` names is true (always, without it). */
const RenderedEntry = FileEntry.extend({
  when: z
    .string()
    .regex(/^[A-Za-z]+$/)
    .optional(),
});

const UnitFileEntry = z.strictObject({ path: RelPath, template: RelPath });

/**
 * A dev tool every repository of the standard pins the same way (a linter, a dead-code check):
 * the root `package.json` holds it at exactly this version, defines the script that runs it and,
 * when it has one, holds its configuration file. One edit here moves every repository at its
 * next sync; the standard owns the pin, a repository owns its configuration's contents.
 */
const Tool = z.strictObject({
  /** The package name. */
  name: z.string().min(1),
  /** The exact version the root's `devDependencies` pins. */
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  /** The root script that runs it (the pipeline and `verify` run it by this name). */
  script: z.string().min(1).optional(),
  /** The configuration file the repository holds at the root. */
  config: RelPath.optional(),
  why: z.string().min(1),
});

/**
 * A value a set's templates read (`%%name%%`) and a repository may set (`standard.values`). Names are
 * letters only, because that is what a placeholder is. A value with no `default` must be set by the repository.
 */
const VALUE_NAME = /^[A-Za-z]+$/;
const VALUE_TYPES = [
  "string",
  "boolean",
  "enum",
  "commit",
  "account",
  "environment",
  "secret",
] as const;
/** A GitHub environment name as a workflow's `environment:` key takes it: no character that is YAML. */
export const ENVIRONMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,254}$/;
/** The name of a GitHub Actions secret as a workflow reads it (`secrets.NAME`). */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;
const ValueDecl = z
  .strictObject({
    type: z.enum(VALUE_TYPES),
    /** The allowed words of an `enum`. */
    options: z.array(z.string().min(1)).min(1).optional(),
    default: z.union([z.string(), z.boolean()]).optional(),
    why: z.string().min(1),
  })
  .superRefine((v, ctx) => {
    if (v.type === "enum" && !v.options)
      ctx.addIssue({ code: "custom", message: "an enum names its `options`" });
    if (v.type !== "enum" && v.options)
      ctx.addIssue({
        code: "custom",
        message: "`options` belong to an enum",
      });
    if (v.default === undefined) return;
    const d = v.default;
    const ok =
      v.type === "boolean"
        ? typeof d === "boolean"
        : typeof d === "string" &&
          (v.type !== "enum" || (v.options ?? []).includes(d)) &&
          (v.type !== "commit" || /^[0-9a-f]{40}$/.test(d)) &&
          (v.type !== "account" || /^[0-9a-f]{32}$/i.test(d)) &&
          (v.type !== "environment" || d === "" || ENVIRONMENT_NAME.test(d)) &&
          (v.type !== "secret" || SECRET_NAME.test(d));
    if (!ok)
      ctx.addIssue({
        code: "custom",
        message: `the default is not a ${v.type}`,
      });
  });
type ValueDecl = z.infer<typeof ValueDecl>;

/** The names of the GitHub secrets a set allows its workflows to read (`workflow-secrets`). */
const SecretName = z.string().regex(SECRET_NAME);

/**
 * The infrastructure conventions of a set, handed to `run(ctx)` as `ctx.conventions` and read by
 * the presets: the branch whose deploys are production, the resource types a protected stage
 * protects, the labels every labelled resource carries.
 */
const Conventions = z.strictObject({
  productionBranch: z.string().min(1),
  protectedTypes: z.array(z.string().min(1)),
  labels: z.record(z.string(), z.string()),
});
export type Conventions = z.infer<typeof Conventions>;
/** The secrets the engine's own workflows read: what a set that does not extend `repo` allows when it carries them. */
export const ENGINE_SECRETS = [
  "REPLICATOR_STATE_TOKEN",
  "FACTORY_GITHUB_TOKEN",
  "FACTORY_SECRETS",
];

export const DEFAULT_CONVENTIONS: Conventions = {
  productionBranch: "main",
  protectedTypes: [
    "cloudflare:index/r2Bucket:R2Bucket",
    "cloudflare:index/pagesProject:PagesProject",
  ],
  labels: {},
};

const Rules = z.record(z.enum(RULE_IDS), z.enum(["error", "warn"]));

export const StandardDefinition = z.strictObject({
  id: z.string().regex(STANDARD_ID),
  version: z.number().int().positive(),
  summary: z.string().min(1),
  root: z.strictObject({
    required: z.array(RootRequired),
    /** Entries `.gitignore` must carry. */
    gitignore: z.array(z.string().min(1)),
    /** The unit patterns a workspace covers: the root's workspace file (or, without a package manager below, `package.json`'s `workspaces`) lists them. */
    workspaces: z.array(RelPath),
  }),
  packageManager: PackageManager.optional(),
  /** The folders that hold units, and what each holds. */
  units: z.array(Unit).min(1),
  unit: z.strictObject({
    /** Entries every unit holds. */
    required: z.array(RelPath),
    /** A unit with TypeScript sources holds this file … */
    tsconfig: RelPath,
    /** … and it extends the root's file of this name. */
    extends: RelPath,
  }),
  /** Files a repository starts with (`standard sync`, `init`): never overwritten. Templates are under the standard's folder. */
  files: z.array(FileEntry),
  /**
   * Files the standard's OWNER owns, byte for byte: a script that has to be the same in every repository
   * because it runs before the engine can be reached (the reader of the orchestrator's store that
   * fetches the token a private engine checkout needs). `standard check` reports a copy that
   * differs; `standard sync --write` refreshes it. Absent from a repository, it is left absent:
   * a managed file is never added where nobody asked for it.
   */
  managed: z.array(FileEntry).default([]),
  /**
   * Files the set RENDERS with the repository's values: written when absent, re-rendered by
   * `sync --write`, and checked byte for byte (`rendered-file`) unless the repository took the
   * path over (`standard.own`). Each carries a header naming the set, its version and the template.
   */
  rendered: z.array(RenderedEntry).default([]),
  /**
   * The skeletons `init` starts a repository from, by the name the engine asks for
   * (`orchestrator.config.static.ts.tpl`): a path under the set's folder. A set that lists a name
   * replaces the engine's skeleton of that name; one it does not list stays the engine's.
   */
  init: z.record(z.string(), z.string()).default({}),
  /** The values the templates read, each declared once (`standard.values` sets them). */
  values: z.record(z.string().regex(VALUE_NAME), ValueDecl).default({}),
  /** The secrets a workflow of the repository may name (`workflow-secrets`). */
  secretsAllowed: z.array(SecretName).default([]),
  /** The infrastructure conventions (`ctx.conventions`). */
  conventions: Conventions.default(DEFAULT_CONVENTIONS),
  /** What `standard new` writes inside a new unit. */
  unitFiles: z.array(UnitFileEntry),
  /** The dev tools every repository pins identically (`dev-tools`). */
  tools: z.array(Tool).default([]),
  /** Root folders that tools and people write to and never commit: scratch space and a tool's own cache (`.local`, `.expo`). Not build output. */
  toolDirs: z.array(RelPath).default([]),
  /** Root folders that are not units, whatever they contain. */
  nonUnitDirs: z.array(RelPath),
  rules: Rules,
});
export type StandardDefinition = z.infer<typeof StandardDefinition>;

/**
 * A standard that `extends` another and states only what differs. Lists are ADDED to the
 * base's (an entry with the same `path`, or the same `dir` for a unit folder, replaces the
 * base's); scalars and `rules` override; `packageManager` replaces the whole block.
 */
export const StandardOverlay = z.strictObject({
  id: z.string().regex(STANDARD_ID),
  /** The standard this one builds on, found in the same search (`repo`, or another set's). */
  extends: z.string().regex(STANDARD_ID),
  version: z.number().int().positive(),
  summary: z.string().min(1).optional(),
  root: z
    .strictObject({
      required: z.array(RootRequired).optional(),
      gitignore: z.array(z.string().min(1)).optional(),
      workspaces: z.array(RelPath).optional(),
    })
    .optional(),
  packageManager: PackageManager.optional(),
  units: z.array(Unit).optional(),
  unit: z
    .strictObject({
      required: z.array(RelPath).optional(),
      tsconfig: RelPath.optional(),
      extends: RelPath.optional(),
    })
    .optional(),
  files: z.array(FileEntry).optional(),
  managed: z.array(FileEntry).optional(),
  rendered: z.array(RenderedEntry).optional(),
  init: z.record(z.string(), z.string()).optional(),
  values: z.record(z.string().regex(VALUE_NAME), ValueDecl).optional(),
  secretsAllowed: z.array(SecretName).optional(),
  conventions: Conventions.partial().optional(),
  unitFiles: z.array(UnitFileEntry).optional(),
  tools: z.array(Tool).optional(),
  toolDirs: z.array(RelPath).optional(),
  nonUnitDirs: z.array(RelPath).optional(),
  rules: z
    .partialRecord(z.enum(RULE_IDS), z.enum(["error", "warn"]))
    .optional(),
});
export type StandardOverlay = z.infer<typeof StandardOverlay>;

const Kebab = z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);

/**
 * The HQ set (`standards/hq/hq.json`): what the repository that holds the fleet file
 * carries so any coding agent started there can work on it and on the repositories beside it.
 * DATA, like a standard: which files an HQ starts with, what
 * the rules file must point at, and which skills are the engine's own. It is an add-on to
 * whatever profile the repository declares, never a profile itself.
 */
export const HqSet = z.strictObject({
  version: z.number().int().positive(),
  summary: z.string().min(1),
  severity: z.enum(["error", "warn"]),
  /** Files an HQ starts with: created when absent, never overwritten. Templates are under the engine's `standards/`. */
  files: z.array(FileEntry),
  /** The rules file and the text it must carry: commands and paths, never prose. */
  rules: z.strictObject({
    path: RelPath,
    pointers: z.array(
      z.strictObject({ text: z.string().min(1), why: z.string().min(1) }),
    ),
  }),
  skills: z.strictObject({
    /** The folder that holds one folder per skill. */
    dir: RelPath,
    /** The file every skill folder holds. */
    file: RelPath,
    /** The frontmatter keys a skill has (what the skill guide tells to write). */
    frontmatter: z.array(z.string().min(1)).min(1),
    /**
     * Keys that only describe the skill (who wrote it, under what terms) and change nothing a tool does:
     * a skill installed from elsewhere carries them, and the rule lets them be.
     */
    frontmatterOptional: z.array(z.string().min(1)),
    maxLines: z.number().int().positive(),
    /**
     * The default skills: engine-owned bytes, read from the ENGINE CHECKOUT's own
     * `<dir>/<name>` (there is no second copy under the engine package).
     */
    defaults: z.array(Kebab),
  }),
  /** Other engine-owned files, read from the engine checkout's root at the same path. */
  managed: z.array(z.strictObject({ path: RelPath, why: z.string().min(1) })),
});
export type HqSet = z.infer<typeof HqSet>;
