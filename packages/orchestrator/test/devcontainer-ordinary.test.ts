import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import { devImageRef } from "../src/devcontainer/ordinary.ts";
import { readDevcontainer } from "../src/devcontainer/read.ts";

/**
 * Dev-container files written for an editor, by people who had never heard of HQ: the shapes of the standard's
 * own templates and of the files public repositories carry. Each one reads with no error, and what a pod cannot
 * act on is said.
 */
const DIR = path.join(
  import.meta.dirname,
  "fixtures",
  "devcontainer",
  "ordinary",
);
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

for (const name of fs.readdirSync(DIR))
  it(`${name} reads as it is`, () => {
    const { manifest, builds } = read(file(name));
    assert.equal(manifest.repo.user, "developer");
    assert.equal(manifest.ports.filter((p) => p.default).length, 1);
    assert.ok(builds!.reasons.length > 0);
    assert.equal(manifest.image.ref, "ghcr.io/acme/shop-dev:latest");
  });

describe("what it becomes", () => {
  it("ports: labels become names, `appPort` gives the container's side, and none is port 3000", () => {
    const ports = (name: string) =>
      read(file(name)).manifest.ports.map((p) => [p.port, p.name]);
    assert.deepEqual(ports("node.json"), [[3000, "hello-remote-world"]]);
    assert.deepEqual(ports("go-features.json"), [[9000, "api-http"]]);
    assert.deepEqual(ports("python.json"), [[5000, "port-5000"]]);
    assert.deepEqual(ports("legacy.json"), [
      [80, "port-80"],
      [3000, "port-3000"],
    ]);
    const none = read(file("docker-in-docker.json"));
    assert.deepEqual(
      none.manifest.ports.map((p) => p.port),
      [3000],
    );
    assert.ok(none.warnings.join("\n").includes("the file forwards no port"));
  });

  it("two ports with one label keep two names", () => {
    const r = read({
      image: "debian",
      forwardPorts: [1, 2],
      portsAttributes: { 1: { label: "App" }, 2: { label: "app" } },
    });
    assert.deepEqual(
      r.manifest.ports.map((p) => p.name),
      ["app", "app-2"],
    );
  });

  it("environment: the folder variables and defaults are written, and what needs the opener's machine is named", () => {
    const r = read(file("dockerfile.json"));
    assert.deepEqual(r.manifest.env.static, {
      CCACHE_DIR: "/ccache",
      ROOT: "/workspaces/shop",
      REGION: "eu",
    });
    assert.equal(r.manifest.repo.path, "/workspaces/shop");
    assert.deepEqual(said(r), ["containerEnv.TOKEN"]);
    assert.deepEqual(r.manifest.container, {
      volumes: [{ name: "ccache", target: "/ccache" }],
    });
  });

  it("`remoteEnv` is the later of the two blocks", () => {
    const r = read({
      image: "debian",
      containerEnv: { A: "1", B: "1" },
      remoteEnv: { B: "2" },
    });
    assert.deepEqual(r.manifest.env.static, { A: "1", B: "2" });
  });

  it("the start command runs after the others, is not waited for, and an empty command is none", () => {
    const { hooks } = read(file("go-features.json")).manifest;
    assert.equal(hooks.provision[0], "go version");
    assertParts(hooks.provision[1], {
      name: "postStartCommand",
      fatal: false,
    });
    assert.match(
      (hooks.provision[1] as { run: string }).run,
      /^nohup sh -c 'go run \.\/cmd\/server' .* &$/,
    );
    const universal = read(file("universal.json"));
    assert.equal(universal.manifest.hooks.provision.length, 2);
    assert.equal(universal.manifest.hooks.provision[0]!, "npm run build");
    assertParts(universal.manifest.hooks.provision[1]!, {
      name: "postAttachCommand: server",
      fatal: false,
    });
    assert.equal(universal.manifest.hooks.postClone.length, 3);
    assertParts(universal.manifest.hooks.postClone[0]!, {
      name: "initializeCommand",
      fatal: false,
    });
    assert.deepEqual(universal.manifest.hooks.postClone[1]!, {
      name: "deps",
      run: "npm ci",
      fatal: true,
    });
    assert.deepEqual(universal.manifest.hooks.postClone[2]!, {
      name: "tools",
      run: "pip install ruff",
      fatal: true,
    });
    assert.notDeepEqual(universal.manifest.env.optionalSecrets, []);
  });

  it("privilege is not granted, and it says so", () => {
    const r = read(file("docker-in-docker.json"));
    assert.match(r.warnings.join("\n"), /`privileged` is not granted/);
    assert.equal(r.manifest.features.innerDocker, true);
  });
});

describe("the image it runs", () => {
  it("is built for a reason a person can read", () => {
    const why = (name: string) => read(file(name)).builds!.reasons.join("; ");
    assert.match(why("python.json"), /is not HQ's base image/);
    assert.ok(
      why("go-features.json").includes(
        "ghcr.io/devcontainers/features/github-cli:1, ghcr.io/devcontainers/features/node:1",
      ),
    );
    assert.match(why("dockerfile.json"), /`build`.*`remoteUser` is `vscode`/);
  });

  it("is the file's own when that is HQ's base image, or one the file says is built on it", () => {
    for (const raw of [
      { image: "ghcr.io/acme/factory-base:5" },
      {
        image: "ghcr.io/acme/shop:dev",
        customizations: {
          orchestrator: { image: { base: "ghcr.io/acme/factory-base:5" } },
        },
      },
    ]) {
      const r = read(raw);
      assert.equal(r.builds, undefined);
      assert.equal(r.manifest.image.ref ?? r.manifest.image.base, raw.image);
    }
  });

  it("has the name the file gives it, else one from the host's registry or the repository", () => {
    const named = read({
      image: "debian",
      customizations: { orchestrator: { image: { publish: "r.io/a/b:1" } } },
    });
    assert.equal(named.manifest.image.ref, "r.io/a/b:1");
    assert.equal(
      read({ image: "debian" }, "localhost/hq").manifest.image.ref,
      "localhost/hq/dev-shop:latest",
    );
    assert.equal(
      devImageRef({ name: "x", url: "https://git.example/x" }),
      "localhost/hq/dev-x:latest",
    );
  });

  it("a file with no image, build or compose file names no container", () => {
    const r = readDevcontainer(
      { forwardPorts: [1] },
      { label: "x", hostRef: "./h.yml", repo: { name: "x" } },
    );
    assert.ok(!r.ok);
    assert.equal(r.errors.length, 1);
    assert.ok(
      r.errors[0]!.includes("the file names no container"),
      r.errors[0]!,
    );
  });
});
