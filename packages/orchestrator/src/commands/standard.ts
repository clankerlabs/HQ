import { emit, flagString, type VerbContext } from "./context.ts";
import { enginePin } from "../replica/engine-pin.ts";
import { applyStandardStrict, renderStandard } from "../standard/check.ts";
import { standardContext, standardRun } from "../standard/run.ts";
import {
  renderAdopt,
  renderSync,
  standardAdopt,
  standardNewUnit,
  standardSync,
} from "../standard/sync.ts";

/**
 * `standard check|sync|new|adopt`: a repository's tree against its standard.
 * Any error these verbs meet is exit 2, as it has always been: the standard
 * or the tree could not be read.
 */

function where(ctx: VerbContext) {
  return {
    dir: flagString(ctx.flags, "dir") ?? ".",
    profile: flagString(ctx.flags, "profile"),
    standards:
      flagString(ctx.flags, "standards") ??
      ctx.io.env.ORCHESTRATOR_STANDARDS_DIR,
  };
}

/** Runs `body`; a thrown error is `error: <message>` and exit 2. */
async function exitTwoOnError(
  ctx: VerbContext,
  body: () => Promise<number>,
): Promise<number> {
  try {
    return await body();
  } catch (e) {
    ctx.io.err(`error: ${(e as Error).message}`);
    return 2;
  }
}

export const standardCheckVerb = (ctx: VerbContext): Promise<number> =>
  exitTwoOnError(ctx, async () => {
    const report = applyStandardStrict(
      await standardRun(where(ctx)),
      ctx.flags.strict === true,
    );
    emit(ctx.io, ctx.flags.json === true, report, renderStandard);
    return report.ok ? 0 : 1;
  });

export const standardSyncVerb = (ctx: VerbContext): Promise<number> =>
  exitTwoOnError(ctx, async () => {
    const { flags } = ctx;
    const c = await standardContext(where(ctx));
    const write = flags.write === true;
    const pin = enginePin({
      ref: flagString(flags, "ref"),
      release: flagString(flags, "release"),
    });
    const result = standardSync({
      dir: c.dir,
      standard: c.standard,
      name: flagString(flags, "name"),
      ref: pin.ref,
      release: pin.release,
      values: c.decl?.values,
      own: c.decl?.own,
      replicas: c.replicas,
      write,
    });
    emit(ctx.io, flags.json === true, result, (r) => renderSync(r, write));
    return 0;
  });

export const standardNewVerb = (ctx: VerbContext): Promise<number> =>
  exitTwoOnError(ctx, async () => {
    const { flags, io } = ctx;
    const c = await standardContext(where(ctx));
    const kind = ctx.args[0];
    const name = ctx.args[1];
    if (!kind || !name) {
      io.err(
        `error: standard new needs a kind and a name: \`hq standard new ${c.standard.units.map((u) => u.kind).join("|")} <name> [--dir <repo>]\``,
      );
      return 2;
    }
    const pin = enginePin({
      ref: flagString(flags, "ref"),
      release: flagString(flags, "release"),
    });
    const written = standardNewUnit({
      dir: c.dir,
      standard: c.standard,
      kind,
      name,
      ref: pin.ref,
      release: pin.release,
    });
    io.out(
      [
        `wrote ${written.length} file(s):`,
        ...written.map((f) => `  ${f}`),
        `next: run \`pnpm install\` so the workspace links it, then \`hq standard check\``,
      ].join("\n"),
    );
    return 0;
  });

export const standardAdoptVerb = (ctx: VerbContext): Promise<number> =>
  exitTwoOnError(ctx, async () => {
    const c = await standardContext(where(ctx));
    const plan = standardAdopt({
      dir: c.dir,
      standard: c.standard,
      ...(c.decl?.exempt ? { exempt: c.decl.exempt } : {}),
    });
    emit(ctx.io, ctx.flags.json === true, plan, renderAdopt);
    return 0;
  });
