import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run, type Io } from "../../src/cli.ts";
import { containerFake, FIXTURES, findScript } from "./helpers.ts";

function io(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const i: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env };
  return { io: i, out, err };
}

describe("orchestrator container rejects the retired repo YAML format", () => {
  it("does not parse or provision an old per-repository YAML file", async () => {
    const f = await containerFake();
    const { io: i, err } = io();
    i.containerDeps = f.deps;
    const obsolete = path.join(
      tempDir("orchestrator-obsolete-config-"),
      "old-config.yml",
    );
    fs.writeFileSync(obsolete, "version: 1\nrepo:\n  name: old-app\n");

    assert.equal(
      await run(
        ["container", "provision", "--repo", obsolete, "--user", "alice"],
        i,
      ),
      1,
    );
    assert.ok(err.join("\n").includes('Unrecognized key: "repo"'));
    assert.deepEqual(f.sshScripts, []);
  });
});

describe("orchestrator container <verb> on a pod fleet", () => {
  const SHA = "d2".repeat(20);
  function podFleet(): string {
    const dir = tempDir("orchestrator-pod-cli-");
    fs.mkdirSync(path.join(dir, "hosts"));
    fs.copyFileSync(
      path.join(FIXTURES, "hosts", "acme-hel1.yml"),
      path.join(dir, "hosts", "acme-hel1.yml"),
    );
    const file = path.join(dir, "factory.yml");
    fs.writeFileSync(
      file,
      `version: 1
host: ./hosts/acme-hel1.yml
pod: {}
repos:
  - url: acme/cn
    ref: ${SHA}
    access:
      github:
        users: [alice]
`,
    );
    return file;
  }

  const GITHUB = {
    "acme/cn": {
      shas: [SHA],
      files: {
        ".devcontainer/devcontainer.json": JSON.stringify({
          image: "ghcr.io/clankerlabs/factory-base:6",
          forwardPorts: [4321],
          portsAttributes: { "4321": { label: "site" } },
          customizations: {
            orchestrator: {
              repo: { name: "cn" },
              ports: { site: { public: true, auth: "none", default: true } },
            },
          },
        }),
      },
    },
  };

  it("select needs --entry, then routes the pod's public name to that member", async () => {
    const file = podFleet();
    const f = await containerFake({
      github: GITHUB,
      frontDoor: 2201,
      hostRecord: {
        v: 2,
        kind: "pod",
        project: "dev-alice",
        user: "alice",
        selected: "",
        repos: [],
      },
    });
    const a = io();
    a.io.containerDeps = f.deps;
    assert.equal(
      await run(
        ["container", "select", "--repo", file, "--user", "alice"],
        a.io,
      ),
      2,
    );
    assert.ok(a.err.join("\n").includes("container select needs --entry"));
    assert.deepEqual(f.sshScripts, []);

    const b = io();
    b.io.containerDeps = f.deps;
    assert.equal(
      await run(
        [
          "container",
          "select",
          "--repo",
          file,
          "--user",
          "alice",
          "--entry",
          "acme/cn",
        ],
        b.io,
      ),
      0,
    );
    assert.equal(
      b.out[0],
      "pod dev-alice now shows acme/cn: https://dev-alice.acme.example (ssh dev-alice → :2201)",
    );
    assert.ok(
      findScript(f, "factory-pod-select").includes(
        "docker exec 'dev-alice-net-1' factory-pod-select 'acme/cn'",
      ),
    );
    assert.ok(b.out.join("\n").includes("## Dev pod switched — alice"));
  });

  it("provisions a fleet pod", async () => {
    const file = podFleet();
    const f = await containerFake({ github: GITHUB, frontDoor: 2201 });
    const a = io();
    a.io.containerDeps = f.deps;
    assert.equal(
      await run(
        ["container", "provision", "--repo", file, "--user", "alice"],
        a.io,
      ),
      0,
    );
    assert.equal(
      a.out[0],
      "pod dev-alice provisioned for alice: https://dev-alice.acme.example → acme/cn (ssh dev-alice; cn :2201)",
    );
    assert.ok(findScript(f, "pod-selected=").includes("factory-pod-front"));
  });

  for (const verb of ["teardown", "purge"])
    it(`${verb} --dry-run on a pod is refused before anything is called: it has no preview, so it never runs for real`, async () => {
      const file = podFleet();
      const f = await containerFake({ github: GITHUB, frontDoor: 2201 });
      const a = io();
      a.io.containerDeps = f.deps;
      assert.equal(
        await run(
          ["container", verb, "--repo", file, "--user", "alice", "--dry-run"],
          a.io,
        ),
        1,
      );
      assert.ok(
        a.err
          .join("\n")
          .includes(
            `container ${verb} --dry-run: pod dev-alice runs its members with compose, which has no preview of a removal; run the verb without --dry-run`,
          ),
      );
      // Nothing reached the host: no script, no stack.
      assert.deepEqual(f.sshScripts, []);
      assert.deepEqual(a.out, []);
    });
});
