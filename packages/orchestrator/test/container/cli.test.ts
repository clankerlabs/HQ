import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../../src/cli.js";
import { containerFake, FIXTURES, findScript } from "./helpers.js";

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
      fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-obsolete-config-")),
      "old-config.yml",
    );
    fs.writeFileSync(obsolete, "version: 1\nrepo:\n  name: old-app\n");

    expect(
      await run(
        ["container", "provision", "--repo", obsolete, "--user", "alice"],
        i,
      ),
    ).toBe(1);
    expect(err.join("\n")).toContain('Unrecognized key: "repo"');
    expect(f.sshScripts).toEqual([]);
  });
});

describe("orchestrator container <verb> on a pod fleet", () => {
  const SHA = "d2".repeat(20);
  function podFleet(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-pod-cli-"));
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
          image: "ghcr.io/clankerlabs/factory-base:3",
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
    expect(
      await run(
        ["container", "select", "--repo", file, "--user", "alice"],
        a.io,
      ),
    ).toBe(2);
    expect(a.err.join("\n")).toContain("container select needs --entry");
    expect(f.sshScripts).toEqual([]);

    const b = io();
    b.io.containerDeps = f.deps;
    expect(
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
    ).toBe(0);
    expect(b.out[0]).toBe(
      "pod dev-alice now shows acme/cn: https://dev-alice.acme.example (ssh dev-alice → :2201)",
    );
    expect(findScript(f, "factory-pod-select")).toContain(
      "docker exec 'dev-alice-net-1' factory-pod-select 'acme/cn'",
    );
    expect(b.out.join("\n")).toContain("## Dev pod switched — alice");
  });

  it("provisions a fleet pod", async () => {
    const file = podFleet();
    const f = await containerFake({ github: GITHUB, frontDoor: 2201 });
    const a = io();
    a.io.containerDeps = f.deps;
    expect(
      await run(
        ["container", "provision", "--repo", file, "--user", "alice"],
        a.io,
      ),
    ).toBe(0);
    expect(a.out[0]).toBe(
      "pod dev-alice provisioned for alice: https://dev-alice.acme.example → acme/cn (ssh dev-alice; cn :2201)",
    );
    expect(findScript(f, "pod-selected=")).toContain("factory-pod-front");
  });

  it.each(["teardown", "purge"])(
    "%s --dry-run on a pod is refused before anything is called: it has no preview, so it never runs for real",
    async (verb) => {
      const file = podFleet();
      const f = await containerFake({ github: GITHUB, frontDoor: 2201 });
      const a = io();
      a.io.containerDeps = f.deps;
      expect(
        await run(
          ["container", verb, "--repo", file, "--user", "alice", "--dry-run"],
          a.io,
        ),
      ).toBe(1);
      expect(a.err.join("\n")).toContain(
        `container ${verb} --dry-run: pod dev-alice runs its members with compose, which has no preview of a removal; run the verb without --dry-run`,
      );
      // Nothing reached the host: no script, no stack.
      expect(f.sshScripts).toEqual([]);
      expect(a.out).toEqual([]);
    },
  );
});
