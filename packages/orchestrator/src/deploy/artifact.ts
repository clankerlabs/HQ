import { createHash } from "node:crypto";
import { readFile, readdir, lstat } from "node:fs/promises";
import path from "node:path";

// Product checks retain responsibility for API, Worker, Expo, routes, MIME and
// cache policy. This independent identity binds ALL checked bytes to an upload.
export const SEAL_FILE = "static-site-seal.json";

/** The SHA-256 of every file of an artifact, by its path in it. */
export type ArtifactFiles = Record<string, string>;

export async function artifactIdentity(
  directory: string,
): Promise<ArtifactFiles> {
  if ((await lstat(directory)).isSymbolicLink())
    throw new Error("Artifact root cannot be a symlink");
  const files: ArtifactFiles = {};
  async function walk(relative = ""): Promise<void> {
    for (const name of (await readdir(path.join(directory, relative))).sort()) {
      const key = relative ? `${relative}/${name}` : name;
      if (key === SEAL_FILE) continue;
      if (/^\.env(?:\.|$)|\.sw[opx]$|~$/.test(name))
        throw new Error(
          `Environment or editor file must not enter a release: ${key}`,
        );
      const full = path.join(directory, key);
      const stat = await lstat(full);
      if (stat.isSymbolicLink())
        throw new Error(`Artifact symlink is not allowed: ${key}`);
      if (stat.isDirectory()) await walk(key);
      else if (stat.isFile())
        files[key] = createHash("sha256")
          .update(await readFile(full))
          .digest("hex");
      else throw new Error(`Unsupported artifact entry: ${key}`);
    }
  }
  await walk();
  if (!Object.keys(files).length)
    throw new Error("The checked artifact is empty");
  return files;
}

export async function assertArtifactIdentity(
  directory: string,
  expected: ArtifactFiles,
): Promise<void> {
  const actual = await artifactIdentity(directory);
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error("Artifact bytes changed after validation");
}
