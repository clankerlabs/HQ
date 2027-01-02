import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { loadContainerInput } from "../../src/container/load-input.ts";
import { isPodInput } from "../../src/container/container-input.ts";
import { containerFake, FIXTURES } from "./helpers.ts";

/**
 * What a fleet file with a `pod:` block loads for the container
 * verbs — the WHOLE fleet as one `PodInput` (every enabled container entry
 * a candidate member, every workspace entry a clone), `--entry` as a
 * preference, and the refusals a pod fleet adds. A fleet WITHOUT `pod:`
 * keeps the single-container path (`fleet-sync.test.ts` pins it).
 */
const SHA_CE = "c1".repeat(20);
const SHA_CN = "d2".repeat(20);
const SHA_WS = "e3".repeat(20);
const SHA_OFF = "f4".repeat(20);

function member(name: string, port: number, extra: object = {}): string {
  return JSON.stringify({
    image: "ghcr.io/clankerlabs/factory-base:6",
    workspaceFolder: `/home/developer/${name}`,
    forwardPorts: [port],
    portsAttributes: { [String(port)]: { label: "web" } },
    customizations: {
      orchestrator: {
        repo: { name },
        ports: { web: { public: true, auth: "none", default: true } },
        ...extra,
      },
    },
  });
}

const POD_FLEET = `version: 1
host: ./hosts/acme-hel1.yml
pod:
  default: acme/cn
repos:
  - url: https://github.com/acme/ce
    ref: develop
    access:
      github:
        users: [alice, bob]
  - url: acme/cn
    ref: ${SHA_CN}
    access:
      github:
        users: [alice, bob, carol]
  - url: acme/labs
    ref: main
    devcontainer: false
    access:
      github:
        users: [alice, bob, carol]
  - url: acme/off
    ref: main
    enabled: false
    access:
      github:
        users: [alice]
`;

const GITHUB = {
  "acme/ce": {
    branches: { develop: SHA_CE },
    files: { ".devcontainer/devcontainer.json": member("ce", 5000) },
  },
  "acme/cn": {
    shas: [SHA_CN],
    files: { ".devcontainer/devcontainer.json": member("cn", 4321) },
  },
  "acme/labs": { branches: { main: SHA_WS } },
  "acme/off": {
    branches: { main: SHA_OFF },
    files: { ".devcontainer/devcontainer.json": member("off", 9000) },
  },
};

function fleetDir(text: string): string {
  const dir = tempDir("pod-input-");
  fs.mkdirSync(path.join(dir, "hosts"));
  fs.copyFileSync(
    path.join(FIXTURES, "hosts", "acme-hel1.yml"),
    path.join(dir, "hosts", "acme-hel1.yml"),
  );
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(file, text);
  return file;
}

async function base() {
  const f = await containerFake({ github: GITHUB });
  return {
    f,
    args: {
      env: {},
      root: "/nonexistent",
      resolvers: {
        fetchText: async (url: string, headers: Record<string, string>) => {
          const r = await f.deps.fetch(url, { headers });
          if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
          return r.text();
        },
      },
    },
  };
}

