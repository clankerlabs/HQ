import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { cloneFailed, fleetClone, renderClone } from "../fleet/clone.js";
import { FLEET_DIR, FLEET_FILE, fleetFileIn } from "../fleet/fleet-file.js";
import { loadHqFleet, type HqFleet } from "../fleet/list.js";
import { parseFleetText } from "../fleet/read.js";
import { initFleet, type InitFleetOptions } from "../init-fleet.js";
import { ENGINE_VERSION } from "../engine-range.js";
import { fleetInitOptions } from "../init-verbs.js";
import { REPLICA, replicaRoot } from "../replica.js";
import { spliceEntry, unifiedDiff } from "../repo-new.js";
import { DEVCONTAINER_PATH } from "../runtime/in-place/model.js";
import { ANTIGRAVITY_FILE } from "../runtime/in-place/render.js";
import { sandboxSetupVerb } from "../runtime/in-place/verb.js";
import { memberName, normaliseRepoUrl } from "../schema/fleet.js";
import { GITHUB_REPO_PATTERN } from "../schema/refs.js";
import { emit, UsageError, type VerbContext } from "../verb-io.js";

/**
 * `setup fleet --repo <owner/name> … (--users <login,…> | --org <organisation>) [--write]`: several
 * repositories, one HQ. It does in one go what `init fleet`, `fleet clone`, `skills sync` and
 * `sandbox setup` do one by one:
 *
 *   1. the fleet file: written when there is none; else each `--repo` it does not list is added to it
 *   2. the checkouts: what is missing is cloned next to the HQ
 *   3. the siblings' skills, linked into the HQ
 *   4. the sandbox script, rendered for all of them
 *
 * Bare, it shows the fleet file and writes nothing. Run again, it goes on from what is there: a clone
 * that failed is tried again, and what is done stays done. It names no server: `setup host` adds that.
 */

const SCRIPT = `${FLEET_DIR}/sandbox-setup.sh`;

interface Step {
  step: "fleet file" | "checkouts" | "skills" | "sandbox script";
  state: "done" | "planned" | "kept" | "failed";
  detail: string;
}

interface FleetSetupReport {
  ok: boolean;
  status: "dry-run" | "written" | "unchanged" | "refused";
  file: string;
  /** The new file, or the change to the one that is there. */
  preview?: string;
  steps: Step[];
  notes: string[];
  errors: string[];
  next: string;
}

/** The fleet text with an entry for each repository it does not list yet, or the reason there is none. */
function withRepos(
  loaded: HqFleet,
  text: string,
  file: string,
  asked: readonly string[],
): { text: string; added: string[] } | { errors: string[] } {
  let out = text;
  let fleet = loaded.fleet;
  const added: string[] = [];
  const errors: string[] = [];
  for (const arg of asked) {
    const [slug, ref] = arg.split("@") as [string, string | undefined];
    if (!GITHUB_REPO_PATTERN.test(slug)) {
      errors.push(
        `--repo \`${arg}\` is not a repository: write \`owner/name\` or \`owner/name@ref\``,
      );
      continue;
    }
    const { url } = normaliseRepoUrl(slug)!;
    const is = (r: { url: string }) =>
      normaliseRepoUrl(r.url)?.slug.toLowerCase() === slug.toLowerCase();
    if (fleet.repos.some(is)) continue;
    const spliced = spliceEntry(out, fleet, loaded.hq.entry, {
      url,
      name: memberName(url),
      ref,
      comment: [],
    });
    if (typeof spliced === "string") {
      errors.push(spliced);
      continue;
    }
    // Read back before it counts: never a file the engine would then refuse.
    const parsed = parseFleetText(spliced.text, file);
    if (!parsed.fleet) {
      errors.push(...parsed.errors);
      continue;
    }
    out = spliced.text;
    fleet = parsed.fleet;
    added.push(slug);
  }
  return errors.length > 0 ? { errors } : { text: out, added };
}

