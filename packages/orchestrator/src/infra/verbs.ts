import * as path from "node:path";
import { classifyStage, isPreviewStage } from "../index.js";
import { engineRangeProblem } from "../engine-range.js";
import { maskInCi } from "../providers/secrets/types.js";
import type { SstRunner } from "./driver.js";
import { listPreviews, renderPreviews } from "./previews.js";
import { loadDefinition, openRepoInfra } from "./repo.js";
import { removeStage } from "./remove.js";
import { STATE_TOKEN_ENV, assertStateAccount } from "./state.js";
import { cloudflareStateLister } from "./state-list.js";
import { renderTokenCheck, tokenCheck } from "./token-check.js";
import { inspectWorkers, renderWorkerInspection } from "./worker-inspect.js";

/**
 * The CLI bodies of `orchestrator infra token-check` and `orchestrator infra
 * previews`, kept out of cli.ts: each takes the parsed flags and the few seams
 * of the CLI's `Io` it needs (output, environment, the HTTP client, the
 * clock, the binary's runner), so a test runs them with fakes and no network.
 */
export interface VerbIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => Date;
  infraRun?: SstRunner;
}

export async function infraTokenCheckVerb(
  a: { config: string; stage: string; json: boolean },
  io: VerbIo,
): Promise<number> {
  const def = await loadDefinition(path.resolve(a.config));
  const outside = engineRangeProblem(
    def.engine,
    `${a.config}: \`engine\``,
    io.env,
  );
  if (outside) throw new Error(outside);
  // The stage must be one the config knows (a listed stage or a preview's name).
  classifyStage(def, a.stage);
  const token = io.env[STATE_TOKEN_ENV];
  if (!token) {
    io.err(`error: ${STATE_TOKEN_ENV} is not set (the credential to check)`);
    return 2;
  }
  maskInCi([token]);
  const report = await tokenCheck({
    app: def.name,
    stage: a.stage,
    declared: def.state?.accountId,
    runner: io.env.ORCHESTRATOR_STATE_ACCOUNT,
    token,
    lister: (accountId) =>
      cloudflareStateLister({
        accountId,
        token,
        ...(io.fetch ? { fetch: io.fetch } : {}),
      }),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  if (a.json) io.out(`${JSON.stringify(report)}\n`);
  else for (const l of renderTokenCheck(report)) io.out(l);
  return report.ok ? 0 : 1;
}

/**
 * `infra worker inspect`: read-only. The account id and the Cloudflare token are
 * values the stage already stores (their names are flags, defaulting to the
 * names the family's repositories use); the answer is names and tags only.
 */
export async function infraWorkerInspectVerb(
  a: {
    config: string;
    stage: string;
    only: readonly string[];
    accountSecret: string;
    tokenSecret: string;
    account?: string;
    json: boolean;
  },
  io: VerbIo,
): Promise<number> {
  const infra = await openRepoInfra({
    config: path.resolve(a.config),
    stage: a.stage,
    env: io.env,
    log: (l) => (a.json ? io.err(l) : io.out(l)),
    ...(io.infraRun ? { run: io.infraRun } : {}),
  });
  const held = await infra.secretsEnv();
  const token = held[a.tokenSecret];
  if (!token) {
    io.err(
      `error: ${a.tokenSecret} is not stored for ${infra.definition.name}/${a.stage} (the Cloudflare token to read the Workers with; --token-secret names another)`,
    );
    return 1;
  }
  maskInCi([token]);
  const account = a.account ?? held[a.accountSecret];
  if (!account) {
    io.err(
      `error: ${a.accountSecret} is not stored for ${infra.definition.name}/${a.stage} (the account to read; pass --account <id> or --account-secret <name>)`,
    );
    return 1;
  }
  let report;
  try {
    report = await inspectWorkers({
      accountId: account,
      token,
      only: a.only,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    });
  } catch (e) {
    io.err(`error: ${(e as Error).message}`);
    return 1;
  }
  if (a.json) io.out(`${JSON.stringify(report)}\n`);
  else for (const l of renderWorkerInspection(report)) io.out(l);
  // A requested script the account does not hold is a typo until proven otherwise.
  return report.missing.length ? 1 : 0;
}

export async function infraPreviewsVerb(
  a: {
    config: string;
    expired: boolean;
    remove: boolean;
    yes: boolean;
    json: boolean;
  },
  io: VerbIo,
): Promise<number> {
  const config = path.resolve(a.config);
  const def = await loadDefinition(config);
  const outside = engineRangeProblem(
    def.engine,
    `${a.config}: \`engine\``,
    io.env,
  );
  if (outside) throw new Error(outside);
  const token = io.env[STATE_TOKEN_ENV];
  if (!token) {
    io.err(
      `error: ${STATE_TOKEN_ENV} is not set (the credential that opens the state)`,
    );
    return 2;
  }
  maskInCi([token]);
  if (a.remove && !a.yes) {
    io.err(
      "error: --remove deletes the expired preview stages; pass --yes to confirm (without --remove this only lists)",
    );
    return 2;
  }
  const account = assertStateAccount(
    def.name,
    def.state?.accountId,
    io.env.ORCHESTRATOR_STATE_ACCOUNT,
  );
  const report = await listPreviews(
    def,
    cloudflareStateLister({
      accountId: account,
      token,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    }),
    (io.now ?? (() => new Date()))(),
  );
  const expired = report.previews.filter((p) => p.expired);
  const removed: string[] = [];
  const failed: { stage: string; error: string }[] = [];
  if (a.remove) {
    for (const p of expired) {
      try {
        // The same decision again, at the moment of removal: only a preview, never protected.
        if (!isPreviewStage(def, p.stage))
          throw new Error(`${p.stage} is not a preview stage`);
        const infra = await openRepoInfra({
          config,
          stage: p.stage,
          env: io.env,
          log: (l) => {
            if (!a.json) io.out(l);
          },
          ...(io.infraRun ? { run: io.infraRun } : {}),
          ...(io.fetch ? { fetch: io.fetch } : {}),
        });
        const line = await removeStage(infra, [], {
          env: io.env,
          ...(io.fetch ? { fetch: io.fetch } : {}),
          log: (l) => {
            if (!a.json) io.out(l);
          },
        });
        if (!a.json) io.out(line);
        removed.push(p.stage);
      } catch (e) {
        failed.push({ stage: p.stage, error: (e as Error).message });
      }
    }
  }
  if (a.json)
    io.out(
      `${JSON.stringify({
        ...report,
        previews: a.expired ? expired : report.previews,
        removed,
        failed,
      })}\n`,
    );
  else {
    for (const l of renderPreviews(report, { expiredOnly: a.expired }))
      io.out(l);
    if (a.remove)
      io.out(
        `removed ${removed.length} expired preview(s)${removed.length ? `: ${removed.join(", ")}` : ""}`,
      );
  }
  for (const f of failed) io.err(`error: removing ${f.stage}: ${f.error}`);
  return failed.length ? 1 : 0;
}

/**
 * `orchestrator infra unlock`: clear the stage's state lock, which a killed run
 * leaves behind and every later command then fails on. The lock exists so two
 * runs never write one stage's state at once, so the verb needs a typed
 * confirmation, the way `infra remove` does in the workflow: `--yes`, or
 * `--confirm "unlock <stage>"` (exactly). It reads and writes no resource and
 * never takes a stage down; it only lets the next command start.
 */
export async function infraUnlockVerb(
  a: { config: string; stage: string; yes: boolean; confirm?: string },
  io: VerbIo,
): Promise<number> {
  const typed = `unlock ${a.stage}`;
  if (!a.yes && a.confirm !== typed) {
    io.err(
      `error: infra unlock clears ${a.stage}'s state lock, which protects the stage from two runs at once; confirm that no run is using it with --yes, or --confirm '${typed}'${a.confirm !== undefined ? ` (got '${a.confirm}')` : ""}`,
    );
    return 2;
  }
  const infra = await openRepoInfra({
    config: path.resolve(a.config),
    stage: a.stage,
    env: io.env,
    log: (l) => io.out(l),
    ...(io.infraRun ? { run: io.infraRun } : {}),
    ...(io.now ? { now: io.now } : {}),
  });
  try {
    await infra.driver.unlock();
  } catch (e) {
    io.err(`error: ${(e as Error).message}`);
    return 1;
  }
  io.out(`${infra.definition.name}/${a.stage} unlocked`);
  return 0;
}
