import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { lineBuffer } from "../shared/lines.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import {
  readFeatureManifest,
  type FeatureManifest,
} from "../features/build.ts";
import { machineBuildArgs, renderMachineImageBuild } from "../host/images.ts";
import { buildEgress, machineEgress } from "../pod/egress.ts";
import { engineArgv, withEngine } from "../runtime/compose/engine.ts";
import { baseImageRef, hostNetImage, replicaRoot } from "../replica/replica.ts";
import { isMachineImage } from "../schema/safe.ts";
import { hostVerb } from "./shared.ts";
import { flagString, UsageError, type VerbContext } from "./context.ts";
import {
  adoptImage,
  contributed,
  featuresToInstall,
  filesDockerfile,
  imageEnv,
  imageMetadata,
  findDevcontainer,
  imageUser,
  needsOwnBuild,
  ownBuildFile,
  renderAdoptDockerfile,
} from "../devcontainer/build.ts";
import {
  composePaths,
  loadComposeFiles,
  localFile,
  type ComposeBuild,
} from "../devcontainer/compose.ts";
import { parseJsonc } from "../devcontainer/jsonc.ts";
import { lifecycleHooks } from "../devcontainer/lifecycle.ts";
import { imageBuildReasons, withService } from "../devcontainer/ordinary.ts";
import { readDevcontainer } from "../devcontainer/read.ts";
import { repositoryOf } from "../devcontainer/repository.ts";

/** Runs a program; its lines go to `line` as they come. Tests inject one. */
export type BuildRunner = (
  command: string,
  args: readonly string[],
  o: { env: NodeJS.ProcessEnv; line: (text: string) => void },
) => Promise<{ code: number; stdout: string }>;

const run: BuildRunner = (command, args, o) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: o.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    for (const stream of [child.stdout, child.stderr]) {
      const lines = lineBuffer(o.line);
      stream.setEncoding("utf8");
      stream.on("data", (text: string) => {
        if (stream === child.stdout) stdout += text;
        lines.push(text);
      });
      stream.on("end", lines.end);
    }
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
  });

/** The Dev Containers CLI, the standard's own implementation, at the version this engine pins. */
const devcontainersCli = (): string =>
  path.join(
    path.dirname(
      fileURLToPath(import.meta.resolve("@devcontainers/cli/package.json")),
    ),
    "devcontainer.js",
  );

/**
 * Step 1: the repository's own image, under a name of this run; or the file's `image`, pulled when it is
 * not here.
 */
