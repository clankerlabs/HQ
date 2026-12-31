import * as fs from "node:fs";
import * as path from "node:path";
import { transition } from "@clankerlabs/common/core/lifecycle";
import { sha256 } from "../shared/values.ts";
import {
  bootstrapLifecycle,
  type BootstrapEvent,
  type BootstrapState,
} from "./bootstrap-lifecycle.ts";
import type { SetupPlanReport } from "./plan.ts";
import { FLEET_FILE, fleetFileIn } from "../fleet/fleet-file.ts";
import { phoneRoute } from "./credential-catalog.ts";

/**
 * `orchestrator bootstrap --host <id>`: one resumable driver over the verbs that take a team from
 * nothing to a host (`init host`, `init fleet`, `setup plan`, `validate`, `plan host`), stopping
 * wherever a PERSON must act and saying who, what and how. It creates nothing itself: the host
 * is made by the owner's own run (their workflow, holding the state token), and this driver only
 * waits for it to appear. It never reads, asks for or prints a credential's value: a grant is
 * a NAME and who acts. `bootstrap-lifecycle.ts` decides every transition.
 */

interface InitOutcome {
  ok: boolean;
  written: string[];
  errors: string[];
}

export interface BootstrapDeps {
  /** The home: where `hosts/` and `factory.yml` are. */
  root: string;
  host: string;
  /** Writes the host file / the fleet file from the caller's flags; absent when no flags were given. */
  initHost?: () => InitOutcome;
  initFleet?: () => InitOutcome;
  /** The fleet file of an HQ that had no server names none: writes the line that names this one. */
  nameHost?: () => string[];
  /** Reads the host file and the fleet file; every problem, one line each (empty: both are good). */
  validate: () => Promise<string[]>;
  /** What a person does about the host's images before `host up`; undefined when nothing is left to say. */
  images?: () => string | undefined;
  /** The credentials the host reads and which of them the store holds (names only). */
  grants: () => Promise<SetupPlanReport>;
  /** The gated preview of the host program, as text the digest is taken over. */
  preview: () => Promise<string>;
  /** Does the host exist? `undefined`: this run cannot tell (no access to the state). */
  isUp: () => Promise<boolean | undefined>;
  /** The digest a person approved (`--approve`). */
  approve?: string | undefined;
}

interface Grant {
  name: string;
  required: boolean;
  /** `engine`, `github-app`, `ssh-keypair` or `console`: who acts, per the credential catalog. */
  method: string;
  what: string;
  how: string;
}

export interface BootstrapReport {
  host: string;
  state: BootstrapState;
  previous: BootstrapState | null;
  /** The host exists: the only exit 0. */
  ok: boolean;
  effects: string[];
  /** Files that are missing, or problems that keep them from parsing. */
  problems: string[];
  grants: Grant[];
  /** The preview's digest an approval names. */
  digest?: string;
  /** What was written by `init` in this run. */
  written: string[];
  /** The one thing to do next, in words. */
  next: string[];
}

export class BootstrapError extends Error {}

export interface BootstrapRecord {
  version: 1;
  host: string;
  state: BootstrapState;
  digest?: string;
}

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function recordPath(root: string, host: string): string {
  return path.join(root, ".orchestrator", "bootstrap", `${host}.json`);
}

export function readRecord(
  file: string,
  host: string,
): BootstrapRecord | undefined {
  if (!fs.existsSync(file)) return undefined;
  let r: Partial<BootstrapRecord>;
  try {
    r = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BootstrapRecord>;
  } catch {
    throw new BootstrapError(
      `${file} is not JSON: delete it to start again (it holds names and a digest, nothing else)`,
    );
  }
  if (
    r.version !== 1 ||
    r.host !== host ||
    !bootstrapLifecycle.stateNames.includes(r.state as BootstrapState)
  )
    throw new BootstrapError(
      `${file} is not this host's record: delete it to start again`,
    );
  return r as BootstrapRecord;
}

/**
 * ONE atomic write, naming the state it expects: a record that is not in the state this run
 * started from (another run moved it) is refused, never overwritten.
 */
