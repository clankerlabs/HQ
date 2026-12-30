import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { provisionScript } from "../src/container/lifecycle.js";
import { containerPaths } from "../src/container/layout.js";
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
} from "../src/devcontainer/build.js";
import {
  devcontainerBuildVerb,
  type BuildRunner,
} from "../src/devcontainer/verb.js";
import { validateFile } from "../src/validate.js";
import { readFeatureManifest } from "../src/features/build.js";
import { replicaRoot } from "../src/replica.js";
import type { Io, VerbContext } from "../src/verb-io.js";
import { acmeHost } from "./helpers/pod-read.js";

/**
 * `hq devcontainer build`: what is the repository's own (built by the standard's reference CLI) and what HQ puts
 * on top. The runs here hand every command to a fake; a real build needs a container engine.
 */

const OURS = "ghcr.io/clankerlabs/features";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-dcb-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("what is built, and from what", () => {
  it("only a Dockerfile, a compose file or a Feature of someone else needs a build of the repository's own", () => {
    expect(needsOwnBuild({ image: "debian:12" })).toBe(false);
    expect(
      needsOwnBuild({
        image: "debian:12",
        features: { [`${OURS}/mosh:1`]: {} },
      }),
    ).toBe(false);
    expect(needsOwnBuild({ build: { dockerfile: "Dockerfile" } })).toBe(true);
    expect(needsOwnBuild({ dockerFile: "Dockerfile" })).toBe(true);
    expect(needsOwnBuild({ dockerComposeFile: "compose.yml" })).toBe(true);
    expect(
      needsOwnBuild({ image: "debian:12", features: { "./own": {} } }),
    ).toBe(true);
  });

  it("the file the standard's CLI is given sits one folder deeper: its paths follow, and HQ's Features are left for HQ", () => {
    expect(
      ownBuildFile({
        build: { dockerfile: "Dockerfile", context: "..", args: { A: "1" } },
        features: { "./own": { x: 1 }, [`${OURS}/mosh:1`]: {} },
      }),
    ).toEqual({
      build: {
        dockerfile: "../Dockerfile",
        context: "../..",
        args: { A: "1" },
      },
      features: { "./../own": { x: 1 } },
    });
    expect(ownBuildFile({ dockerFile: "D", image: "x" })).toEqual({
      dockerFile: "../D",
      context: "..",
      image: "x",
    });
    expect(
      ownBuildFile({ dockerComposeFile: ["a.yml", "/abs/b.yml"] }),
    ).toEqual({ dockerComposeFile: ["../a.yml", "/abs/b.yml"] });
    expect(ownBuildFile({ dockerComposeFile: "../c.yml" })).toEqual({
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
    expect(imageUser({ remoteUser: "me" }, { metadata, user: "root" })).toBe(
      "me",
    );
    expect(imageUser({}, { metadata, user: "root" })).toBe("last");
    expect(
      imageUser({}, { metadata: imageMetadata("not json"), user: "app:app" }),
    ).toBe("app");
    expect(imageUser({}, {})).toBe("");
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
    expect(runs.entrypoints).toEqual(["/usr/local/share/mq-init.sh"]);
    expect(runs.hooks.postClone).toEqual(["a 'b c'"]);
    expect(runs.hooks.provision).toEqual([
      { name: "mq", run: "mq setup" },
      expect.objectContaining({ name: "postStartCommand", fatal: false }),
    ]);
    expect(warnings).toEqual([
      expect.stringMatching(/mq:1 asks for `mounts`, `privileged`/),
    ]);
  });

  it("a variable made from the image's own environment is written into the image; the others are not", () => {
    expect(
      imageEnv([
        undefined,
        { PATH: "${containerEnv:PATH}:/opt/a$b", PLAIN: "x" },
        {
          V: "${containerEnv:V:none}",
          LOCAL: "${localEnv:A}${containerEnv:B}",
        },
      ]),
    ).toEqual({ PATH: "${PATH}:/opt/a\\$b", V: "${V:-none}" });
  });

  it("installs a Feature the base image holds only when the file sets an option of it", () => {
    const names = (features: Record<string, unknown>) =>
      featuresToInstall({ features }).map((f) => f.name);
    expect(
      names({ [`${OURS}/claude-code:1`]: {}, [`${OURS}/mosh:1`]: {} }),
    ).toEqual(["mosh"]);
    expect(names({ [`${OURS}/tsx:1`]: { version: "4.20.6" } })).toEqual([
      "tsx",
    ]);
  });

  it("finds the file of a folder, and the workspace of a file", () => {
    const at = path.join(dir, ".devcontainer", "devcontainer.json");
    expect(() => findDevcontainer(dir)).toThrow(/has no dev-container file/);
    fs.mkdirSync(path.dirname(at));
    fs.writeFileSync(at, "{}");
    expect(findDevcontainer(dir)).toEqual({ file: at, workspace: dir });
    expect(findDevcontainer(at)).toEqual({ file: at, workspace: dir });
    const loose = path.join(dir, "devcontainer.json");
    fs.writeFileSync(loose, "{}");
    expect(findDevcontainer(loose)).toEqual({ file: loose, workspace: dir });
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
    expect(text).toContain("FROM base:1 AS hq\nFROM own:1\nUSER root\n");
    expect(text).toContain('adopt-image.sh /tmp/hq "vscode"');
    expect(text).toMatch(
      /on-hq-node\.sh \/tmp\/factory-features\/install-feature\.sh \/tmp\/factory-features\/src\/mosh/,
    );
    expect(text).toContain('ENTRYPOINT ["/opt/factory/entrypoint.sh"]');
    expect(text).not.toContain("image-runs.json");
    // An image used as root says so, for its setup commands.
    const root = renderAdoptDockerfile({
      from: "own:1",
      base: "base:1",
      user: "",
      requests: [],
      manifests: {},
    });
    const [, runs] = /echo (\S+) \| base64 -d/.exec(root)!;
    expect(JSON.parse(Buffer.from(runs!, "base64").toString())).toMatchObject({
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
    expect(report.errors).toEqual([]);
    return report.kind === "devcontainer" ? report.manifest?.repo : undefined;
  };

  it("takes the clone's own address and default branch", async () => {
    cloneOf("git@github.com:acme/shop.js.git");
    execFileSync("git", [
      ...["-C", dir, "symbolic-ref"],
      ...["refs/remotes/origin/HEAD", "refs/remotes/origin/trunk/dev"],
    ]);
    expect(await named()).toMatchObject({
      name: "shop-js",
      url: "https://github.com/acme/shop.js",
      defaultBranch: "trunk/dev",
    });
  });

  it("takes the folder's name where it is no clone", async () => {
    expect((await named())?.name).toMatch(/^[a-z0-9-]+$/);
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
    await expect(w.build({ from: "base:1", push: true })).resolves.toBe(0);
    expect(w.given).toEqual([
      { build: { dockerfile: "../Dockerfile", context: ".." } },
    ]);
    expect(w.ran.some((r) => /devcontainer\.js build /.test(r))).toBe(true);
    expect(w.ran.at(-2)).toMatch(/^docker image rm localhost\/hq\/build-/);
    expect(w.ran.at(-1)).toBe("docker push ghcr.io/acme/shop-dev:latest");
    expect(left()).toEqual([]);
  });

  it("the compose file's other services that have a `build` are built by the Compose program, each under its own name", async () => {
    const w = world({ dockerComposeFile: "compose.yml", service: "app" });
    fs.writeFileSync(
      path.join(dir, ".devcontainer", "compose.yml"),
      "services:\n  app: { build: . }\n  jobs: { build: ./jobs }\n  db: { image: postgres }\n",
    );
    await expect(w.build({ from: "base:1", push: true })).resolves.toBe(0);
    const built = w.ran.filter((r) => /^docker compose /.test(r));
    expect(built).toHaveLength(1);
    expect(built[0]).toMatch(
      /--file \S+\/\.devcontainer\/compose\.yml --file \S+\.json build jobs$/,
    );
    expect(w.ran.filter((r) => /^docker push/.test(r))).toEqual([
      "docker push ghcr.io/acme/shop-dev:latest",
      "docker push ghcr.io/acme/shop-dev-jobs:latest",
    ]);
    const own = world({ dockerComposeFile: "compose.yml", service: "app" });
    await own.build({ from: "base:1", tag: "mine/dev:2" });
    expect(own.out.join("\n")).toContain("built mine/dev-jobs:2");
  });

  it("the repository's files a service mounts are copied into an image of its own", async () => {
    const w = world({ dockerComposeFile: "compose.yml", service: "app" });
    fs.writeFileSync(
      path.join(dir, ".devcontainer", "compose.yml"),
      'services:\n  app: { image: python }\n  db: { image: "postgres:16", volumes: ["./init:/docker-entrypoint-initdb.d"] }\n',
    );
    await expect(w.build({ from: "base:1" })).resolves.toBe(0);
    expect(
      w.ran.some(
        (r) =>
          /compose/.test(r) && / build /.test(r) && !/devcontainer\.js/.test(r),
      ),
    ).toBe(false);
    expect(w.ran.at(-1)).toMatch(
      /^docker build --tag ghcr\.io\/acme\/shop-dev-db:latest \S+\/db$/,
    );
    expect(filesDockerfile("postgres:16", [{ to: "/a b" }])).toBe(
      'FROM postgres:16\nCOPY ["./0","/a b"]\n',
    );
  });

  it("needs no first build for a public image, and never removes it", async () => {
    const w = world({ image: "python:3.12" });
    await w.build({ from: "base:1" });
    expect(w.ran.some((r) => /devcontainer\.js/.test(r))).toBe(false);
    expect(w.ran.some((r) => /^docker (image rm|push)/.test(r))).toBe(false);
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
    await expect(named({})).resolves.toContain(
      "localhost/hq/dev-my-app:latest",
    );
    await expect(
      named({
        remoteUser: "vscode",
        customizations: { orchestrator: { repo: { name: "shop" } } },
      }),
    ).resolves.toContain("dev-shop:latest");
  });

  it("a build that fails says which one, and the folder it wrote is gone", async () => {
    const w = world({ dockerFile: "Dockerfile" }, ["--config"]);
    await expect(w.build({ from: "base:1" })).rejects.toThrow(
      /the repository's own image could not be built/,
    );
    expect(left()).toEqual([]);
  });

  it("says what to do when the base image is not there", async () => {
    const w = world({ image: "python:3.12" }, ["localhost/hq/factory-base:4"]);
    await expect(
      w.build({ from: "localhost/hq/factory-base:4" }),
    ).rejects.toThrow(/hq host images/);
  });

  it("a file whose image runs as it is has nothing to build; --print prints and runs nothing", async () => {
    const none = world({ image: "ghcr.io/acme/factory-base:4" });
    await none.build();
    expect(none.out.join("\n")).toContain("nothing to build");
    const print = world({ image: "python:3.12" });
    await print.build({ print: true, from: "base:1" });
    expect(print.out.join("\n")).toContain("FROM base:1 AS hq");
    expect(print.ran.filter((r) => r.startsWith("docker"))).toEqual([]);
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
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(
      /localhost\/hq\/dev-shop:latest is not on this machine yet: `hq devcontainer build`/,
    );
    expect(script()).not.toContain("is not on this machine yet");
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
    expect({ code: r.status, err: r.stderr }).toEqual({ code: 0, err: "" });
    const node = "/opt/factory/node/bin/node";
    expect(fs.readFileSync(file, "utf8")).toBe(
      `#!/bin/sh\nif [ -x "${node}" ]; then\n  exec "${node}" x\nelse\n  exec ${node} x\nfi\n`,
    );
    expect(fs.readFileSync(js, "utf8")).toBe(`#!${node}\nnode\n`);
    expect(fs.readFileSync(binary, "utf8")).toBe("\u007fELF  exec node ");
  });
});
