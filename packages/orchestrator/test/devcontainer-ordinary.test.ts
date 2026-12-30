import * as fs from "node:fs";
import * as path from "node:path";
import { devImageRef } from "../src/devcontainer/ordinary.js";
import { readDevcontainer } from "../src/devcontainer/read.js";

/**
 * Dev-container files written for an editor, by people who had never heard of HQ: the shapes of the standard's
 * own templates and of the files public repositories carry. Each one reads with no error, and what a pod cannot
 * act on is said.
 */
const DIR = path.join(__dirname, "fixtures", "devcontainer", "ordinary");
const file = (name: string) => fs.readFileSync(path.join(DIR, name), "utf8");

function read(text: string | Record<string, unknown>, imageNamespace?: string) {
  const r = readDevcontainer(text, {
    label: "x",
    hostRef: "./h.yml",
    repo: { url: "https://github.com/Acme/shop" },
    imageNamespace,
  });
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r;
}
const said = (r: { warnings: string[] }) =>
  [...r.warnings.join("\n").matchAll(/^`([\w.]+)`/gm)].map((m) => m[1]).sort();

it.each(fs.readdirSync(DIR))("%s reads as it is", (name) => {
  const { manifest, builds } = read(file(name));
  expect(manifest.repo.user).toBe("developer");
  expect(manifest.ports.filter((p) => p.default)).toHaveLength(1);
  expect(builds?.reasons.length).toBeGreaterThan(0);
  expect(manifest.image.ref).toBe("ghcr.io/acme/shop-dev:latest");
});

describe("what it becomes", () => {
  it("ports: labels become names, `appPort` gives the container's side, and none is port 3000", () => {
    const ports = (name: string) =>
      read(file(name)).manifest.ports.map((p) => [p.port, p.name]);
    expect(ports("node.json")).toEqual([[3000, "hello-remote-world"]]);
    expect(ports("go-features.json")).toEqual([[9000, "api-http"]]);
    expect(ports("python.json")).toEqual([[5000, "port-5000"]]);
    expect(ports("legacy.json")).toEqual([
      [80, "port-80"],
      [3000, "port-3000"],
    ]);
    const none = read(file("docker-in-docker.json"));
    expect(none.manifest.ports.map((p) => p.port)).toEqual([3000]);
    expect(none.warnings.join("\n")).toContain("the file forwards no port");
  });

  it("two ports with one label keep two names", () => {
    const r = read({
      image: "debian",
      forwardPorts: [1, 2],
      portsAttributes: { 1: { label: "App" }, 2: { label: "app" } },
    });
    expect(r.manifest.ports.map((p) => p.name)).toEqual(["app", "app-2"]);
  });

  it("environment: the folder variables and defaults are written, and what needs the opener's machine is named", () => {
    const r = read(file("dockerfile.json"));
    expect(r.manifest.env.static).toEqual({
      CCACHE_DIR: "/ccache",
      ROOT: "/workspaces/shop",
      REGION: "eu",
    });
    expect(r.manifest.repo.path).toBe("/workspaces/shop");
    expect(said(r)).toEqual(["containerEnv.TOKEN"]);
    expect(r.manifest.container).toEqual({
      volumes: [{ name: "ccache", target: "/ccache" }],
    });
  });

  it("`remoteEnv` is the later of the two blocks", () => {
    const r = read({
      image: "debian",
      containerEnv: { A: "1", B: "1" },
      remoteEnv: { B: "2" },
    });
    expect(r.manifest.env.static).toEqual({ A: "1", B: "2" });
  });

  it("the start command runs after the others, is not waited for, and an empty command is none", () => {
    const { hooks } = read(file("go-features.json")).manifest;
    expect(hooks.provision[0]).toBe("go version");
    expect(hooks.provision[1]).toMatchObject({
      name: "postStartCommand",
      fatal: false,
      run: expect.stringMatching(/^nohup sh -c 'go run \.\/cmd\/server' .* &$/),
    });
    const universal = read(file("universal.json"));
    expect(universal.manifest.hooks.provision).toEqual([
      "npm run build",
      expect.objectContaining({
        name: "postAttachCommand: server",
        fatal: false,
      }),
    ]);
    expect(universal.manifest.hooks.postClone).toEqual([
      expect.objectContaining({ name: "initializeCommand", fatal: false }),
      { name: "deps", run: "npm ci", fatal: true },
      { name: "tools", run: "pip install ruff", fatal: true },
    ]);
    expect(universal.manifest.env.optionalSecrets).not.toEqual([]);
  });

  it("privilege is not granted, and it says so", () => {
    const r = read(file("docker-in-docker.json"));
    expect(r.warnings.join("\n")).toMatch(/`privileged` is not granted/);
    expect(r.manifest.features.innerDocker).toBe(true);
  });
});

describe("the image it runs", () => {
  it("is built for a reason a person can read", () => {
    const why = (name: string) => read(file(name)).builds!.reasons.join("; ");
    expect(why("python.json")).toMatch(/is not HQ's base image/);
    expect(why("go-features.json")).toContain(
      "ghcr.io/devcontainers/features/github-cli:1, ghcr.io/devcontainers/features/node:1",
    );
    expect(why("dockerfile.json")).toMatch(/`build`.*`remoteUser` is `vscode`/);
  });

  it("is the file's own when that is HQ's base image, or one the file says is built on it", () => {
    for (const raw of [
      { image: "ghcr.io/acme/factory-base:4" },
      {
        image: "ghcr.io/acme/shop:dev",
        customizations: {
          orchestrator: { image: { base: "ghcr.io/acme/factory-base:4" } },
        },
      },
    ]) {
      const r = read(raw);
      expect(r.builds).toBeUndefined();
      expect(r.manifest.image.ref ?? r.manifest.image.base).toBe(raw.image);
    }
  });

  it("has the name the file gives it, else one from the host's registry or the repository", () => {
    const named = read({
      image: "debian",
      customizations: { orchestrator: { image: { publish: "r.io/a/b:1" } } },
    });
    expect(named.manifest.image.ref).toBe("r.io/a/b:1");
    expect(read({ image: "debian" }, "localhost/hq").manifest.image.ref).toBe(
      "localhost/hq/dev-shop:latest",
    );
    expect(devImageRef({ name: "x", url: "https://git.example/x" })).toBe(
      "localhost/hq/dev-x:latest",
    );
  });

  it("a file with no image, build or compose file names no container", () => {
    const r = readDevcontainer(
      { forwardPorts: [1] },
      { label: "x", hostRef: "./h.yml", repo: { name: "x" } },
    );
    expect(r).toMatchObject({
      ok: false,
      errors: [expect.stringContaining("the file names no container")],
    });
  });
});