/** The first `next` line of a run that is done: a repository without a dev-container file, else the step up. */
function nextOf(fleet: HqFleet): string {
  const bare = fleet.rows.filter(
    (r) =>
      r.kind === "container" &&
      r.present &&
      !fs.existsSync(path.join(r.dir, DEVCONTAINER_PATH)),
  );
  if (bare.length > 0)
    return `say what ${bare.map((r) => r.name).join(", ")} need${bare.length === 1 ? "s" : ""} to run: ${bare.map((r) => `hq setup repo ${r.path} --write`).join(", then ")}, then run this again`;
  return "commit .hq/ and start every session in the HQ: it sees all of them. For a pod that stays up: hq setup host";
}

async function runSetupFleet(
  ctx: VerbContext,
  options: InitFleetOptions,
  write: boolean,
): Promise<FleetSetupReport> {
  const { io } = ctx;
  const hq = path.resolve(options.dir);
  const file = fleetFileIn(hq);
  const report: FleetSetupReport = {
    ok: false,
    status: "refused",
    file,
    steps: [],
    notes: [],
    errors: [],
    next: "",
  };
  const asked = options.repos ?? [];
  const refuse = (errors: string[]): FleetSetupReport => ({
    ...report,
    errors,
    next: "fix what is listed, then run it again",
  });
  const load = () => loadHqFleet(file, undefined, { env: io.env });

  // An HQ is a person's own copy of the repository: its rules, skills and workflows come with it.
  const home = path.dirname(hq);
  if (!fs.existsSync(path.join(home, "packages", "hq", "bin", "hq.mjs")))
    return {
      ...report,
      errors: [`${home} is not a copy of HQ`],
      next: `make your own copy next to your repositories, then run this in it: git clone --branch v${ENGINE_VERSION} https://github.com/${REPLICA.engineRepository}.git hq && cd hq && git switch -c main && git remote rename origin upstream && corepack pnpm install --frozen-lockfile`,
    };

  // 1. The fleet file.
  let changed = false;
  if (!fs.existsSync(file)) {
    const r = initFleet({
      ...options,
      noHost: options.host === undefined,
      dryRun: !write,
    });
    if (!r.ok) return refuse(r.errors);
    if (r.text !== undefined) report.preview = r.text.trimEnd();
    changed = true;
    report.steps.push({
      step: "fleet file",
      state: write ? "done" : "planned",
      detail: `${file}: ${asked.length} repositor${asked.length === 1 ? "y" : "ies"}`,
    });
  } else {
    const loaded = load();
    if (loaded.status !== "ok")
      return refuse(
        loaded.status === "invalid" ? loaded.errors : [loaded.message],
      );
    const before = fs.readFileSync(file, "utf8");
    const r = withRepos(loaded.value, before, file, asked);
    if ("errors" in r) return refuse(r.errors);
    changed = r.added.length > 0;
    if (changed) {
      report.preview = unifiedDiff(file, before, r.text);
      if (write) {
        fs.writeFileSync(`${file}.setup.tmp`, r.text);
        fs.renameSync(`${file}.setup.tmp`, file);
      }
    }
    report.steps.push({
      step: "fleet file",
      state: changed ? (write ? "done" : "planned") : "kept",
      detail: changed ? `adds ${r.added.join(", ")}` : `${file} is there`,
    });
  }
  if (!write) {
    report.steps.push(
      {
        step: "checkouts",
        state: "planned",
        detail: "clone what is missing next to the HQ",
      },
      {
        step: "skills",
        state: "planned",
        detail: "link the repositories' skills into the HQ",
      },
      {
        step: "sandbox script",
        state: "planned",
        detail: `${SCRIPT}, for all of them`,
      },
    );
    return {
      ...report,
      ok: true,
      status: "dry-run",
      next: "nothing was written yet; run it again with --write",
    };
  }

  // 2. The checkouts.
  let loaded = load();
  if (loaded.status !== "ok")
    return refuse(
      loaded.status === "invalid" ? loaded.errors : [loaded.message],
    );
  const cloned = await fleetClone(loaded.value, {
    pull: false,
    env: io.env,
    ...(io.runOne ? { run: io.runOne } : {}),
  });
  const failed = cloneFailed(cloned.outcomes);
  if (cloned.outcomes.some((o) => o.action === "cloned")) changed = true;
  report.steps.push({
    step: "checkouts",
    state: failed ? "failed" : "done",
    detail: renderClone(cloned.outcomes, false),
  });
  if (failed)
    return {
      ...report,
      status: "written",
      next: "give this machine access to what did not clone (in a cloud sandbox: add the repository to the session), then run it again",
    };
  loaded = load();
  if (loaded.status !== "ok") return refuse(["the fleet file changed"]);

  // 3. The siblings' skills: the `hq` command's own verb, where that command is beside the engine.
  const command = path.join(replicaRoot(), "packages", "hq", "bin", "hq.mjs");
  if (fs.existsSync(command)) {
    const r = spawnSync(process.execPath, [command, "skills", "sync"], {
      cwd: path.dirname(hq),
      env: io.env,
      encoding: "utf8",
    });
    report.steps.push({
      step: "skills",
      state: r.status === 0 ? "done" : "failed",
      detail: `${r.stdout ?? ""}${r.status === 0 ? "" : (r.stderr ?? "")}`
        .trim()
        .split("\n")
        .at(-1)!,
    });
  }

  // 4. The sandbox script, and Antigravity's file where the HQ has one.
  const script = path.join(hq, "sandbox-setup.sh");
  const adapter = path.join(path.dirname(hq), ANTIGRAVITY_FILE);
  const said: string[] = [];
  const quiet = { ...io, out: () => {}, err: (s: string) => said.push(s) };
  const render = (flags: VerbContext["flags"]) =>
    sandboxSetupVerb({ args: [], argv: [], flags, io: quiet });
  const was = fs.existsSync(script) ? fs.readFileSync(script, "utf8") : "";
  let code = await render({ fleet: file, out: script });
  if (code === 0 && fs.existsSync(adapter))
    code = await render({
      fleet: file,
      platform: "antigravity",
      out: adapter,
    });
  if (code === 0 && fs.readFileSync(script, "utf8") !== was) changed = true;
  report.steps.push({
    step: "sandbox script",
    state: code === 0 ? "done" : "failed",
    detail: code === 0 ? SCRIPT : said.join("\n"),
  });
  const ok = report.steps.every((s) => s.state !== "failed");
  return {
    ...report,
    ok,
    status: changed ? "written" : "unchanged",
    next: ok
      ? nextOf(loaded.value)
      : "fix what is listed as failed, then run it again",
  };
}

