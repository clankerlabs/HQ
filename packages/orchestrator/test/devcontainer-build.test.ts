import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { provisionScript } from "../src/container/single-container.ts";
import { containerPaths } from "../src/container/layout.ts";
import {
  featuresToInstall,
  filesDockerfile,
  findDevcontainer,
  contributed,
  imageEnv,
  imageMetadata,
  imageUser,
  needsOwnBuild,
  ownBuildFile,
  renderAdoptDockerfile,
} from "../src/devcontainer/build.ts";
import {
  devcontainerBuildVerb,
  type BuildRunner,
} from "../src/commands/devcontainer.ts";
import { validateFile } from "../src/validate/validate.ts";
import { readFeatureManifest } from "../src/features/build.ts";
import { replicaRoot } from "../src/replica/replica.ts";
import type { Io, VerbContext } from "../src/commands/context.ts";
import { acmeHost } from "./helpers/pod-read.ts";

/**
 * `hq devcontainer build`: what is the repository's own (built by the standard's reference CLI) and what HQ puts
 * on top. The runs here hand every command to a fake; a real build needs a container engine.
 */

const OURS = "ghcr.io/clankerlabs/features";

let dir: string;
beforeEach(() => {
  dir = tempDir("hq-dcb-");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("what is built, and from what", () => {
  it("only a Dockerfile, a compose file or a Feature of someone else needs a build of the repository's own", () => {
    assert.equal(needsOwnBuild({ image: "debian:12" }), false);
    assert.equal(
      needsOwnBuild({
        image: "debian:12",
        features: { [`${OURS}/mosh:1`]: {} },
      }),
      false,
    );
    assert.equal(needsOwnBuild({ build: { dockerfile: "Dockerfile" } }), true);
    assert.equal(needsOwnBuild({ dockerFile: "Dockerfile" }), true);
    assert.equal(needsOwnBuild({ dockerComposeFile: "compose.yml" }), true);
    assert.equal(
      needsOwnBuild({ image: "debian:12", features: { "./own": {} } }),
      true,
    );
  });

  it("the file the standard's CLI is given sits one folder deeper: its paths follow, and HQ's Features are left for HQ", () => {
    assert.deepEqual(
      ownBuildFile({
        build: { dockerfile: "Dockerfile", context: "..", args: { A: "1" } },
        features: { "./own": { x: 1 }, [`${OURS}/mosh:1`]: {} },
      }),
      {
        build: {
          dockerfile: "../Dockerfile",
          context: "../..",
          args: { A: "1" },
        },
        features: { "./../own": { x: 1 } },
      },
    );
    assert.deepEqual(ownBuildFile({ dockerFile: "D", image: "x" }), {
      dockerFile: "../D",
      context: "..",
      image: "x",
    });
    assert.deepEqual(
      ownBuildFile({ dockerComposeFile: ["a.yml", "/abs/b.yml"] }),
      { dockerComposeFile: ["../a.yml", "/abs/b.yml"] },
    );
    assert.deepEqual(ownBuildFile({ dockerComposeFile: "../c.yml" }), {
      dockerComposeFile: "../../c.yml",
    });
  });

  it("the user is the file's, then the image's own metadata (the last word wins), then the image's", () => {
    const metadata = imageMetadata(
      JSON.stringify([
        { remoteUser: "first" },
        { remoteUser: "last", containerUser: "c" },
      ]),
    );
    assert.equal(
      imageUser({ remoteUser: "me" }, { metadata, user: "root" }),
      "me",
    );
    assert.equal(imageUser({}, { metadata, user: "root" }), "last");
    assert.equal(
      imageUser({}, { metadata: imageMetadata("not json"), user: "app:app" }),
      "app",
    );
    assert.equal(imageUser({}, {}), "");
  });

  it("what Features and the base image bring along runs in the pod, and what a pod is not given is said", () => {
    const { runs, warnings } = contributed(
      imageMetadata(
        JSON.stringify([
          {
            id: "ghcr.io/acme/features/mq:1",
            entrypoint: "/usr/local/share/mq-init.sh",
            postCreateCommand: { mq: "mq setup" },
            postStartCommand: "mq start",
            mounts: ["source=mq,target=/mq,type=volume"],
            privileged: true,
          },
          { onCreateCommand: ["a", "b c"], remoteUser: "vscode" },
        ]),
      ),
    );
    assert.deepEqual(runs.entrypoints, ["/usr/local/share/mq-init.sh"]);
    assert.deepEqual(runs.hooks.postClone, ["a 'b c'"]);
    assert.equal(runs.hooks.provision.length, 2);
    assert.deepEqual(runs.hooks.provision[0]!, { name: "mq", run: "mq setup" });
    assertParts(runs.hooks.provision[1]!, {
      name: "postStartCommand",
      fatal: false,
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /mq:1 asks for `mounts`, `privileged`/);
  });

  it("a variable made from the image's own environment is written into the image; the others are not", () => {
    assert.deepEqual(
      imageEnv([
        undefined,
        { PATH: "${containerEnv:PATH}:/opt/a$b", PLAIN: "x" },
        {
          V: "${containerEnv:V:none}",
          LOCAL: "${localEnv:A}${containerEnv:B}",
        },
      ]),
      { PATH: "${PATH}:/opt/a\\$b", V: "${V:-none}" },
    );
  });

  it("installs a Feature the base image holds only when the file sets an option of it", () => {
    const names = (features: Record<string, unknown>) =>
      featuresToInstall({ features }).map((f) => f.name);
    assert.deepEqual(
      names({ [`${OURS}/claude-code:1`]: {}, [`${OURS}/mosh:1`]: {} }),
      ["mosh"],
    );
    assert.deepEqual(names({ [`${OURS}/tsx:1`]: { version: "4.20.6" } }), [
      "tsx",
    ]);
  });

  it("finds the file of a folder, and the workspace of a file", () => {
    const at = path.join(dir, ".devcontainer", "devcontainer.json");
    assert.throws(() => findDevcontainer(dir), {
      message: /has no dev-container file/,
    });
    fs.mkdirSync(path.dirname(at));
    fs.writeFileSync(at, "{}");
    assert.deepEqual(findDevcontainer(dir), { file: at, workspace: dir });
    assert.deepEqual(findDevcontainer(at), { file: at, workspace: dir });
    const loose = path.join(dir, "devcontainer.json");
    fs.writeFileSync(loose, "{}");
    assert.deepEqual(findDevcontainer(loose), { file: loose, workspace: dir });
  });

  it("the second step starts from the repository's image, takes HQ's programs from the base and runs HQ's Features on HQ's Node", () => {
    const requests = featuresToInstall({
      features: { [`${OURS}/mosh:1`]: {} },
    });
    const text = renderAdoptDockerfile({
      from: "own:1",
      base: "base:1",
      user: "vscode",
      requests,
      manifests: { mosh: readFeatureManifest(replicaRoot(), "mosh") },
    });
    assert.ok(
      text.includes("FROM base:1 AS hq\nFROM own:1\nUSER root\n"),
      text,
    );
    assert.ok(text.includes('adopt-image.sh /tmp/hq "vscode"'), text);
    assert.match(
      text,
      /on-hq-node\.sh \/tmp\/factory-features\/install-feature\.sh \/tmp\/factory-features\/src\/mosh/,
    );
    assert.ok(text.includes('ENTRYPOINT ["/opt/factory/entrypoint.sh"]'), text);
    assert.ok(!text.includes("image-runs.json"), text);
    // An image used as root says so, for its setup commands.
    const root = renderAdoptDockerfile({
      from: "own:1",
      base: "base:1",
      user: "",
      requests: [],
      manifests: {},
    });
    const [, runs] = /echo (\S+) \| base64 -d/.exec(root)!;
    assertParts(JSON.parse(Buffer.from(runs!, "base64").toString()), {
      root: true,
    });
  });
});

const cloneOf = (url: string) => {
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "config", "remote.origin.url", url]);
};

describe("validate of a file that names no repository", () => {
  const named = async () => {
    const file = path.join(dir, ".devcontainer.json");
    fs.writeFileSync(file, JSON.stringify({ image: "python:3.12" }));
    const report = await validateFile(file, {
      hostRef: "repo:acme/hq@main:hosts/one.yml",
      offline: true,
    });
    assert.deepEqual(report.errors, []);
    return report.kind === "devcontainer" ? report.manifest?.repo : undefined;
  };

  it("takes the clone's own address and default branch", async () => {
    cloneOf("git@github.com:acme/shop.js.git");
    execFileSync("git", [
      ...["-C", dir, "symbolic-ref"],
      ...["refs/remotes/origin/HEAD", "refs/remotes/origin/trunk/dev"],
    ]);
    assertParts(await named(), {
      name: "shop-js",
      url: "https://github.com/acme/shop.js",
      defaultBranch: "trunk/dev",
    });
  });

  it("takes the folder's name where it is no clone", async () => {
    assert.match((await named())!.name, /^[a-z0-9-]+$/);
  });
});

describe("devcontainer build", () => {
  function world(file: Record<string, unknown>, missing: string[] = []) {
    fs.mkdirSync(path.join(dir, ".devcontainer"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".devcontainer", "devcontainer.json"),
      JSON.stringify(file),
    );
    cloneOf("https://github.com/acme/shop.git");
    const ran: string[] = [];
    const given: unknown[] = [];
    const runner: BuildRunner = async (command, args) => {
      ran.push([path.basename(command), ...args].join(" "));
      if (args.includes("--config"))
        given.push(
          JSON.parse(
            fs.readFileSync(args[args.indexOf("--config") + 1]!, "utf8"),
          ),
        );
      if (missing.some((m) => args.includes(m))) return { code: 1, stdout: "" };
      return {
        code: 0,
        stdout: args.includes("inspect")
          ? JSON.stringify({ User: "root", Labels: null })
          : "",
      };
    };
    const out: string[] = [];
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      env: {},
    };
    const build = (flags: VerbContext["flags"] = {}) =>
      devcontainerBuildVerb({ args: [dir], flags, argv: [], io }, runner);
    return { ran, given, out, build };
  }
  const left = () =>
    fs
      .readdirSync(path.join(dir, ".devcontainer"))
      .filter((f) => f.startsWith(".hq-build"));

  it("builds the repository's own image with the standard's CLI, then HQ's on top, and leaves nothing behind", async () => {
    const w = world({ build: { dockerfile: "Dockerfile" } });
    assert.equal(await w.build({ from: "base:1", push: true }), 0);
    assert.deepEqual(w.given, [
      { build: { dockerfile: "../Dockerfile", context: ".." } },
    ]);
    assert.equal(
      w.ran.some((r) => /devcontainer\.js build /.test(r)),
      true,
    );
    assert.match(w.ran.at(-2)!, /^docker image rm localhost\/hq\/build-/);
    assert.equal(w.ran.at(-1), "docker push ghcr.io/acme/shop-dev:latest");
    assert.deepEqual(left(), []);
  });

  it("the compose file's other services that have a `build` are built by the Compose program, each under its own name", async () => {
    const w = world({ dockerComposeFile: "compose.yml", service: "app" });
    fs.writeFileSync(
      path.join(dir, ".devcontainer", "compose.yml"),
      "services:\n  app: { build: . }\n  jobs: { build: ./jobs }\n  db: { image: postgres }\n",
    );
    assert.equal(await w.build({ from: "base:1", push: true }), 0);
    const built = w.ran.filter((r) => /^docker compose /.test(r));
    assert.equal(built.length, 1);
    assert.match(
      built[0]!,
      /--file \S+\/\.devcontainer\/compose\.yml --file \S+\.json build jobs$/,
    );
    assert.deepEqual(
      w.ran.filter((r) => /^docker push/.test(r)),
      [
        "docker push ghcr.io/acme/shop-dev:latest",
        "docker push ghcr.io/acme/shop-dev-jobs:latest",
      ],
    );
    const own = world({ dockerComposeFile: "compose.yml", service: "app" });
    await own.build({ from: "base:1", tag: "mine/dev:2" });
    assert.ok(own.out.join("\n").includes("built mine/dev-jobs:2"));
  });

  it("the repository's files a service mounts are copied into an image of its own", async () => {
    const w = world({ dockerComposeFile: "compose.yml", service: "app" });
    fs.writeFileSync(
      path.join(dir, ".devcontainer", "compose.yml"),
      'services:\n  app: { image: python }\n  db: { image: "postgres:16", volumes: ["./init:/docker-entrypoint-initdb.d"] }\n',
    );
    assert.equal(await w.build({ from: "base:1" }), 0);
    assert.equal(
      w.ran.some(
        (r) =>
          /compose/.test(r) && / build /.test(r) && !/devcontainer\.js/.test(r),
      ),
      false,
    );
    assert.match(
      w.ran.at(-1)!,
      /^docker build --tag ghcr\.io\/acme\/shop-dev-db:latest \S+\/db$/,
    );
    assert.equal(
      filesDockerfile("postgres:16", [{ to: "/a b" }]),
      'FROM postgres:16\nCOPY ["./0","/a b"]\n',
    );
  });

  it("needs no first build for a public image, and never removes it", async () => {
    const w = world({ image: "python:3.12" });
    await w.build({ from: "base:1" });
    assert.equal(
      w.ran.some((r) => /devcontainer\.js/.test(r)),
      false,
    );
    assert.equal(
      w.ran.some((r) => /^docker (image rm|push)/.test(r)),
      false,
    );
  });

  it("a folder that is no clone is named by the file, or by the folder", async () => {
    const at = path.join(dir, "My_App");
    fs.mkdirSync(at);
    const named = async (file: Record<string, unknown>) => {
      fs.writeFileSync(
        path.join(at, ".devcontainer.json"),
        JSON.stringify({ image: "python:3.12", ...file }),
      );
      const out: string[] = [];
      const io: Io = { out: (s) => out.push(s), err: () => {}, env: {} };
      await devcontainerBuildVerb(
        { args: [at], flags: { from: "base:1" }, argv: [], io },
        async () => ({ code: 0, stdout: "{}" }),
      );
      return out.join("\n");
    };
    assert.ok((await named({})).includes("localhost/hq/dev-my-app:latest"));
    assert.ok(
      (
        await named({
          remoteUser: "vscode",
          customizations: { orchestrator: { repo: { name: "shop" } } },
        })
      ).includes("dev-shop:latest"),
    );
  });

  it("a build that fails says which one, and the folder it wrote is gone", async () => {
    const w = world({ dockerFile: "Dockerfile" }, ["--config"]);
    await assert.rejects(w.build({ from: "base:1" }), {
      message: /the repository's own image could not be built/,
    });
    assert.deepEqual(left(), []);
  });

  it("says what to do when the base image is not there", async () => {
    const w = world({ image: "python:3.12" }, ["localhost/hq/factory-base:6"]);
    await assert.rejects(w.build({ from: "localhost/hq/factory-base:6" }), {
      message: /hq host images/,
    });
  });

  it("a file whose image runs as it is has nothing to build; --print prints and runs nothing", async () => {
    const none = world({ image: "ghcr.io/acme/factory-base:6" });
    await none.build();
    assert.ok(none.out.join("\n").includes("nothing to build"));
    const print = world({ image: "python:3.12" });
    await print.build({ print: true, from: "base:1" });
    assert.ok(print.out.join("\n").includes("FROM base:1 AS hq"));
    assert.deepEqual(
      print.ran.filter((r) => r.startsWith("docker")),
      [],
    );
  });
});

