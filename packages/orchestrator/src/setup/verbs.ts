import * as fs from "node:fs";
import * as path from "node:path";
import { fetchTextVia } from "../container/fleet-sync.js";
import { readFleetFacts } from "../fleet/collisions.js";
import {
  FLEET_FILE,
  fleetFileIn,
  resolveFleetFile,
} from "../fleet/fleet-file.js";
import { parseFleetText } from "../fleet/read.js";
import {
  hostPlan,
  hostSpecPath,
  loadHostSpec,
  openState,
  secretsProvider,
  tailnetPolicyOf,
} from "../host/engine.js";
import {
  APP_PAGE_DEFAULT,
  APP_PURPOSE_NAMES,
  describePermissions,
  purposePermissions,
  resolveAppPurpose,
  setupAppAccept,
  setupAppLink,
  signInAppAccept,
  signInAppLink,
} from "../host/github-app-setup.js";
import {
  assertStateOutlivesRun,
  infraForHost,
  rootOutputs,
} from "../infra/index.js";
import { initFleet } from "../init-fleet.js";
import { initHost } from "../init-host.js";
import {
  fleetInitOptions,
  hostInitOptions,
  withAccountFromToken,
} from "../init-verbs.js";
import { normaliseRepoUrl } from "../schema/fleet.js";
import type { HostSpec } from "../schema/host.js";
import { validateFile } from "../validate.js";
import {
  containerDeps,
  engineDeps,
  hostVerb,
  readStdin,
} from "../verb-deps.js";
import {
  commaList,
  emit,
  flagString,
  flagValues,
  UsageError,
  type VerbContext,
} from "../verb-io.js";
import { BootstrapError, renderBootstrap, runBootstrap } from "./bootstrap.js";
import {
  appSecretNames,
  buildManifest,
  checkInstallations,
  exchangeManifestCode,
  GITHUB_WEB,
  githubApiBase,
  newAppUrl,
  renderInstallations,
  renderStored,
  storeApp,
  waitForManifestCode,
} from "./github-app.js";
import { renderSetupPlan, setupPlan } from "./plan.js";
import {
  checkTailnetPolicy,
  renderPolicyCheck,
  renderTailnetPolicy,
  tailnetPolicyForTeams,
} from "./tailnet-policy.js";

/**
 * The setup verbs: `setup github-app`, `setup app link|accept`, `setup plan`,
 * `setup tailnet-policy` and `bootstrap`, from nothing to a host's credentials.
 */