describe("loadContainerInput on a pod fleet", () => {
  it("without --entry loads the WHOLE fleet as one PodInput: two members with their manifests, origins and paths, one workspace, the disabled entry skipped", async () => {
    const file = fleetDir(POD_FLEET);
    const { f, args } = await base();
    const r = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      verb: "provision",
    });
    assert.equal(r.ok, true);
    if (!r.ok || !isPodInput(r.input)) throw new Error("not a pod input");
    const input = r.input;
    assert.equal(input.kind, "pod");
    assert.equal(input.fleetPath, file);
    assert.equal(input.entry, undefined);
    assert.equal(input.pod.project, "dev-alice");
    assert.equal(input.pod.net, "dev-alice-net-1");
    assert.equal(input.pod.selected, "acme/cn");
    assert.deepEqual(
      input.members.map((m) => m.plan.slug),
      ["acme/ce", "acme/cn"],
    );
    assert.deepEqual(
      input.members.map((m) => m.plan.sshPort),
      [2201, 2202],
    );
    assert.equal(input.members[0]!.manifest.repo.name, "ce");
    assert.deepEqual(input.members[0]!.fleet, {
      path: file,
      slug: "acme/ce",
      url: "https://github.com/acme/ce",
      ref: "develop",
      sha: SHA_CE,
      devcontainerPath: ".devcontainer/devcontainer.json",
    });
    assert.deepEqual(input.members[1]!.paths, {
      dir: "/opt/factory/containers/dev-alice/cn",
      manifest: "/opt/factory/containers/dev-alice/cn/manifest.json",
      envFile: "/opt/factory/containers/dev-alice/cn/env",
      composeEnv: "/opt/factory/containers/dev-alice/cn/compose.env",
      redisEnv: "/opt/factory/containers/dev-alice/cn/redis.env",
      s3Env: "/opt/factory/containers/dev-alice/cn/s3.env",
      gitToken: "/opt/factory/containers/dev-alice/cn/git-token",
      routes: "/opt/factory/containers/dev-alice/routes/cn.yml",
    });
    assert.deepEqual(input.workspaces, [
      {
        kind: "workspace",
        slug: "acme/labs",
        url: "https://github.com/acme/labs",
        name: "labs",
        path: "/workspace/labs",
        sha: SHA_WS,
        fleet: { ref: "main", sha: SHA_WS },
      },
    ]);
    assert.deepEqual(input.read.skipped, ["acme/off"]);
    // ONE read of the fleet: the workspace costs one call, a pinned sha none for the ref.
    const gh = f.calls
      .filter((c) => c.url.startsWith("https://api.github.com/repos/"))
      .map((c) => c.url);
    assert.deepEqual(gh, [
      "https://api.github.com/repos/acme/ce/commits/develop",
      `https://api.github.com/repos/acme/ce/contents/.devcontainer/devcontainer.json?ref=${SHA_CE}`,
      `https://api.github.com/repos/acme/cn/contents/.devcontainer/devcontainer.json?ref=${SHA_CN}`,
      "https://api.github.com/repos/acme/labs/commits/main",
    ]);
    // No auth call here: membership is decided when the verb opens the host.
    assert.equal(
      f.calls.some((c) => /\/orgs\//.test(c.url)),
      false,
    );
  });

  it("--entry names the member to select; naming a workspace, a disabled or an unknown entry is refused by name", async () => {
    const file = fleetDir(POD_FLEET);
    const { args } = await base();
    const ce = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      entry: "https://github.com/acme/ce",
    });
    assert.equal(ce.ok, true);
    if (!ce.ok || !isPodInput(ce.input)) throw new Error("not a pod input");
    assert.equal(ce.input.entry, "acme/ce");
    assert.equal(ce.input.pod.selected, "acme/ce");
    assert.equal(ce.input.members.length, 2);

    const ws = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      entry: "acme/labs",
    });
    assert.deepEqual(ws, {
      ok: false,
      errors: [
        "--entry labs is a workspace entry: it has no container; it is cloned into your pod at /workspace/labs",
      ],
      warnings: [],
    });
    const off = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      entry: "acme/off",
    });
    assert.equal(off.ok, false);
    if (!off.ok) assert.ok(off.errors[0]?.includes("is `enabled: false`"));
    const nope = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      entry: "acme/nope",
    });
    assert.equal(nope.ok, false);
    if (!nope.ok)
      assert.ok(
        nope.errors[0]?.includes(
          "lists no entry for acme/nope (entries: acme/ce, acme/cn, acme/labs, acme/off)",
        ),
      );
  });

  it("--entry naming an isolated member (`pod.isolated`) is refused: the apex and `:22` are not behind it; the shared entry beside it is the positive control", async () => {
    const file = fleetDir(
      POD_FLEET.replace(
        "    ref: develop\n    access:",
        "    ref: develop\n    pod: { isolated: true }\n    access:",
      ),
    );
    const { args } = await base();
    const iso = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      entry: "acme/ce",
    });
    assert.deepEqual(iso, {
      ok: false,
      errors: [
        "--entry acme/ce is an isolated member (`pod.isolated`): it runs in its own network namespace, so the pod's apex and `:22` cannot point at it — reach it through the pod with a jump host (docs/fleet.md)",
      ],
      warnings: [],
    });
    const shared = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      entry: "acme/cn",
    });
    assert.equal(shared.ok, true);
    if (shared.ok && isPodInput(shared.input))
      assert.deepEqual(
        shared.input.pod.members.map((m) => m.netns),
        ["isolated", "shared"],
      );
  });

  it("select REQUIRES --entry; teardown and purge REFUSE it (the pod is the unit); devcontainer.json cannot be selected on", async () => {
    const file = fleetDir(POD_FLEET);
    const { args } = await base();
    const sel = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      verb: "select",
    });
    assert.equal(sel.ok, false);
    if (!sel.ok)
      assert.ok(sel.errors[0]?.includes("container select needs --entry"));
    const selOk = await loadContainerInput({
      ...args,
      manifestPath: file,
      user: "alice",
      verb: "select",
      entry: "acme/cn",
    });
    assert.equal(selOk.ok, true);
    for (const verb of ["teardown", "purge"] as const) {
      const r = await loadContainerInput({
        ...args,
        manifestPath: file,
        user: "alice",
        verb,
        entry: "acme/cn",
      });
      assert.equal(r.ok, false);
      if (!r.ok)
        assert.deepEqual(r.errors, [
          `container ${verb} --entry acme/cn: a pod is torn down as a whole — to drop one repo, remove it from the fleet and run fleet-sync`,
        ]);
      const whole = await loadContainerInput({
        ...args,
        manifestPath: file,
        user: "alice",
        verb,
      });
      assert.equal(whole.ok, true);
    }
    const devcontainer = await loadContainerInput({
      ...args,
      manifestPath: path.join(
        import.meta.dirname,
        "..",
        "fixtures",
        "devcontainer",
        "minimal.json",
      ),
      user: "alice",
      verb: "select",
      entry: "acme/cn",
    });
    assert.equal(devcontainer.ok, false);
    if (!devcontainer.ok)
      assert.ok(
        devcontainer.errors[0]?.includes("is not a `version: 1` fleet file"),
      );
  });

  it("a pod fleet that fails the pod cross-checks never loads", async () => {
    // Two members on one port number: the one-namespace refusal.
    const clash = fleetDir(POD_FLEET);
    const { args: a2 } = await base();
    const f2 = await containerFake({
      github: {
        ...GITHUB,
        "acme/cn": {
          shas: [SHA_CN],
          files: { ".devcontainer/devcontainer.json": member("cn", 5000) },
        },
      },
    });
    const bad = await loadContainerInput({
      ...a2,
      resolvers: {
        fetchText: async (url: string, headers: Record<string, string>) => {
          const res = await f2.deps.fetch(url, { headers });
          if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
          return res.text();
        },
      },
      manifestPath: clash,
      user: "alice",
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.match(bad.errors.join("\n"), /5000/);
  });
});
