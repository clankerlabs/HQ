import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import path from "node:path";
import {
  assertReleaseContext,
  credentialFreeEnv,
  type ReleaseContext,
  ACCOUNT_ID,
  PAGES_PROJECT,
} from "./environment.ts";

/** What is uploaded, and where. */
export interface PagesTarget {
  project?: string | undefined;
  productionBranch: string;
  outputDirectory: string;
  /** The exact version of the publisher. */
  wranglerVersion: string;
  /**
   * A folder, relative to `cwd`, whose package.json holds Wrangler as a devDependency at the pinned version,
   * installed from a committed lockfile: the publisher is then `pnpm exec wrangler` run from that folder, and
   * nothing is fetched at publish time. Without it the pinned version is fetched with `pnpm dlx` (a static
   * site that has no such folder). Either way the version is the pin.
   */
  wranglerDir?: string;
}

/** What an upload left behind. */
export interface PublishReceipt {
  project: string;
  projectId: string;
  previousDeployment: string | null;
  url: string;
  branch: string;
  commit: string;
}

interface PagesProject {
  id: string;
  name: string;
  production_branch: string;
  canonical_deployment?: { id: string } | null;
}

interface CommandResult {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: Error | undefined;
}

interface PagesAccess {
  account: string;
  token: string;
  fetchImpl?: typeof fetch;
}

interface PublishOptions extends PagesAccess {
  /** The variable the credential came from: no command but the upload runs with it. */
  tokenEnv?: string;
  /** Refuses an artifact that is not the one that was checked. */
  check: () => Promise<unknown>;
  /** Checks what is served at a URL after the upload. */
  smoke: (url: string) => Promise<unknown>;
  env?: NodeJS.ProcessEnv;
  run?: (
    command: string,
    args: string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ) => CommandResult;
  log?: (text: string) => void;
  cwd?: string;
}

/** Checks that the project exists as it is declared. Reads only. */
export async function assertPagesTarget(
  target: Pick<PagesTarget, "project" | "productionBranch">,
  { account, token, fetchImpl = fetch }: PagesAccess,
): Promise<{
  project: string;
  projectId: string;
  previousDeployment: string | null;
}> {
  const { project } = target;
  if (!token || !ACCOUNT_ID.test(account))
    throw new Error(
      "Cloudflare credentials must be loaded from the orchestrator first",
    );
  if (!project || !PAGES_PROJECT.test(project))
    throw new Error("Invalid Pages project");
  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${project}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30000),
    },
  );
  const data = (await response.json()) as {
    success: boolean;
    result?: PagesProject;
  };
  if (!response.ok || !data.success || !data.result)
    throw new Error(
      `Pages project lookup failed (HTTP ${response.status}). Declare the project in the repository's orchestrator config; publishing never creates or adopts infrastructure.`,
    );
  if (
    data.result.name !== project ||
    data.result.production_branch !== target.productionBranch
  )
    throw new Error(
      "Pages project name or production branch does not match deployment configuration",
    );
  return {
    project,
    projectId: data.result.id,
    previousDeployment: data.result.canonical_deployment?.id ?? null,
  };
}

/** Uploads a checked artifact once, and smokes what is served. */
export async function publishArtifact(
  target: PagesTarget,
  context: ReleaseContext,
  {
    account,
    token,
    tokenEnv = "REPLICATOR_STATE_TOKEN",
    env = process.env,
    run = spawnSync,
    fetchImpl = fetch,
    check,
    smoke,
    log = console.log,
    cwd = process.cwd(),
  }: PublishOptions,
): Promise<PublishReceipt> {
  assertReleaseContext(context, target.productionBranch);
  const { branch = "", sha = "" } = context;
  if (!/^\d+\.\d+\.\d+$/.test(target.wranglerVersion))
    throw new Error("Pin Wrangler to an exact version");
  const previous = await assertPagesTarget(target, {
    account,
    token,
    fetchImpl,
  });
  await check();
  const options: SpawnSyncOptionsWithStringEncoding = {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 10 * 1024 * 1024,
  };
  const base = credentialFreeEnv(env, tokenEnv);
  const deploy = ["pages", "deploy"];
  const flags = [
    "--project-name",
    previous.project,
    "--branch",
    branch,
    "--commit-hash",
    sha,
    "--commit-dirty=false",
  ];
  let command: string[];
  let runOptions = options;
  let directory = target.outputDirectory;
  if (target.wranglerDir) {
    // The committed Wrangler: the credential is never in the environment of the version probe, and the
    // installed version must be the pin (the lockfile and the pin move together, one test holds them equal).
    const home = path.resolve(cwd, target.wranglerDir);
    const probe = run("pnpm", ["exec", "wrangler", "--version"], {
      ...options,
      env: base,
      cwd: home,
    });
    const escaped = target.wranglerVersion.replaceAll(".", "\\.");
    if (
      probe.error ||
      probe.status !== 0 ||
      !new RegExp(`(^|\\s)${escaped}(\\s|$)`, "m").test(
        String(probe.stdout || ""),
      )
    ) {
      throw new Error(
        `The Wrangler installed in ${target.wranglerDir} is not the pinned ${target.wranglerVersion}; nothing was uploaded`,
      );
    }
    command = ["exec", "wrangler", ...deploy];
    runOptions = { ...options, cwd: home };
    directory = path.resolve(cwd, target.outputDirectory);
  } else {
    // The pinned Wrangler, fetched and run by pnpm (the action puts it on PATH): the one
    // package manager a repository's pipeline already installs with. Two commands, so the
    // credential is held by ONE: the first fetches and installs the exact version with the
    // credential absent (any install script runs without it), the second runs it from
    // pnpm's cache with exactly the two variables Wrangler reads and nothing else of ours.
    const wrangler = `wrangler@${target.wranglerVersion}`;
    const fetched = run("pnpm", ["dlx", wrangler, "--version"], {
      ...options,
      env: base,
    });
    if (fetched.error || fetched.status !== 0)
      throw new Error(
        "Wrangler could not be installed at the pinned version; nothing was uploaded",
      );
    command = ["dlx", wrangler, ...deploy];
  }
  const result = run("pnpm", [...command, directory, ...flags], {
    ...runOptions,
    env: {
      ...base,
      CLOUDFLARE_API_TOKEN: token,
      CLOUDFLARE_ACCOUNT_ID: account,
      WRANGLER_SEND_METRICS: "false",
    },
  });
  const text = `${result.stdout || ""}\n${result.stderr || ""}`.replaceAll(
    token,
    "[REDACTED]",
  );
  log(text);
  if (result.error || result.status !== 0)
    throw new Error(
      "Wrangler upload failed; no automatic rollback or resource mutation was attempted",
    );
  const url = text.match(
    new RegExp(`https://[a-z0-9-]+\\.${previous.project}\\.pages\\.dev`),
  )?.[0];
  if (!url)
    throw new Error("Wrangler did not report an immutable deployment URL");
  await smoke(url);
  if (branch === target.productionBranch)
    await smoke(`https://${previous.project}.pages.dev`);
  return { ...previous, url, branch, commit: sha };
}