/** `setup github-app`: the ONE GitHub App the host's gateway acts as, created from the host spec. */
export async function setupGithubAppVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const { id, deps, spec } = hostVerb(
    ctx,
    "setup github-app needs --host <id> [--org <organisation>] [--name <app name>] [--print | --code <code>] [--port <n>] [--github-url <https://…>]",
  );
  if (flags.check === true) {
    // Is the App installed on every repository the fleet lists? Reads the stored App; changes nothing.
    const fleetPath = path.resolve(
      deps.root,
      resolveFleetFile(flagString(flags, "fleet")),
    );
    if (!fs.existsSync(fleetPath)) {
      io.err(
        `error: setup github-app --check reads the fleet's repositories and ${fleetPath} does not exist — pass --fleet <${FLEET_FILE}>`,
      );
      return 2;
    }
    const parsed = parseFleetText(
      fs.readFileSync(fleetPath, "utf8"),
      fleetPath,
    );
    if (!parsed.fleet) {
      for (const e of parsed.errors) io.err(`error: ${e}`);
      return 1;
    }
    const slugs = parsed.fleet.repos
      .filter((r) => r.enabled)
      .map((r) => normaliseRepoUrl(r.url)?.slug)
      .filter((x): x is string => typeof x === "string");
    const names = appSecretNames(spec);
    const provider = secretsProvider(spec, deps, await openState(spec, deps));
    const report = await checkInstallations(
      spec,
      await provider.resolve([names.appId, names.privateKey]),
      slugs,
      deps.fetch,
      undefined,
      githubApiBase(
        (flagString(flags, "github-url") ?? GITHUB_WEB).replace(/\/+$/, ""),
      ),
    );
    io.out(`${renderInstallations(report)}\n`);
    return report.missing.length ? 1 : 0;
  }
  const webBase = (flagString(flags, "github-url") ?? GITHUB_WEB).replace(
    /\/+$/,
    "",
  );
  const owner = { org: flagString(flags, "org") };
  const name = flagString(flags, "name");
  if (flags.print === true) {
    // What would be asked for, and of whom: nothing is created or stored.
    const manifest = buildManifest(spec, {
      name,
      redirectUrl: "http://127.0.0.1:<port>/callback",
    });
    io.out(
      JSON.stringify(
        {
          postsTo: newAppUrl(webBase, owner, "STATE").replace(
            /STATE$/,
            "<state>",
          ),
          manifest,
          stores: Object.values(appSecretNames(spec)),
        },
        null,
        2,
      ),
    );
    return 0;
  }
  // The key is the App's only copy: a state a GitHub-hosted runner throws away would lose it with the run.
  assertStateOutlivesRun(spec, io.env);
  if (flags.link === true) {
    // From a phone, or any machine with no browser: one link to the project's App page, which returns
    // the one-time code sealed to the host's inbox. `--sealed` is the second half.
    const out = await signInAppLink(
      spec,
      {
        page: flagString(flags, "page") ?? APP_PAGE_DEFAULT,
        org: owner.org,
        name,
        webBase,
      },
      deps,
    );
    if (out.kind === "stored") {
      io.out(
        `app stored: host ${id} already holds its App (${out.names.join(", ")}). \`setup github-app --host ${id} --check\` says where it is installed.`,
      );
      return 0;
    }
    io.out(`inbox public key: ${out.publicKey}`);
    io.out(`app setup link: ${out.link}`);
    io.out(
      "Next: open the link, approve the App on GitHub, copy the sealed code the page shows, then run this verb again with `--sealed` and that text on stdin. The link works once.",
    );
    return 0;
  }
  if (flags.sealed === true) {
    const stored = await signInAppAccept(
      spec,
      await readStdin(io),
      deps,
      webBase,
    );
    io.out(`stored ${stored.stored.join(", ")}`);
    io.out(`app install link: ${stored.installUrl}`);
    io.out(renderStored(spec, stored));
    return 0;
  }
  // The store is opened BEFORE the code is spent: GitHub's code is single-use and its answer holds the
  // only copy of the key, so a store that cannot be reached must stop the run while nothing is lost.
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  if (!provider.set)
    throw new Error(
      `${provider.describe()} has no write path the engine owns — store the four values yourself`,
    );
  await provider.list();
  const port = flagString(flags, "port");
  const code =
    flagString(flags, "code") ??
    (await (io.githubAppHandoff ?? waitForManifestCode)({
      spec,
      owner,
      name,
      webBase,
      ...(port ? { port: Number(port) } : {}),
      onReady: (url) =>
        io.err(
          `Open this link in a browser on this machine and approve the App: ${url}\n(waiting; nothing is stored until GitHub answers)`,
        ),
    }));
  const app = await exchangeManifestCode(
    code,
    deps.fetch,
    githubApiBase(webBase),
  );
  const stored = await storeApp(spec, provider, app, webBase);
  io.out(renderStored(spec, stored));
  return 0;
}

