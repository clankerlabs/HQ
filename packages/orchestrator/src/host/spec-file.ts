import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { ActionNeededError } from "../shared/action-needed.ts";
import { formatIssues } from "../validate/issues.ts";
import { rememberSpecDir } from "../providers/custom.ts";
import type { Fleet } from "../schema/fleet.ts";
import { type HostSpec, HostSpecSchema } from "../schema/host.ts";

/** Where `--host <id|path>` reads from: `hosts/<id>.yml` under the root; a path ending in .yml as-is. */
export function hostSpecPath(idOrPath: string, root: string): string {
  return /\.ya?ml$/.test(idOrPath)
    ? path.resolve(idOrPath)
    : path.join(root, "hosts", `${idOrPath}.yml`);
}

/** `--host <id>` → `hosts/<id>.yml` under the root; a path ending in .yml is read as-is. */
export function loadHostSpec(idOrPath: string, root: string): HostSpec {
  const file = hostSpecPath(idOrPath, root);
  if (!fs.existsSync(file))
    throw new ActionNeededError(
      `host spec ${file} not found (pass --host <id> for hosts/<id>.yml, or a path to a .yml)`,
    );
  const result = HostSpecSchema.safeParse(
    yaml.parse(fs.readFileSync(file, "utf8")),
  );
  if (!result.success)
    throw new ActionNeededError(
      `host spec ${file} is invalid:\n${formatIssues(result.error.issues)}`,
    );
  rememberSpecDir(result.data, path.dirname(file));
  return result.data;
}

/**
 * The host id a fleet's `host` names: the id of an inline spec, or the file name of a `host.ref`
 * (`./hosts/<id>.yml`, `repo:<owner>/<repo>@<ref>:hosts/<id>.yml`: `hosts/<id>.yml` is where
 * `--host <id>` reads). Absent for a fleet that names no server yet, which
 * `gatewayReposFor` refuses.
 */
export function fleetHostId(
  host: Fleet["host"] | undefined,
): string | undefined {
  if (host === undefined) return undefined;
  if (typeof host === "object") return host.id;
  return path.basename(host.replace(/^.*:/, "")).replace(/\.ya?ml$/, "");
}
