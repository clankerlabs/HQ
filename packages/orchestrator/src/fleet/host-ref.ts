import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { HostSpecSchema, type HostSpec } from "../schema/host.ts";
import { formatIssues } from "../validate/issues.ts";

/**
 * `host.ref` — where the manifest's host spec lives. Two forms (plan
 * Target layout §`host.ref`):
 *
 *   ./hosts/<name>.yml                      a file in the CALLER repo, relative to the manifest
 *   repo:<owner>/<repo>@<ref>:<path>.yml    a file in the HOST OWNER's repo (private → FACTORY_GITHUB_TOKEN)
 *
 * The forms exist because the manifest and the host spec have different
 * owners: a repo running on a host it does not own must be able to point at the
 * owner's copy without vendoring it. The spec is non-secret by construction
 * (every credential is a `secret:NAME`), and the container verbs get the
 * secrets they need from the provider the spec names — never out of a stack
 * output (a stack output is not a vault).
 */

export type ParsedHostRef =
  | { kind: "file"; path: string }
  | { kind: "repo"; owner: string; repo: string; ref: string; path: string };

const REPO_FORM = /^repo:([^\s@:/]+)\/([^\s@:/]+)@([^\s:]+):([^\s]+)$/;

/**
 * Is `s` one of the `host.ref` FORMS (as opposed to a host id or a
 * path to a .yml, which every verb also accepts — `loadHostSpec`)? The
 * discriminator the CLI and `container/load-input.ts` share.
 */
export function isHostRefForm(s: string): boolean {
  return s.startsWith("./") || s.startsWith("repo:");
}

export function parseHostRef(ref: string): ParsedHostRef {
  if (ref.startsWith("./")) {
    if (!/\.ya?ml$/.test(ref))
      throw new Error(`host.ref \`${ref}\`: a file reference must end in .yml`);
    if (ref.includes(".."))
      throw new Error(
        `host.ref \`${ref}\`: a file reference cannot climb out of the repo (\`..\`)`,
      );
    return { kind: "file", path: ref };
  }
  const repo = REPO_FORM.exec(ref);
  if (repo)
    return {
      kind: "repo",
      owner: repo[1]!,
      repo: repo[2]!,
      ref: repo[3]!,
      path: repo[4]!,
    };
  throw new Error(
    `host.ref \`${ref}\` is not one of: ./hosts/<name>.yml, repo:<owner>/<repo>@<ref>:<path>.yml`,
  );
}

/** Seams for the two forms, injected so tests never touch the disk or the network. */
export interface HostRefResolvers {
  /** Read a local file (default: fs). */
  readFile?: (absPath: string) => string;
  /** GET a URL as text (default: global fetch). Receives the headers to send. */
  fetchText?: (url: string, headers: Record<string, string>) => Promise<string>;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedHost {
  spec: HostSpec;
  /** Human-readable origin for messages. */
  source: string;
}

/** The URL and headers the `repo:` form fetches. Exported for the same reason. */
export function repoFetchRequest(
  p: Extract<ParsedHostRef, { kind: "repo" }>,
  env: NodeJS.ProcessEnv,
): { url: string; headers: Record<string, string> } {
  const url = `https://api.github.com/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/contents/${p.path
    .split("/")
    .map(encodeURIComponent)
    .join("/")}?ref=${encodeURIComponent(p.ref)}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.raw+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = env.FACTORY_GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return { url, headers };
}

export async function defaultFetchText(
  url: string,
  headers: Record<string, string>,
): Promise<string> {
  const res = await fetch(url, { headers, redirect: "manual" });
  if (!res.ok)
    throw new Error(
      `GET ${url} → HTTP ${res.status}${res.status === 404 ? " (private repo? set FACTORY_GITHUB_TOKEN, or github_app_from in the workflow)" : ""}`,
    );
  return res.text();
}

/**
 * Loads and VALIDATES the host spec behind a ref. `baseDir` is the manifest's
 * directory — a `./hosts/x.yml` ref is relative to the manifest, never to the
 * CWD, so `orchestrator validate some/dir/factory.yml` finds `some/dir/hosts/x.yml`.
 */
export async function resolveHostRef(
  ref: string,
  opts: { baseDir: string; resolvers?: HostRefResolvers },
): Promise<ResolvedHost> {
  const parsed = parseHostRef(ref);
  const r = opts.resolvers ?? {};
  let text: string;
  let source: string;
  switch (parsed.kind) {
    case "file": {
      const abs = path.resolve(opts.baseDir, parsed.path);
      source = abs;
      const read = r.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
      try {
        text = read(abs);
      } catch (e) {
        throw new Error(
          `host.ref \`${ref}\`: cannot read ${abs} (${(e as Error).message})`,
        );
      }
      break;
    }
    case "repo": {
      const req = repoFetchRequest(parsed, r.env ?? process.env);
      source = `${parsed.owner}/${parsed.repo}@${parsed.ref}:${parsed.path}`;
      text = await (r.fetchText ?? defaultFetchText)(req.url, req.headers);
      break;
    }
  }

  let raw: unknown;
  try {
    raw = yaml.parse(text);
  } catch (e) {
    throw new Error(
      `host spec at ${source} is not valid YAML: ${(e as Error).message}`,
    );
  }
  const result = HostSpecSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(
      `host spec at ${source} is invalid:\n${formatIssues(result.error.issues)}`,
    );
  }
  return { spec: result.data, source };
}
