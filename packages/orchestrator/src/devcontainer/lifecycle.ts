/**
 * Lifecycle commands (`onCreateCommand`, `postCreateCommand`,
 * `updateContentCommand`) → the engine's hook lists. The spec allows three
 * forms, and each maps to the v1 `Hook` shape the entrypoint already parses:
 *
 *   "pnpm install"               a string, passed to a shell   → the string hook (fatal)
 *   ["pnpm", "install"]          an argv, run WITHOUT a shell  → one hook, argv quoted for the shell
 *   { "deps": "pnpm install", … } named commands                → `{ name, run }` per entry, in key order
 *
 * The object form is where the engine and the spec differ, and the
 * difference is stated rather than papered over: the spec says the named
 * commands run IN PARALLEL; the engine runs hooks SEQUENTIALLY, in the
 * object's key order (a provision that needs `migrate` before `seed` gets
 * exactly that, and nothing else is promised). The names are what
 * `customizations.orchestrator.lifecycle.bestEffort` refers to, so a
 * best-effort command has to be a NAMED one — a bare string has no name to
 * point at.
 */
export type HookInput =
  | string
  | { run: string; name?: string; fatal?: boolean };

export interface LifecycleHooks {
  hooks: HookInput[];
  /** The names the object form gave, in order (for `bestEffort` validation). */
  names: string[];
  errors: string[];
}

export const LIFECYCLE_FIELDS = [
  "onCreateCommand",
  "postCreateCommand",
  "updateContentCommand",
] as const;
export type LifecycleField = (typeof LIFECYCLE_FIELDS)[number];

/** `hooks.*` list each lifecycle field feeds — the mapping table's rows. */
export const LIFECYCLE_TO_HOOKS: Record<
  LifecycleField,
  "postClone" | "provision" | "sync"
> = {
  onCreateCommand: "postClone",
  postCreateCommand: "provision",
  updateContentCommand: "sync",
};

const BARE_WORD = /^[A-Za-z0-9_./:=@%+,-]+$/;

/** An argv as ONE shell command line: words that need it single-quoted, the rest bare. */
export function shellJoin(argv: readonly string[]): string {
  return argv
    .map((a) => (BARE_WORD.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`))
    .join(" ");
}

/** Where a command of `postStartCommand` leaves its output, in the developer's home. */
const START_LOG = "$HOME/.hq-post-start.log";

export type StartField = "postStartCommand" | "postAttachCommand";

/** A command that is started and not waited for: it may be a server, and its output goes to a file. */
export function inBackground(
  hook: HookInput,
  field: StartField = "postStartCommand",
): HookInput {
  const { run, name } =
    typeof hook === "string" ? { run: hook, name: undefined } : hook;
  return {
    name: name ? `${field}: ${name}` : field,
    run: `nohup sh -c ${shellJoin([run])} >>"${START_LOG}" 2>&1 </dev/null &`,
    fatal: false,
  };
}

export function lifecycleHooks(
  field: LifecycleField | StartField | "initializeCommand",
  value: unknown,
): LifecycleHooks {
  const errors: string[] = [];
  // An empty command is how the standard's own tools say "none".
  if (value === undefined || value === "")
    return { hooks: [], names: [], errors };

  const one = (v: unknown, where: string): string | undefined => {
    if (typeof v === "string") {
      if (v.trim() === "") {
        errors.push(`\`${where}\` is an empty command`);
        return undefined;
      }
      return v;
    }
    if (Array.isArray(v)) {
      if (v.length === 0 || !v.every((x) => typeof x === "string")) {
        errors.push(
          `\`${where}\` must be a command string, an argv array of strings, or an object of named commands`,
        );
        return undefined;
      }
      return shellJoin(v as string[]);
    }
    errors.push(
      `\`${where}\` must be a command string, an argv array of strings, or an object of named commands`,
    );
    return undefined;
  };

  if (typeof value === "string" || Array.isArray(value)) {
    const run = one(value, field);
    return { hooks: run === undefined ? [] : [run], names: [], errors };
  }
  if (typeof value === "object" && value !== null) {
    const hooks: HookInput[] = [];
    const names: string[] = [];
    for (const [name, cmd] of Object.entries(value)) {
      if (name.trim() === "") {
        errors.push(`\`${field}\` has a command with an empty name`);
        continue;
      }
      const run = one(cmd, `${field}["${name}"]`);
      if (run === undefined) continue;
      hooks.push({ name, run });
      names.push(name);
    }
    if (hooks.length === 0 && errors.length === 0)
      errors.push(
        `\`${field}\` is an empty object — name at least one command`,
      );
    return { hooks, names, errors };
  }
  errors.push(
    `\`${field}\` must be a command string, an argv array of strings, or an object of named commands`,
  );
  return { hooks: [], names: [], errors };
}

/**
 * Apply `lifecycle.bestEffort`: every listed name must be a named command
 * in SOME lifecycle field (a typo would otherwise silently leave the
 * command fatal), and the matching hooks get `fatal: false`.
 */
export function applyBestEffort(
  bestEffort: readonly string[],
  lists: Record<LifecycleField, LifecycleHooks>,
): string[] {
  const errors: string[] = [];
  const known = new Map<string, LifecycleField[]>();
  for (const field of LIFECYCLE_FIELDS)
    for (const name of lists[field].names)
      known.set(name, [...(known.get(name) ?? []), field]);
  const seen = new Set<string>();
  for (const name of bestEffort) {
    if (seen.has(name)) {
      errors.push(
        `\`customizations.orchestrator.lifecycle.bestEffort\` lists \`${name}\` twice`,
      );
      continue;
    }
    seen.add(name);
    const fields = known.get(name);
    if (!fields) {
      errors.push(
        `\`customizations.orchestrator.lifecycle.bestEffort\` names \`${name}\`, which is not a named command in ${LIFECYCLE_FIELDS.join(" / ")} (use the \`{ "name": "cmd" }\` object form)`,
      );
      continue;
    }
    for (const field of fields)
      for (const h of lists[field].hooks)
        if (typeof h !== "string" && h.name === name) h.fatal = false;
  }
  return errors;
}