describe("a pod on an image of this machine", () => {
  const script = (builtHere?: string) => {
    const spec = acmeHost();
    return provisionScript({
      paths: containerPaths(spec, "me-shop"),
      project: "me-shop",
      files: {
        routes: "",
        manifest: "",
        envFile: "",
        record: "",
        declared: true,
      },
      repoUrl: "https://github.com/acme/shop",
      ...(builtHere ? { builtHere } : {}),
    });
  };

  it("stops before it writes anything when the image was not built yet, and names the command", () => {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "docker"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    const r = spawnSync(
      "bash",
      ["-c", script("localhost/hq/dev-shop:latest")],
      {
        env: { PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf8",
      },
    );
    assert.equal(r.status, 1);
    assert.match(
      r.stderr,
      /localhost\/hq\/dev-shop:latest is not on this machine yet: `hq devcontainer build`/,
    );
    assert.ok(!script().includes("is not on this machine yet"));
  });
});

describe("images/devcontainer/on-hq-node.sh", () => {
  const SCRIPT = path.join(replicaRoot(), "images/devcontainer/on-hq-node.sh");
  it("points a command at HQ's Node in each form pnpm and npm write, and leaves the rest", () => {
    const file = path.join(dir, "tool");
    fs.writeFileSync(
      file,
      '#!/bin/sh\nif [ -x "$basedir/node" ]; then\n  exec "$basedir/node" x\nelse\n  exec node x\nfi\n',
    );
    const js = path.join(dir, "js");
    fs.writeFileSync(js, "#!/usr/bin/env node\nnode\n");
    const binary = path.join(dir, "bin");
    fs.writeFileSync(binary, "\u007fELF  exec node ");
    const r = spawnSync("sh", [SCRIPT, "--rewrite", file, js, binary], {
      encoding: "utf8",
    });
    assert.deepEqual({ code: r.status, err: r.stderr }, { code: 0, err: "" });
    const node = "/opt/factory/node/bin/node";
    assert.equal(
      fs.readFileSync(file, "utf8"),
      `#!/bin/sh\nif [ -x "${node}" ]; then\n  exec "${node}" x\nelse\n  exec ${node} x\nfi\n`,
    );
    assert.equal(fs.readFileSync(js, "utf8"), `#!${node}\nnode\n`);
    assert.equal(fs.readFileSync(binary, "utf8"), "\u007fELF  exec node ");
  });
});