/** `bootstrap`: one resumable run from nothing to a host (setup/bootstrap.ts). */
export async function bootstrapVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const id = flagString(flags, "host");
  if (!id)
    throw new UsageError(
      "bootstrap needs --host <id> [--approve <digest>] [--json] (and the init host / init fleet flags when the files are not written yet)",
    );
  const deps = engineDeps(io);
  const hostFlags = flagString(flags, "profile")
    ? await withAccountFromToken(
        hostInitOptions(flags, deps.root),
        io,
        deps.fetch,
      )
    : hostInitOptions(flags, deps.root);
  const fleetFlags = fleetInitOptions(flags, id);
  const summary = (r: {
    ok: boolean;
    written: string[];
    errors: string[];
  }) => ({
    ok: r.ok,
    written: r.written,
    errors: r.errors,
  });
  try {
    const report = await runBootstrap({
      root: deps.root,
      host: id,
      ...(flagString(flags, "profile")
        ? {
            initHost: () =>
              summary(initHost({ ...hostFlags, id, dir: deps.root })),
          }
        : {}),
      ...(commaList(flags.repo).length > 0 || fleetFlags.workspaces?.length
        ? {
            initFleet: () =>
              summary(initFleet({ ...fleetFlags, dir: deps.root })),
          }
        : {}),
      approve: flagString(flags, "approve"),
      validate: async () => {
        const errors: string[] = [];
        let spec: HostSpec | undefined;
        try {
          spec = loadHostSpec(id, deps.root);
        } catch (e) {
          errors.push((e as Error).message.split("\n")[0]!);
        }
        const fleet = await validateFile(fleetFileIn(deps.root), {
          ...(spec
            ? {
                hostSpec: {
                  spec,
                  source: hostSpecPath(id, deps.root),
                },
              }
            : {}),
          offline: true,
        });
        if (!fleet.ok) errors.push(...fleet.errors);
        return errors;
      },
      grants: () => setupPlan(loadHostSpec(id, deps.root), deps),
      preview: async () =>
        JSON.stringify(await hostPlan(loadHostSpec(id, deps.root), deps)),
      isUp: async () => {
        try {
          const spec = loadHostSpec(id, deps.root);
          const exported = await infraForHost(
            spec,
            await openState(spec, deps),
          ).exportState();
          return Object.keys(rootOutputs(exported)).length > 0;
        } catch {
          return undefined;
        }
      },
    });
    emit(io, flags.json === true, report, renderBootstrap);
    return report.ok ? 0 : 1;
  } catch (e) {
    if (e instanceof BootstrapError) {
      io.err(`error: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

/** `setup plan`: which credentials the host still needs, where each comes from and who acts. */
export async function setupPlanVerb(ctx: VerbContext): Promise<number> {
  const { deps, spec } = hostVerb(ctx, "setup plan needs --host <id> [--json]");
  const report = await setupPlan(spec, deps);
  emit(ctx.io, ctx.flags.json === true, report, renderSetupPlan);
  return report.ok ? 0 : 1;
}

/**
 * `setup tailnet-policy`: the fragment the host spec implies, or with
 * `--against` one fragment for several teams on one tailnet.
 */
export async function setupTailnetPolicyVerb(
  ctx: VerbContext,
): Promise<number> {
  const { flags, io } = ctx;
  if (flags.against !== undefined) {
    const against = flagValues(flags, "against");
    if (against.length === 0 || flags.host) {
      io.err(
        `error: setup tailnet-policy --against needs the other teams' fleet files and no --host: setup tailnet-policy [${FLEET_FILE}] --against <other ${FLEET_FILE}> [--against <another>] [--ports <a-b>] [--check]`,
      );
      return 2;
    }
    const files = [
      resolveFleetFile(ctx.args[0]),
      ...against.map((f) => resolveFleetFile(f)),
    ];
    if (new Set(files.map((f) => path.resolve(f))).size !== files.length) {
      io.err(
        "error: --against names one fleet file twice: one team is one fleet",
      );
      return 2;
    }
    const deps = engineDeps(io);
    const { out, code } = await tailnetPolicyForTeams({
      files,
      ports: flagString(flags, "ports"),
      check: flags.check === true,
      readTeam: async (file) =>
        (
          await readFleetFacts(file, {
            resolvers: {
              env: io.env,
              fetchText: fetchTextVia(containerDeps(io).fetch),
            },
          })
        ).facts.hosts.map((h) => h.spec),
      readPolicy: (spec) => tailnetPolicyOf(spec, deps),
    });
    io.out(out);
    return code;
  }
  const { deps, spec } = hostVerb(
    ctx,
    "setup tailnet-policy needs --host <id> [--ports <a-b>] [--check]",
  );
  if (flags.check === true) {
    const findings = checkTailnetPolicy(
      await tailnetPolicyOf(spec, deps),
      spec,
    );
    io.out(renderPolicyCheck(findings, spec));
    return findings.length ? 1 : 0;
  }
  io.out(renderTailnetPolicy(spec, flagString(flags, "ports")));
  return 0;
}