function renderSetupFleet(r: FleetSetupReport): string {
  const width = Math.max(0, ...r.steps.map((s) => s.step.length));
  return [
    ...(r.preview ? [r.preview, ""] : []),
    ...r.steps.map(
      (s) =>
        `${s.state.padEnd(7)}  ${s.step.padEnd(width)}  ${s.detail.replace(/\n/g, `\n${" ".repeat(width + 11)}`)}`,
    ),
    ...r.notes.map((n) => `note: ${n}`),
    ...r.errors.map((e) => `error: ${e}`),
    `next: ${r.next}`,
  ].join("\n");
}

export async function setupFleetVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  if (ctx.args.length > 0)
    throw new UsageError(
      `setup fleet takes no words (got ${ctx.args.map((a) => `\`${a}\``).join(" ")}): each repository is a --repo <owner/name>`,
    );
  const options = fleetInitOptions(flags);
  // Given nothing where there is no HQ yet, the one thing to say is which repositories.
  if (
    (options.repos ?? []).length === 0 &&
    !fs.existsSync(path.join(options.dir, FLEET_FILE))
  )
    throw new UsageError(
      "setup fleet needs the repositories: --repo <owner/name> --repo <owner/name>, and --users <login> (you) or --org <organisation>",
    );
  const report = await runSetupFleet(ctx, options, flags.write === true).catch(
    (e: unknown): FleetSetupReport => ({
      ok: false,
      status: "refused",
      file: path.join(options.dir, FLEET_FILE),
      steps: [],
      notes: [],
      errors: [(e as Error).message],
      next: "fix what is listed, then run it again",
    }),
  );
  emit(io, flags.json === true, report, renderSetupFleet);
  return report.ok ? 0 : 1;
}
