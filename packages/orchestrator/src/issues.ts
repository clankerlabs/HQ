import type { z } from "zod";

/**
 * One line per issue, `path: message`, sorted by path so two runs over the
 * same file produce byte-identical output (the refusal tests compare on
 * these lines, and CI logs are diffed by humans).
 */
export function formatIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((i) => `${issuePath(i.path)}: ${i.message}`)
    .sort()
    .map((l) => `  - ${l}`)
    .join("\n");
}

export function issuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "(root)";
  return path
    .map((p) => (typeof p === "number" ? `[${p}]` : String(p)))
    .join(".")
    .replace(/\.\[/g, "[");
}
