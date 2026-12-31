import * as fs from "node:fs";
import * as path from "node:path";
import { renderWritten } from "../init/render.ts";
import { enginePin, renderPinNote } from "../replica/engine-pin.ts";
import { FLEET_DIR, fleetFileIn } from "../fleet/fleet-file.ts";
import { hqRepoDir } from "../fleet/hq.ts";
import { loadHqFleet } from "../fleet/list.ts";
import { hqImages, imagesStep } from "../init/hq-images.ts";
import {
  renderInitDevcontainer,
  initDevcontainer,
} from "../init/init-devcontainer.ts";
import {
  initFleet,
  renderInitFleet,
  type InitFleetOptions,
} from "../init/init-fleet.ts";
import { initHost, type InitHostOptions } from "../init/init-host.ts";
import { initRepo, PROFILES, renderInit } from "../init/init.ts";
import { initWorkflow } from "../init/init-workflow.ts";
import { edgeAccountFromEnv } from "../providers/edge-account.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import { renderRepoNew, repoNew } from "../init/repo-new.ts";
import { initStandard } from "../standard/init.ts";
import { listStandards, standardSearchDirs } from "../standard/load.ts";
import { engineDeps } from "./shared.ts";
import {
  commaList,
  flagString,
  flagValues,
  type Io,
  type VerbContext,
} from "./context.ts";

/**
 * The verbs that write a repository's or an HQ's first files: `init`,
 * `init host`, `init fleet`, `init workflow`, `init devcontainer`, `repo new`.
 */

export async function initVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const str = (n: string) => flagString(flags, n);
  // `--profile` names a kind of repository (static-site, worker, …) or a standard: the
  // engine's own (`repo`), the sets `replica.json` names, or a folder given as --standards.
  const standards = str("standards") ?? io.env.ORCHESTRATOR_STANDARDS_DIR;
  const dirs = standardSearchDirs(standards ? [standards] : []);
  const profile = str("profile");
  const isStandard =
    profile !== undefined &&
    !(PROFILES as readonly string[]).includes(profile) &&
    listStandards(dirs).includes(profile);
  const init = (o: Parameters<typeof initRepo>[0]) =>
    isStandard ? initStandard(o, profile, dirs) : initRepo(o);
  // Only a standard's config carries the engine pin: a bare or profile config has none to fill.
  const pin = isStandard
    ? enginePin({ ref: str("ref"), release: str("release") })
    : { ref: str("ref"), release: str("release") };
  const r = init({
    dir: str("dir") ?? ".",
    name: str("name"),
    zone: str("zone"),
    static: flags.static === true,
    profile: str("profile"),
    account: str("account"),
    ref: pin.ref,
    release: pin.release,
  });
  const note = r.ok ? renderPinNote(pin) : undefined;
  if (note) io.out(note);
  (r.ok ? io.out : io.err)(renderInit(r));
  return r.ok ? 0 : 1;
}

export async function initHostVerb(ctx: VerbContext): Promise<number> {
  const { io } = ctx;
  const deps = engineDeps(io);
  const opts = await withAccountFromToken(
    hostInitOptions(ctx.flags, deps.root, io.env),
    io,
    deps.fetch,
  );
  const r = initHost(opts);
  const images = r.spec && imagesStep(r.spec, opts.dir);
  if (images) r.next.unshift(images);
  (r.ok ? io.out : io.err)(renderWritten(r));
  return r.ok ? 0 : 1;
}

export async function initFleetVerb(ctx: VerbContext): Promise<number> {
  const r = initFleet(fleetInitOptions(ctx.flags));
  (r.ok ? ctx.io.out : ctx.io.err)(renderInitFleet(r));
  return r.ok ? 0 : 1;
}

/** `init workflow --host <id>`: the host's caller workflow, written once with the engine pinned (init-workflow.ts). */
export async function initWorkflowVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const str = (n: string) => flagString(flags, n);
  const pin = enginePin({ ref: str("ref"), release: str("release") });
  const r = initWorkflow({
    dir: str("dir") ?? ".",
    host: str("host"),
    ref: pin.ref,
    release: pin.release,
  });
  const note = r.ok ? renderPinNote(pin) : undefined;
  if (note) io.out(note);
  (r.ok ? io.out : io.err)(renderWritten(r));
  return r.ok ? 0 : 1;
}

export async function initDevcontainerVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const str = (n: string) => flagString(flags, n);
  // Run in an HQ, the base image is the one that HQ builds; a repository on its own has no HQ to ask.
  const { root } = engineDeps(io);
  const own =
    str("image") === undefined && fs.existsSync(root)
      ? hqImages(root)?.namespace
      : undefined;
  const r = initDevcontainer({
    dir: str("dir") ?? ".",
    name: str("name"),
    image: str("image"),
    imageNamespace: str("image-namespace") ?? own,
    ports: flagValues(flags, "port"),
    postgres: flags.postgres === true,
    engine: str("engine"),
  });
  (r.ok ? io.out : io.err)(renderInitDevcontainer(r));
  return r.ok ? 0 : 1;
}