/** `setup app link|accept`: a release App (replicator, release) with one approval (host/github-app-setup.ts). */
async function setupApp(
  ctx: VerbContext,
  sub: "link" | "accept",
): Promise<number> {
  const { flags, io } = ctx;
  const id = flagString(flags, "host");
  const purposeFlag = flagString(flags, "purpose");
  const repository = flagString(flags, "repository");
  if (!id || !repository) {
    io.err(
      "error: setup app needs `link` or `accept` (sealed code on stdin), --host <id>, --purpose <" +
        APP_PURPOSE_NAMES.join("|") +
        "> and --repository <owner/name> [--org <organisation>] [--name <app name>] [--page <https url>]",
    );
    return 2;
  }
  // `distribution` is the replicator's earlier name, accepted for one release.
  const purpose = purposeFlag ? resolveAppPurpose(purposeFlag) : undefined;
  if (!purpose) {
    io.err(
      `error: --purpose is one of ${APP_PURPOSE_NAMES.join(", ")} (got \`${purposeFlag ?? ""}\`)`,
    );
    return 2;
  }
  const permissionsLine = `app permissions: ${describePermissions(purposePermissions(purpose))} (on ${repository} only; docs/github-apps.md)`;
  const deps = engineDeps(io);
  const spec = loadHostSpec(id, deps.root);
  const opts = {
    purpose,
    repository,
    page: flagString(flags, "page") ?? APP_PAGE_DEFAULT,
    org: flagString(flags, "org"),
    name: flagString(flags, "name"),
  };
  if (sub === "link") {
    const out = await setupAppLink(spec, opts, deps);
    if (out.kind === "verified") {
      io.out(`app verified: ${purpose} App ${out.slug} reads ${repository}`);
      io.out(permissionsLine);
      if (out.note) io.out(`note: ${out.note}`);
      return 0;
    }
    if (out.kind === "install") {
      io.out(`app install needed: ${out.message}`);
      io.out(permissionsLine);
      io.out(`app install link: ${out.installUrl}`);
      return 1;
    }
    if (out.kind === "failed") {
      io.out(`app not verified: ${out.message}`);
      return 1;
    }
    if (out.note) io.out(`note: ${out.note}`);
    io.out(permissionsLine);
    io.out(`app setup link: ${out.link}`);
    io.out(
      `Next: open the link, approve the App, install it on ${repository}, then hand the sealed code the page shows to \`setup app accept\` (the key it was sealed to works once).`,
    );
    return 0;
  }
  const done = await setupAppAccept(spec, opts, await readStdin(io), deps);
  io.out(`stored ${done.stored.join(", ")}`);
  if (done.verify.ok) {
    io.out(
      `app verified: ${purpose} App ${done.verify.slug} reads ${repository}`,
    );
    io.out(permissionsLine);
    return 0;
  }
  io.out(`app not verified: ${done.verify.message}`);
  io.out(permissionsLine);
  if (done.verify.installUrl)
    io.out(`app install link: ${done.verify.installUrl}`);
  return 1;
}

export const setupAppLinkVerb = (ctx: VerbContext): Promise<number> =>
  setupApp(ctx, "link");

export const setupAppAcceptVerb = (ctx: VerbContext): Promise<number> =>
  setupApp(ctx, "accept");
