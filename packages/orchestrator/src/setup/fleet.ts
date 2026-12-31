import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { devcontainersIn } from "../devcontainer/find.ts";
import { cloneFailed, fleetClone, renderClone } from "../fleet/clone.ts";
import { FLEET_DIR, FLEET_FILE, fleetFileIn } from "../fleet/fleet-file.ts";
import { devcontainerOf, loadHqFleet, type HqFleet } from "../fleet/list.ts";
import { parseFleetText } from "../fleet/read.ts";
import { initFleet, type InitFleetOptions } from "../init/init-fleet.ts";
import { ENGINE_VERSION } from "../replica/engine-range.ts";
import { fleetInitOptions } from "../commands/init.ts";
import { REPLICA, replicaRoot } from "../replica/replica.ts";
import { spliceEntry, unifiedDiff } from "../init/repo-new.ts";
import { ANTIGRAVITY_FILE } from "../runtime/in-place/render.ts";
import { sandboxSetupVerb } from "../commands/sandbox.ts";
import {
  DEFAULT_DEVCONTAINER_PATH,
  memberName,
  normaliseRepoUrl,
} from "../schema/fleet.ts";
import { GITHUB_REPO_PATTERN } from "../schema/refs.ts";
import { emit, UsageError, type VerbContext } from "../commands/context.ts";

/**
 * `setup fleet --repo <owner/name> … (--users <login,…> | --org <organisation>) [--write]`: several
 * repositories, one HQ. It does in one go what `init fleet`, `fleet clone`, `skills sync` and
 * `sandbox setup` do one by one:
 *
 *   1. the fleet file: written when there is none; else each `--repo` it does not list is added to it
 *   2. the checkouts: what is missing is cloned next to the HQ
 *   3. where a repository keeps its dev-container file elsewhere than the default place, the fleet file says so
 *   4. the siblings' skills, linked into the HQ
 *   5. the sandbox script, rendered for all of them
 *
 * Bare, it shows the fleet file and writes nothing. Run again, it goes on from what is there: a clone
 * that failed is tried again, and what is done stays done. It names no server: `setup host` adds that.
 */

const SCRIPT = `${FLEET_DIR}/sandbox-setup.sh`;

interface Step {
  step:
    | "fleet file"
    | "checkouts"
    | "dev containers"
    | "skills"
    | "sandbox script";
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

/** The container entries whose file is not where the fleet file says, each with the files its checkout has. */
const missing = ({ fleet, rows }: HqFleet) =>
  rows
    .filter((r) => r.present && r.kind === "container")
    .map((row) => ({
      row,
      file: devcontainerOf(fleet, row.slug),
      there: devcontainersIn(row.dir),
    }))
    .filter(
      ({ row, file }) =>
        file !== null && !fs.existsSync(path.join(row.dir, file)),
    );

/**
 * The fleet text with `devcontainer:` in each entry whose repository keeps its one dev-container file elsewhere
 * than the default place. An entry that already says where is a person's, and stays.
 */
function withDevcontainers(
  loaded: HqFleet,
  text: string,
): { text: string; said: string[] } {
  const said: string[] = [];
  let out = text;
  for (const { row, file: expected, there } of missing(loaded)) {
    if (expected !== DEFAULT_DEVCONTAINER_PATH) continue;
    const repos = yaml.parseDocument(out).get("repos", true);
    const entry = yaml.isSeq(repos)
      ? repos.items.find(
          (i) =>
            yaml.isMap(i) &&
            normaliseRepoUrl(String(i.get("url")))?.slug === row.slug,
        )
      : undefined;
    if (!yaml.isMap(entry) || entry.flow === true || entry.has("devcontainer"))
      continue;
    // `.devcontainer.json` wins over the named ones; several named ones are a person's choice.
    const file =
      there.length === 1 || there[0] === ".devcontainer.json"
        ? there[0]
        : undefined;
    const url = entry.get("url", true);
    if (file === undefined || !yaml.isNode(url) || !url.range) continue;
    const start = entry.range![0];
    const keys = " ".repeat(start - (out.lastIndexOf("\n", start - 1) + 1));
    const end = out.indexOf("\n", url.range[1]);
    const at = end === -1 ? out.length : end;
    out = `${out.slice(0, at)}\n${keys}devcontainer: ${file}${out.slice(at)}`;
    said.push(`${row.name} uses its ${file}`);
  }
  return { text: out, said };
}

/** The first `next` line of a run that is done: a repository without a dev-container file, else the step up. */
function nextOf(fleet: HqFleet): string {
  const without = missing(fleet);
  const several = without.find((m) => m.there.length > 0);
  if (several)
    return `say which dev-container file ${several.row.name} uses: \`devcontainer: <path>\` in its entry of ${FLEET_FILE}, one of ${several.there.join(", ")}, then run this again`;
  const bare = without.map((m) => m.row);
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
        step: "dev containers",
        state: "planned",
        detail:
          "find each repository's dev-container file, wherever it keeps it",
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

  // 3. Where each repository keeps its dev-container file.
  const placed = withDevcontainers(loaded.value, fs.readFileSync(file, "utf8"));
  if (placed.said.length > 0) {
    changed = true;
    fs.writeFileSync(`${file}.setup.tmp`, placed.text);
    fs.renameSync(`${file}.setup.tmp`, file);
    report.steps.push({
      step: "dev containers",
      state: "done",
      detail: placed.said.join("\n"),
    });
    loaded = load();
    if (loaded.status !== "ok") return refuse(["the fleet file changed"]);
  }

  // 4. The siblings' skills: the `hq` command's own verb, where that command is beside the engine.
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

  // 5. The sandbox script, and Antigravity's file where the HQ has one.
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