/** `repo new <name>`: a new repository next to the HQ, with every feature, and its fleet entry (repo-new.ts). */
export async function repoNewVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const str = (n: string) => flagString(flags, n);
  const name = ctx.args[0];
  const stray = ctx.args.slice(1);
  const bad =
    name === undefined
      ? "repo new needs the repository's name: repo new <name> [--profile …] [--write]"
      : stray.length
        ? `unexpected ${stray.map((a) => `\`${a}\``).join(" ")}: repo new takes one name`
        : undefined;
  if (bad !== undefined) {
    io.err(`error: ${bad}`);
    return 2;
  }
  const standards = str("standards") ?? io.env.ORCHESTRATOR_STANDARDS_DIR;
  const pin = enginePin({ ref: str("ref"), release: str("release") });
  const r = repoNew({
    name: name!,
    profile: str("profile"),
    fleet: str("fleet"),
    owner: str("owner"),
    ref: pin.ref,
    release: pin.release,
    standard: str("standard"),
    standards: standards ? [standards] : [],
    write: flags.write === true,
    workspaceRoot: str("workspace-root"),
    env: io.env,
  });
  if (flags.json === true) io.out(JSON.stringify(r, null, 2));
  else {
    const note = r.ok ? renderPinNote(pin) : undefined;
    if (note) io.out(note);
    (r.ok ? io.out : io.err)(renderRepoNew(r));
  }
  return r.status === "usage" ? 2 : r.ok ? 0 : 1;
}

/**
 * `--account` is the Cloudflare account that holds the state and the edge. When it is not given and the shell holds
 * the account's token, ask Cloudflare whose it is: one account means that is the answer.
 */
export async function withAccountFromToken(
  o: InitHostOptions,
  io: Io,
  fetch: FetchLike,
): Promise<InitHostOptions> {
  const needsAccount = o.profile === "hetzner" || o.state === "r2";
  if (o.account || !needsAccount) return o;
  const found = await edgeAccountFromEnv(io.env, fetch);
  if (!found) return o;
  io.err(
    `using the one Cloudflare account this token sees${found.name ? `: ${found.name}` : ""} (pass --account to name another)`,
  );
  return { ...o, account: found.id };
}

/** The HQ's own repository and, where it has a fleet file, the checkouts that file lists. */
function checkoutsOf(dir: string): string[] {
  const loaded = loadHqFleet(fleetFileIn(dir));
  return [
    hqRepoDir(path.resolve(dir)),
    ...(loaded.status === "ok"
      ? loaded.value.rows.filter((r) => r.present).map((r) => r.dir)
      : []),
  ];
}

/** The `init host` flags, read once for `init host` and for `bootstrap`. */
export function hostInitOptions(
  flags: VerbContext["flags"],
  root: string,
  env: NodeJS.ProcessEnv,
): InitHostOptions {
  const str = (n: string) => flagString(flags, n);
  const ci = (env.CI ?? "").trim().toLowerCase();
  const dir = str("dir") ?? root;
  const profile = str("profile");
  // A server's images are the ones this HQ's own repository builds, unless the person names others.
  // GitHub makes a package private, so the host also needs the token that reads them.
  const own =
    profile !== undefined &&
    profile !== "docker" &&
    str("image-namespace") === undefined &&
    str("image-signer") === undefined
      ? hqImages(dir)
      : undefined;
  return {
    // The HQ folder (`root`): every host verb reads `hosts/<id>.yml` there.
    dir,
    profile,
    id: str("id"),
    zone: str("zone"),
    email: str("email"),
    address: str("address"),
    sshUser: str("ssh-user"),
    terraform: str("terraform"),
    terraformOutput: str("terraform-output"),
    checkouts: profile === "ssh" ? checkoutsOf(dir) : [],
    state: str("state"),
    region: str("region"),
    stateBucket: str("state-bucket"),
    instanceType: str("instance-type"),
    hostedZone: str("hosted-zone"),
    account: str("account"),
    serverType: str("server-type"),
    location: str("location"),
    tag: str("tag"),
    gateway: flags.gateway === true,
    tailnet: str("tailnet"),
    gatewayTag: str("gateway-tag"),
    // `setup host` writes the fleet file too: the first person it is for manages it.
    managers:
      flags.gateway === true && flags.managers === undefined
        ? commaList(flags.users).slice(0, 1)
        : commaList(flags.managers),
    imageNamespace: own?.namespace ?? str("image-namespace"),
    imageSigner: own?.signer ?? str("image-signer"),
    privateImages: own !== undefined || flags["private-images"] === true,
    port: str("port"),
    ci: ci !== "" && ci !== "false" && ci !== "0",
  };
}

/** The `init fleet` flags, read once for `init fleet` and for `bootstrap` (which names the host itself). */
export function fleetInitOptions(
  flags: VerbContext["flags"],
  host?: string,
): InitFleetOptions {
  const str = (n: string) => flagString(flags, n);
  return {
    dir: str("dir") ?? FLEET_DIR,
    host: host ?? str("host"),
    repos: commaList(flags.repo),
    workspaces: commaList(flags.workspace),
    default: str("default"),
    users: commaList(flags.users),
    org: str("org"),
  };
}