function writeRecord(
  file: string,
  host: string,
  expected: BootstrapState | undefined,
  next: { state: BootstrapState; digest?: string | undefined },
): void {
  const held = readRecord(file, host);
  if (held?.state !== expected)
    throw new BootstrapError(
      `${file} changed while this run was working (it was ${expected ?? "absent"}, it is ${held?.state ?? "absent"}): run again`,
    );
  const body: BootstrapRecord = {
    version: 1,
    host,
    state: next.state,
    ...(next.digest ? { digest: next.digest } : {}),
  };
  const text = `${JSON.stringify(body, null, 2)}\n`;
  if (held && fs.readFileSync(file, "utf8") === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The folder ignores itself: nothing in it is meant to be committed.
  const ignore = path.join(path.dirname(file), "..", ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function previewDigest(preview: string): string {
  return sha256(preview).slice(0, 16);
}

export async function runBootstrap(
  deps: BootstrapDeps,
): Promise<BootstrapReport> {
  if (!HOST_ID.test(deps.host))
    throw new BootstrapError(
      `bootstrap takes a host id (hosts/<id>.yml), not \`${deps.host}\``,
    );
  const file = recordPath(deps.root, deps.host);
  const held = readRecord(file, deps.host);
  const previous = held?.state ?? null;
  let state: BootstrapState = held?.state ?? bootstrapLifecycle.initial;
  let digest = held?.digest;
  const effects: string[] = [];
  const report: BootstrapReport = {
    host: deps.host,
    state,
    previous,
    ok: false,
    effects,
    problems: [],
    grants: [],
    written: [],
    next: [],
  };
  const feed = (event: BootstrapEvent): void => {
    const r = transition(bootstrapLifecycle, state, event);
    if (!r.ok)
      throw new BootstrapError(`bootstrap: ${state} cannot take ${event}`);
    state = r.state;
    effects.push(...r.effects);
  };
  const finish = (): BootstrapReport => {
    if (state !== "previewed" && state !== "approved") digest = undefined;
    if (state !== previous || digest !== held?.digest)
      writeRecord(file, deps.host, previous ?? undefined, { state, digest });
    report.state = state;
    report.ok = state === "up";
    if (digest) report.digest = digest;
    const images =
      state === "planned" || state === "up" ? undefined : deps.images?.();
    report.next = [
      ...(images ? [images] : []),
      ...nextSteps(report, deps.host),
    ];
    return report;
  };

  if (state === "up") return finish();

  // 1. The files.
  const hostFile = path.join(deps.root, "hosts", `${deps.host}.yml`);
  const fleetFile = fleetFileIn(deps.root);
  const missing = (): string[] =>
    [
      fs.existsSync(hostFile) ? "" : `hosts/${deps.host}.yml`,
      fs.existsSync(fleetFile) ? "" : FLEET_FILE,
    ].filter(Boolean);
  if (missing().includes(`hosts/${deps.host}.yml`) && deps.initHost) {
    const r = deps.initHost();
    report.written.push(...r.written);
    report.problems.push(...r.errors);
  }
  if (missing().includes(FLEET_FILE) && deps.initFleet) {
    const r = deps.initFleet();
    report.written.push(...r.written);
    report.problems.push(...r.errors);
  }
  const absent = missing();
  if (absent.length) {
    report.problems.push(...absent.map((f) => `${f} is missing`));
    feed("files_missing");
    return finish();
  }

  report.written.push(...(deps.nameHost?.() ?? []));

  // 2. They parse.
  const invalid = await deps.validate();
  if (invalid.length) {
    report.problems.push(...invalid);
    feed("invalid");
    return finish();
  }

  // 3. The credentials only a person can give.
  const plan = await deps.grants();
  if (!plan.ok) {
    report.grants = plan.rows
      .filter((r) => r.state !== "stored")
      .map((r) => ({
        name: r.name,
        required: r.required,
        method: r.method,
        what: r.what,
        how: r.how,
      }));
    if (plan.storeError)
      report.problems.push(`the store could not be read: ${plan.storeError}`);
    feed("grants_missing");
    return finish();
  }
  feed("grants_held");

  // 4. Did the owner's run create the host?
  if (state === "approved" && (await deps.isUp()) === true) {
    feed("observed_up");
    return finish();
  }

  // 5. The preview, and what a person said about it.
  const now = previewDigest(await deps.preview());
  const same =
    (state === "previewed" || state === "approved") && digest === now;
  feed(same ? "preview_same" : "preview_made");
  digest = now;
  if (deps.approve !== undefined)
    feed(deps.approve === now ? "approval_matches" : "approval_mismatch");
  return finish();
}

function nextSteps(r: BootstrapReport, host: string): string[] {
  const has = (e: string) => r.effects.includes(e);
  switch (r.state) {
    case "planned":
      return has("report-files")
        ? [
            `write the missing file(s): \`hq init host --profile <profile> --id ${host} …\` and \`hq init fleet --host ${host} --repo <owner/name> (--users <login> | --org <organisation>)\`, or pass those flags to \`hq setup host --host ${host}\` and it writes them`,
          ]
        : ["fix what is listed, then run it again"];
    case "awaiting_grants":
      return [
        "a person gives the credentials listed (never in a chat): names and who acts are above; for a console credential put NAME=value lines in a private file and run `hq secrets import --host " +
          host +
          " --env-file <file>`",
        `then run \`hq setup host --host ${host}\` again`,
      ];
    case "ready":
      return [`run \`hq setup host --host ${host}\` again`];
    case "previewed":
      return [
        `read the preview, then approve exactly it: \`hq setup host --host ${host} --approve ${r.digest ?? "<digest>"}\``,
      ];
    case "approved":
      return [
        `the owner creates the host from their own run: \`hq host up --host ${host}\` where the state token is held, or the \`host-up\` action of the host workflow`,
        `run \`hq setup host --host ${host}\` again to see it appear`,
      ];
    case "up":
      return [
        "the host exists; each developer's pod is made by `hq container provision` (the `provision` action of the pod workflow)",
      ];
  }
}

export function renderBootstrap(r: BootstrapReport): string {
  const lines = [`host ${r.host}: ${r.state}`];
  if (r.previous !== r.state)
    lines.push(`  (was ${r.previous ?? "not started"})`);
  for (const w of r.written) lines.push(`  wrote ${w}`);
  for (const p of r.problems) lines.push(`  ${p}`);
  if (r.grants.length) {
    lines.push(
      "",
      "credentials still needed (names only; a person gives them):",
    );
    for (const g of r.grants)
      lines.push(
        `  ${g.required ? "needs   " : "optional"} ${g.name} [${g.method}]: ${g.what}`,
        `           ${g.how}`,
      );
    if (r.grants.some((g) => g.method === "console"))
      lines.push("", phoneRoute(r.host));
  }
  if (r.effects.includes("refuse-approval"))
    lines.push(
      "",
      "the approval does not match the current preview and was refused",
    );
  if (r.effects.includes("withdraw-approval"))
    lines.push(
      "",
      "the plan changed since it was approved: the approval is withdrawn",
    );
  if (r.digest) lines.push("", `preview digest: ${r.digest}`);
  if (r.next.length) lines.push("", ...r.next.map((n) => `next: ${n}`));
  return lines.join("\n");
}