async function ownImage(
  raw: Record<string, unknown>,
  at: { file: string; workspace: string },
  must: (what: string, command: string, args: string[]) => Promise<string>,
): Promise<string> {
  if (!needsOwnBuild(raw)) return raw.image as string;
  const ref = `localhost/hq/build-${randomUUID().slice(0, 8)}:own`;
  const folder = path.join(
    path.dirname(at.file),
    `.hq-build-${randomUUID().slice(0, 8)}`,
  );
  fs.mkdirSync(folder);
  try {
    const config = path.join(folder, "devcontainer.json");
    fs.writeFileSync(config, JSON.stringify(ownBuildFile(raw), null, 2));
    await must("the repository's own image", process.execPath, [
      devcontainersCli(),
      "build",
      ...["--workspace-folder", at.workspace],
      ...["--config", config],
      ...["--image-name", ref],
      "--no-lockfile",
    ]);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
  return ref;
}

/** `devcontainer build [<dir or file>] [--host <id>] [--tag <ref>] [--from <image>] [--push] [--print]` (build.ts). */
export async function devcontainerBuildVerb(
  ctx: VerbContext,
  runner: BuildRunner = run,
): Promise<number> {
  const { io, flags } = ctx;
  if (ctx.args.length > 1)
    throw new UsageError(
      "devcontainer build takes one repository folder, or one dev-container file",
    );
  const at = findDevcontainer(path.resolve(ctx.args[0] ?? "."));
  const text = fs.readFileSync(at.file, "utf8");
  const raw = parseJsonc(text) as Record<string, unknown>;
  // It runs where the container is made, before it is: a file it writes may be one the build reads.
  if (
    flags.print !== true &&
    (flagString(flags, "tag") || imageBuildReasons(raw).length)
  )
    for (const hook of lifecycleHooks(
      "initializeCommand",
      raw.initializeCommand,
    ).hooks) {
      const command = typeof hook === "string" ? hook : hook.run;
      io.out(`initializeCommand: ${command}`);
      const r = await runner(
        "sh",
        ["-c", 'cd "$1" && eval "$2"', "sh", at.workspace, command],
        { env: io.env, line: io.out },
      );
      if (r.code !== 0)
        io.err(`warning: initializeCommand failed (exit ${r.code})`);
    }
  const spec = flagString(flags, "host") ? hostVerb(ctx, "").spec : undefined;
  const inRepo = path.relative(at.workspace, at.file);
  const read = readDevcontainer(text, {
    label: at.file,
    hostRef: "./host.yml",
    repo: repositoryOf(at.file, text),
    path: inRepo,
    files: await loadComposeFiles(text, inRepo, (p) =>
      localFile(path.join(at.workspace, p)),
    ),
    imageNamespace: spec?.image?.namespace,
    env: io.env,
  });
  if (!read.ok) throw new UsageError(read.errors.join("\n"));
  const tag = flagString(flags, "tag") ?? read.builds?.ref;
  if (!tag) {
    io.out(
      `nothing to build: a pod runs ${read.manifest.image.ref} as it is (--tag <ref> builds one all the same)`,
    );
    return 0;
  }
  const base =
    flagString(flags, "from") ?? (spec ? hostNetImage(spec) : baseImageRef());
  const root = replicaRoot();
  const requests = featuresToInstall(raw);
  const manifests: Record<string, FeatureManifest> = {};
  for (const r of requests)
    manifests[r.name] = readFeatureManifest(root, r.name);

  if (flags.print === true) {
    io.out(
      renderAdoptDockerfile({
        from: needsOwnBuild(raw)
          ? "<the repository's own image>"
          : (raw.image as string),
        base,
        user: imageUser(raw, {}),
        env: imageEnv([raw.containerEnv, raw.remoteEnv]),
        requests,
        manifests,
      }).trimEnd(),
    );
    return 0;
  }

  const must = async (
    what: string,
    command: string,
    args: string[],
  ): Promise<string> => {
    const r = await runner(command, args, {
      // The Dev Containers CLI writes a Compose service's Dockerfile to its own folder in /tmp, and Docker's builder
      // refuses to read a file outside the project unless it is told not to ask.
      env: { ...io.env, BUILDX_BAKE_ENTITLEMENTS_FS: "0" },
      line: io.out,
    });
    if (r.code !== 0)
      throw new Error(`${what} could not be built (exit ${r.code})`);
    return r.stdout;
  };
  const quiet = async (args: string[]): Promise<string | undefined> => {
    const [program, ...rest] = engineArgv(spec ?? {}, args);
    const r = await runner(program!, rest, { env: io.env, line: () => {} });
    return r.code === 0 ? r.stdout : undefined;
  };
  const present = (ref: string): Promise<string | undefined> =>
    quiet(["image", "inspect", ref, "--format", "{{json .Config}}"]);
  const pulled = async (ref: string): Promise<string> => {
    const here =
      (await present(ref)) ??
      ((await quiet(["pull", ref])) !== undefined
        ? await present(ref)
        : undefined);
    if (here === undefined)
      throw new ActionNeededError(
        isMachineImage(ref)
          ? `${ref} is not on this machine: \`hq host images --host <id>\` builds the host's images here`
          : `${ref} could not be pulled: sign in to its registry (\`docker login\`), or check the name`,
      );
    return here;
  };

  await pulled(base);
  if (read.builds) io.out(`building ${tag}: ${read.builds.reasons.join("; ")}`);
  const from = await ownImage(raw, at, must);
  try {
    const config = JSON.parse(await pulled(from)) as {
      User?: string;
      Labels?: Record<string, string> | null;
    };
    const metadata = imageMetadata(config.Labels?.["devcontainer.metadata"]);
    const { runs, warnings } = contributed(metadata);
    for (const w of warnings) io.out(`::warning::${w}`);
    await must(`${tag}`, "bash", [
      "-c",
      withEngine(
        renderMachineImageBuild(
          [
            adoptImage({
              ref: tag,
              from,
              base,
              user: imageUser(raw, { user: config.User, metadata }),
              env: imageEnv([
                ...metadata.map((m) => m.remoteEnv),
                raw.containerEnv,
                raw.remoteEnv,
              ]),
              runs,
              requests,
              manifests,
            }),
          ],
          root,
          buildEgress(
            machineEgress(
              {
                id: "this machine",
                transport: { provider: "local" },
                egress: spec?.egress,
              },
              io.env,
            ),
          ),
          spec ? machineBuildArgs(spec) : {},
        ),
        spec?.containerEngine,
      ),
    ]);
  } finally {
    if (from !== raw.image) await quiet(["image", "rm", from]);
  }
  const beside = read.beside.map((b) => ({
    ...b,
    image: withService(tag, b.name),
  }));
  await buildBeside(beside, {
    raw,
    at,
    inRepo,
    engine: spec ?? {},
    must,
    warn: (l) => io.err(`warning: ${l}`),
  });
  for (const { image } of beside) io.out(`built ${image}`);
  if (flags.push === true)
    for (const ref of [tag, ...beside.map((s) => s.image)]) {
      const [program, ...rest] = engineArgv(spec ?? {}, ["push", ref]);
      await must(`${ref} (the push)`, program!, rest);
    }
  return 0;
}

/** The images of the compose file's other services: those with a `build` by the Compose program, then the files each mounts, copied in. */
async function buildBeside(
  beside: readonly ComposeBuild[],
  o: {
    raw: Record<string, unknown>;
    at: { file: string; workspace: string };
    inRepo: string;
    engine: Parameters<typeof engineArgv>[0];
    must: (what: string, command: string, args: string[]) => Promise<string>;
    warn: (line: string) => void;
  },
): Promise<void> {
  if (beside.length === 0) return;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "hq-build-"));
  const engine = async (what: string, args: string[]): Promise<void> => {
    const [program, ...rest] = engineArgv(o.engine, args);
    await o.must(what, program!, rest);
  };
  try {
    const own = beside.filter((s) => s.from === undefined);
    if (own.length) {
      const override = path.join(work, "names.json");
      fs.writeFileSync(
        override,
        JSON.stringify({
          services: Object.fromEntries(
            own.map((s) => [s.name, { image: s.image }]),
          ),
        }),
      );
      await engine(own.map((s) => s.image).join(", "), [
        "compose",
        ...["--project-name", path.basename(work).toLowerCase()],
        ...composePaths(o.raw, o.inRepo).flatMap((f) => [
          "--file",
          path.join(o.at.workspace, f),
        ]),
        ...["--file", override],
        "build",
        ...own.map((s) => s.name),
      ]);
    }
    for (const s of beside.filter((b) => b.files.length)) {
      const context = path.join(work, s.name);
      fs.mkdirSync(context);
      for (const [i, f] of s.files.entries()) {
        const source = path.join(o.at.workspace, f.from);
        const copy = path.join(context, String(i));
        // Compose makes the folder of a mount that is not there.
        if (fs.existsSync(source))
          fs.cpSync(source, copy, { recursive: true, verbatimSymlinks: true });
        else {
          o.warn(
            `\`${s.name}\`: ${f.from} is not in the repository, so ${f.to} is an empty folder in it, as Compose would make it`,
          );
          fs.mkdirSync(copy);
        }
      }
      fs.writeFileSync(
        path.join(context, "Dockerfile"),
        filesDockerfile(s.from ?? s.image, s.files),
      );
      await engine(s.image, ["build", "--tag", s.image, context]);
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
