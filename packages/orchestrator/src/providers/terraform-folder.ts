import * as fs from "node:fs";
import * as path from "node:path";

/**
 * What a Terraform folder says about itself, read from its text: the program and the exact version it is for,
 * which folders of a few checkouts are ones a person applies, and which of their outputs names a server. Nothing is run and no state is
 * opened, so it works before Terraform is installed. Every run of Terraform reads the first, `init host --profile ssh` the rest.
 */

export interface TerraformFolderFound {
  /** Absolute. */
  dir: string;
  command: "terraform" | "tofu";
  /** The exact version the folder pins, when it pins one. */
  version?: string;
  /** Every output it declares, in the order of its files. */
  outputs: string[];
  /** The ones whose name says that they are a server's address. */
  addresses: string[];
}

const SOURCE = /\.(tf|tofu)$/;
/** Folders that hold no configuration of the person's own. */
const SKIPPED = new Set(["node_modules", "vendor", "modules", "examples"]);
const DEPTH = 3;
/** `server_ip`, `address`, `public_ipv4`, `servers`: an address as people name it. */
const ADDRESS =
  /(^|[_-])(ip|ips|ipv4|address|addresses|hostname|servers?)([_-]|$)/i;

/** The folder's own account of itself, or undefined when it holds no Terraform files. */
export function readTerraformFolder(
  dir: string,
): (TerraformFolderFound & { root: boolean }) | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => SOURCE.test(f));
  } catch {
    return undefined;
  }
  if (names.length === 0) return undefined;
  const text = names
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*(#|\/\/).*$/gm, "");
  const pin = (file: string) => {
    const at = path.join(dir, file);
    return fs.existsSync(at) ? fs.readFileSync(at, "utf8").trim() : undefined;
  };
  const tofu = pin(".opentofu-version");
  // The lock file names the registry its providers came from, which each program has one of its own.
  const lock = pin(".terraform.lock.hcl") ?? "";
  const version = [
    tofu,
    pin(".terraform-version"),
    /^\s*required_version\s*=\s*"\s*=?\s*([^"]+?)\s*"/m.exec(text)?.[1],
  ].find((v) => v !== undefined && /^\d+\.\d+\.\d+$/.test(v));
  const outputs = [...text.matchAll(/^\s*output\s+"([^"]+)"/gm)].map(
    (m) => m[1]!,
  );
  return {
    dir,
    command:
      tofu !== undefined ||
      names.some((f) => f.endsWith(".tofu")) ||
      lock.includes("registry.opentofu.org/")
        ? "tofu"
        : "terraform",
    ...(version === undefined ? {} : { version }),
    outputs,
    addresses: outputs.filter((o) => ADDRESS.test(o)),
    // A module others call configures no provider and no backend: nobody applies it.
    root: /^\s*(provider|backend)\s+"|^\s*cloud\s*\{/m.test(text),
  };
}

/** The folders a person applies, in these checkouts, that say where a server is. */
export function terraformFoldersIn(
  checkouts: readonly string[],
): TerraformFolderFound[] {
  const found: TerraformFolderFound[] = [];
  const walk = (dir: string, depth: number): void => {
    const here = readTerraformFolder(dir);
    if (here?.root && here.addresses.length > 0) found.push(here);
    if (depth === DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1)))
      if (e.isDirectory() && !e.name.startsWith(".") && !SKIPPED.has(e.name))
        walk(path.join(dir, e.name), depth + 1);
  };
  for (const c of new Set(checkouts.map((c) => path.resolve(c)))) walk(c, 0);
  return found;
}
