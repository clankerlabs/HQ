import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { SIGNED_DIGEST } from "../helpers/signed-images.ts";
import {
  discoverScript,
  fleetSync,
  FleetSyncError,
  parseDiscovery,
} from "../../src/container/fleet-sync.ts";
import { loadContainerInput } from "../../src/container/load-input.ts";
import { loadHostSpec } from "../../src/host/spec-file.ts";
import { isPodInput } from "../../src/container/container-input.ts";
import { provision } from "../../src/container/single-container.ts";
import { resolvedManifestText } from "../../src/schema/resolved.ts";
import {
  containerFake,
  findScript,
  heredocFile,
  stripPodGuard,
  FIXTURES,
} from "./helpers.ts";

/**
 * `fleet sync` converges a host from the fleet file. A fleet of two
 * repos, three containers on the host: one re-provisioned at a NEW sha, one
 * whose repo left the fleet torn down (volumes per its own policy), one
 * without a record adopted by its manifest's URL. Plus the seam every
 * container verb now has: `--repo <fleet.yml> --entry <owner/name>`, and
 * the record every provision writes (one domain per developer).
 */
/** The last script that touched a pod: the sync reads the disk after it. */
const lastPodScript = (f: { sshScripts: { script: string }[] }) =>
  f.sshScripts.filter((s) => !s.script.includes("disk-done=1")).at(-1)!;

const SHA_WEB = "a1".repeat(20);
const SHA_API = "b2".repeat(20);

/** A dev-container file that resolves for the acme host (users list: no org PAT needed). */
function devcontainer(name: string, port: number): string {
  return JSON.stringify({
    image: "ghcr.io/clankerlabs/factory-base:6",
    workspaceFolder: `/home/developer/${name}`,
    forwardPorts: [port],
    portsAttributes: { [String(port)]: { label: "web" } },
    customizations: {
      orchestrator: {
        repo: { name },
        hostnames: {
          default: "dev-{user}.{zone}",
          port: "{port}-dev-{user}.{zone}",
        },
        ports: {
          web: {
            public: true,
            auth: "none",
            default: true,
            health: "/healthz",
          },
        },
      },
    },
  });
}

function fleetDir(text: string): string {
  const dir = tempDir("fleet-sync-");
  fs.mkdirSync(path.join(dir, "hosts"));
  fs.copyFileSync(
    path.join(FIXTURES, "hosts", "acme-hel1.yml"),
    path.join(dir, "hosts", "acme-hel1.yml"),
  );
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(file, text);
  return file;
}

const FLEET = `version: 1
host: ./hosts/acme-hel1.yml
repos:
  - url: https://github.com/acme/web
    ref: main
    allow:
      computed: true
    access:
      github:
        users: [alice, bob, carol]
      tailscale:
        hostname: "dev-{user}"
  - url: acme/api
    ref: ${SHA_API}
    access:
      github:
        users: [alice, bob, carol]
      tailscale:
        hostname: "dev-{user}"
`;

const GITHUB = {
  "acme/web": {
    branches: { main: SHA_WEB },
    files: { ".devcontainer/devcontainer.json": devcontainer("web", 3000) },
  },
  "acme/api": {
    shas: [SHA_API],
    files: { ".devcontainer/devcontainer.json": devcontainer("api", 4000) },
  },
};

describe("discovery", () => {
  it("the script reads each container.json and nothing else; the parser keeps records and drops any other line", () => {
    const script = discoverScript({
      id: "h",
      machine: { provider: "hetzner" },
      runtime: "compose",
      transport: { provider: "ssh" },
    } as never);
    assert.ok(script.includes("container.json"), script);
    assert.ok(!script.includes("manifest.json"), script);
    assert.ok(!script.includes("FACTORY_USER="), script);
    const out = parseDiscovery(
      [
        JSON.stringify({
          v: 1,
          project: "dev-alice",
          user: "alice",
          repo: {
            url: "https://github.com/acme/web",
            slug: "acme/web",
            name: "web",
          },
          source: "fleet",
        }),
        JSON.stringify({
          v: 0,
          project: "dev-bob",
          user: "bob",
          repo: { url: "https://github.com/acme/old" },
        }),
        "not json",
      ].join("\n"),
    );
    assert.equal(out.length, 1);
    assertParts(out[0], {
      project: "dev-alice",
      user: "alice",
      repoUrl: "https://github.com/acme/web",
    });
    assert.equal(out[0]!.record.source, "fleet");
  });
});

describe("fleet sync", () => {
  it("converges: re-provisions a fleet repo's container at the fleet's sha, tears down a departed repo's", async () => {
    const file = fleetDir(FLEET);
    const departed = {
      // The resolved manifest the departed container carries on the host.
      ...JSON.parse(
        resolvedManifestText(
          (
            await import("./helpers.ts").then((h) =>
              h.loadInput("engineer", "carol"),
            )
          ).manifest,
        ),
      ),
    };
    departed.repo.url = "https://github.com/acme/old";
    departed.teardown.preserveVolumes = false;
    const f = await containerFake({
      github: GITHUB,
      hostContainers: [
        {
          v: 1,
          project: "dev-alice",
          user: "alice",
          repo: {
            url: "https://github.com/acme/web",
            slug: "acme/web",
            name: "web",
          },
          source: "fleet",
          fleet: {
            ref: "main",
            sha: "0".repeat(40),
            devcontainerPath: ".devcontainer/devcontainer.json",
          },
        },
        {
          v: 1,
          project: "dev-carol",
          user: "carol",
          repo: {
            url: "https://github.com/acme/old",
            slug: "acme/old",
            name: "old",
          },
          source: "manifest",
        },
        {
          v: 1,
          project: "dev-bob",
          user: "bob",
          repo: {
            url: "https://github.com/acme/api",
            slug: "acme/api",
            name: "api",
          },
          source: "fleet",
        },
      ],
      hostManifests: { "dev-carol": departed },
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome, i.detail]),
      [
        ["dev-alice", "converged", SHA_WEB],
        ["dev-carol", "torn-down", "volumes removed"],
        ["dev-bob", "converged", SHA_API],
      ],
    );
    // alice's container was re-provisioned from acme/web AT SHA_WEB: the
    // record on the host says so, and the file was read at that sha.
    const script = findScript(f, "docker-compose.dev-alice.yml");
    const record = JSON.parse(
      heredocFile(script, "/opt/factory/containers/dev-alice/container.json"),
    );
    assertParts(record, {
      v: 1,
      project: "dev-alice",
      user: "alice",
      repo: {
        url: "https://github.com/acme/web",
        slug: "acme/web",
        name: "web",
      },
      source: "fleet",
      fleet: {
        ref: "main",
        sha: SHA_WEB,
        devcontainerPath: ".devcontainer/devcontainer.json",
      },
    });
    assert.equal(
      f.calls.some(
        (c) =>
          c.url ===
          `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_WEB}`,
      ),
      true,
    );
    // carol's departed container came down with -v (its own policy).
    const down = f.sshScripts.find((s) =>
      s.script.includes("down --remove-orphans -v"),
    );
    assert.ok(down?.script?.includes("dev-carol"), down?.script);
    assert.ok(
      r.summary.includes("| `dev-alice` | alice | acme/web | converged |"),
      r.summary,
    );
  });

  it("a holder who is no longer authorised is SKIPPED and reported, never torn down; a failure surfaces as FleetSyncError with the summary", async () => {
    const file = fleetDir(FLEET);
    const f = await containerFake({
      github: GITHUB,
      hostContainers: [
        {
          v: 1,
          project: "dev-mallory",
          user: "mallory",
          repo: {
            url: "https://github.com/acme/web",
            slug: "acme/web",
            name: "web",
          },
          source: "fleet",
        },
      ],
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.equal(r.items.length, 1);
    assertParts(r.items[0]!, {
      project: "dev-mallory",
      user: "mallory",
      outcome: "skipped-unauthorised",
    });
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("down --remove-orphans")),
      false,
    );

    const g = await containerFake({
      github: GITHUB,
      traefikCode: "404",
      hostContainers: [
        {
          v: 1,
          project: "dev-alice",
          user: "alice",
          repo: {
            url: "https://github.com/acme/web",
            slug: "acme/web",
            name: "web",
          },
          source: "fleet",
        },
      ],
    });
    await assert.rejects(
      fleetSync({ fleetPath: file }, g.deps),
      FleetSyncError,
    );
  });

  it("a record that names no holder is left alone; a disabled entry's container is left alone", async () => {
    const file = fleetDir(
      FLEET.replace(
        "  - url: acme/api\n",
        "  - url: acme/api\n    enabled: false\n",
      ),
    );
    const f = await containerFake({
      github: GITHUB,
      hostContainers: [
        {
          v: 1,
          project: "legacy-thing",
          user: "",
          repo: { url: "", slug: "", name: "" },
          source: "fleet",
        },
        {
          v: 1,
          project: "dev-bob",
          user: "bob",
          repo: {
            url: "https://github.com/acme/api",
            slug: "acme/api",
            name: "api",
          },
          source: "fleet",
        },
      ],
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [
        ["legacy-thing", "skipped-unmanaged"],
        ["dev-bob", "skipped-unmanaged"],
      ],
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("compose")),
      false,
    );
  });
});

describe("fleet sync: one broken repo does not block the others", () => {
  it("a repo whose file is missing at its ref: ITS containers are `failed` by name, every other container still converges", async () => {
    const file = fleetDir(FLEET);
    const f = await containerFake({
      github: {
        "acme/web": { branches: { main: SHA_WEB }, files: {} }, // no dev-container file
        "acme/api": {
          shas: [SHA_API],
          files: {
            ".devcontainer/devcontainer.json": devcontainer("api", 4000),
          },
        },
      },
      hostContainers: [
        {
          v: 1,
          project: "dev-alice",
          user: "alice",
          repo: {
            url: "https://github.com/acme/web",
            slug: "acme/web",
            name: "web",
          },
          source: "fleet",
        },
        {
          v: 1,
          project: "dev-bob",
          user: "bob",
          repo: {
            url: "https://github.com/acme/api",
            slug: "acme/api",
            name: "api",
          },
          source: "fleet",
        },
      ],
    });
    await assert.rejects(
      fleetSync({ fleetPath: file }, f.deps),
      FleetSyncError,
    );
    try {
      await fleetSync({ fleetPath: file }, f.deps);
    } catch (e) {
      const items = (e as FleetSyncError).result.items;
      assert.deepEqual(
        items.map((i) => [i.project, i.outcome]),
        [
          ["dev-alice", "failed"],
          ["dev-bob", "converged"],
        ],
      );
      assert.ok(
        items[0]!.detail.includes(
          "no `.devcontainer/devcontainer.json` at ref `main`",
        ),
      );
    }
    assert.equal(
      f.logs.some((l) => l.includes("::warning::fleet repo acme/web@")),
      true,
    );
  });
});

describe("container verbs against a fleet file (--repo fleet.yml --entry owner/name)", () => {
  it("loads ONE entry (only its two GitHub calls), cross-checks it, and carries the origin; the wrong or missing entry is refused by name", async () => {
    const file = fleetDir(FLEET);
    const f = await containerFake({ github: GITHUB });
    const base = {
      env: {},
      root: "/nonexistent",
      resolvers: {
        fetchText: async (url: string, headers: Record<string, string>) => {
          const r = await f.deps.fetch(url, { headers });
          if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
          return r.text();
        },
      },
    };
    const ok = await loadContainerInput({
      ...base,
      manifestPath: file,
      entry: "acme/web",
      user: "alice",
    });
    assert.equal(ok.ok, true);
    if (!ok.ok || isPodInput(ok.input)) return;
    assert.deepEqual(ok.input.fleet, {
      path: file,
      slug: "acme/web",
      url: "https://github.com/acme/web",
      ref: "main",
      sha: SHA_WEB,
      devcontainerPath: ".devcontainer/devcontainer.json",
      allow: { computed: true },
    });
    assert.equal(ok.input.manifest.repo.name, "web");
    assert.equal(ok.input.spec.id, "acme-hel1");
    const gh = f.calls.filter((c) =>
      c.url.startsWith("https://api.github.com/"),
    );
    assert.deepEqual(
      gh.map((c) => c.url),
      [
        "https://api.github.com/repos/acme/web/commits/main",
        `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_WEB}`,
      ],
    );

    const missing = await loadContainerInput({
      ...base,
      manifestPath: file,
      user: "alice",
    });
    assert.equal(missing.ok, false);
    if (!missing.ok)
      assert.ok(
        missing.errors[0]?.includes("name the entry to provision with --entry"),
      );
    const unknown = await loadContainerInput({
      ...base,
      manifestPath: file,
      entry: "acme/nope",
      user: "alice",
    });
    assert.equal(unknown.ok, false);
    if (!unknown.ok)
      assert.ok(
        unknown.errors[0]?.includes(
          "lists no entry for acme/nope (entries: acme/web, acme/api)",
        ),
      );
    const devcontainer = await loadContainerInput({
      ...base,
      manifestPath: path.join(
        import.meta.dirname,
        "..",
        "fixtures",
        "devcontainer",
        "minimal.json",
      ),
      entry: "acme/web",
      user: "alice",
    });
    assert.equal(devcontainer.ok, false);
    if (!devcontainer.ok)
      assert.ok(
        devcontainer.errors[0]?.includes("is not a `version: 1` fleet file"),
      );
  });

  it("provisioning through the fleet fetches the repo's computed scripts at the sha and writes the record; a second repo under the same name is refused ON THE HOST", async () => {
    const file = fleetDir(FLEET);
    const withComputed = JSON.parse(devcontainer("web", 3000));
    withComputed.customizations.orchestrator.env = {
      computed: [{ script: "scripts/e2b.sh", exports: ["SANDBOX_TEMPLATE"] }],
    };
    const f = await containerFake({
      github: {
        "acme/web": {
          branches: { main: SHA_WEB },
          files: {
            ".devcontainer/devcontainer.json": JSON.stringify(withComputed),
            "scripts/e2b.sh":
              "#!/bin/sh\necho EXAMPLE_TEMPLATE=example-sandbox\n",
          },
        },
      },
    });
    const loaded = await loadContainerInput({
      env: {},
      root: "/nonexistent",
      resolvers: {
        fetchText: async (url, headers) => {
          const r = await f.deps.fetch(url, { headers });
          if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
          return r.text();
        },
      },
      manifestPath: file,
      entry: "acme/web",
      user: "alice",
    });
    assert.equal(loaded.ok, true);
    if (!loaded.ok || isPodInput(loaded.input)) return;
    const r = await provision(loaded.input, f.deps);
    assertParts(
      r.env.file.find((e) => e.name === "SANDBOX_TEMPLATE"),
      { source: "computed", value: "tpl-123" },
    );
    // The script ran from a scratch tree that mirrors the repo, not from the fleet's directory.
    const run = f.computedRuns.find((c) => c.script === "scripts/e2b.sh");
    assert.match(run!.cwd!, /factory-computed-/);
    assert.ok(
      fs
        .readFileSync(path.join(run!.cwd, "scripts", "e2b.sh"), "utf8")
        .includes("example-sandbox"),
    );
    const script = findScript(f, "docker-compose.dev-alice.yml");
    assert.ok(script.includes("one domain per developer"), script);
    assert.ok(
      script.includes(`[ "$have" != 'https://github.com/acme/web' ]`),
      script,
    );
    assert.ok(
      heredocFile(
        script,
        "/opt/factory/containers/dev-alice/container.json",
      ).includes('"source": "fleet"'),
    );
  });
});

// ── the pod fleet ───────────────────────────────────────

const SHA_NOTES = "c3".repeat(20);
const SHA_OLD = "0".repeat(40);

/** The pod fleet: `web` (ssh 2201, `pod.default`), `api` (2202) and the `notes` workspace. */
const POD_FLEET = `version: 1
host: ./hosts/acme-hel1.yml
pod:
  default: acme/web
repos:
  - url: https://github.com/acme/web
    ref: main
    access:
      github:
        users: [alice, bob, carol]
  - url: acme/api
    ref: ${SHA_API}
    access:
      github:
        users: [alice, bob, carol]
  - url: acme/notes
    ref: main
    devcontainer: false
    access:
      github:
        users: [alice, bob, carol]
`;

const POD_GITHUB = {
  ...GITHUB,
  "acme/notes": { branches: { main: SHA_NOTES }, files: {} },
};

interface RecordedMember {
  slug: string;
  service: string;
  sshPort: number;
  sha?: string;
  hostnames?: string[];
  preserveVolumes?: boolean;
}

/** A v2 record as the host holds it (the shape `podRecord()` writes). */
function podRecordOf(
  user: string,
  members: RecordedMember[],
  selected: string = members[0]!.slug,
): object {
  const sel = members.find((m) => m.slug === selected) ?? members[0]!;
  return {
    v: 2,
    kind: "pod",
    project: `dev-${user}`,
    user,
    source: "fleet",
    repo: {
      url: `https://github.com/${sel.slug}`,
      slug: sel.slug,
      name: sel.service,
    },
    pod: {
      net: `dev-${user}-net-1`,
      hostname: `dev-${user}.acme.example`,
      tailscaleHostname: `dev-${user}`,
      frontDoor: { port: 22, target: sel.sshPort },
    },
    selected: sel.slug,
    selectedAt: "2026-09-19T00:00:00Z",
    repos: members.map((m) => ({
      kind: "container",
      slug: m.slug,
      url: `https://github.com/${m.slug}`,
      name: m.service,
      service: m.service,
      container: `dev-${user}-${m.service}-1`,
      sshPort: m.sshPort,
      ports: [],
      hostnames: m.hostnames ?? [`dev-${user}.acme.example`],
      health: "/healthz",
      netns: "shared",
      preserveVolumes: m.preserveVolumes ?? true,
      fleet: {
        ref: "main",
        sha: m.sha ?? SHA_OLD,
        devcontainerPath: ".devcontainer/devcontainer.json",
      },
    })),
  };
}

/** Every remote script that names `marker`, the discovery excluded. */
function scriptsFor(
  f: Awaited<ReturnType<typeof containerFake>>,
  marker: string,
): string[] {
  return f.sshScripts
    .map((s) => s.script)
    .filter((s) => s.includes(marker) && !s.includes("{project: (.project //"));
}

describe("fleet sync on a POD fleet: the pod is the unit", () => {
  it("routes on the record's v: a v2 pod is CONVERGED (one provision at the fleet's shas: every member, the workspace, the selection); a single container is `single-container` and NO script touches it", async () => {
    const file = fleetDir(POD_FLEET);
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
          { slug: "acme/api", service: "api", sshPort: 2202 },
        ]),
        {
          v: 1,
          project: "dev-bob",
          user: "bob",
          repo: {
            url: "https://github.com/acme/web",
            slug: "acme/web",
            name: "web",
          },
          source: "fleet",
          fleet: {
            ref: "main",
            sha: SHA_OLD,
            devcontainerPath: ".devcontainer/devcontainer.json",
          },
        },
      ],
      frontDoor: 2201,
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.user, i.outcome]),
      [
        ["dev-alice", "alice", "converged"],
        ["dev-bob", "bob", "single-container"],
      ],
    );

    // alice: ONE pod provision — both members at the fleet's shas, the
    // workspace, the selection (pod.default; the record's `selected` is
    // still a member).
    const alice = r.items[0]!;
    assert.equal(alice.repo, "acme/web, acme/api");
    assert.equal(
      alice.detail,
      `selected acme/web; members web@${SHA_WEB.slice(0, 7)}, api@${SHA_API.slice(0, 7)}`,
    );
    assert.deepEqual(alice.pod, {
      members: [
        {
          kind: "container",
          slug: "acme/web",
          service: "web",
          sshPort: 2201,
          sha: SHA_WEB,
        },
        {
          kind: "container",
          slug: "acme/api",
          service: "api",
          sshPort: 2202,
          sha: SHA_API,
        },
        {
          kind: "workspace",
          slug: "acme/notes",
          name: "notes",
          sha: SHA_NOTES,
        },
      ],
      selected: "acme/web",
      warnings: [],
    });
    const provisions = f.sshScripts.filter((s) =>
      s.script.includes("pod-selected="),
    );
    assert.equal(provisions.length, 1);
    const script = provisions[0]!.script;
    assert.ok(script.includes("docker-compose.dev-alice.yml"), script);
    const record = JSON.parse(
      heredocFile(
        script,
        "/opt/factory/containers/dev-alice/container.json.tmp",
      ),
    ) as {
      v: number;
      repos: { kind: string; slug: string; fleet: { sha: string } }[];
    };
    assert.equal(record.v, 2);
    assert.deepEqual(
      record.repos.map((m) => [m.kind, m.slug, m.fleet.sha]),
      [
        ["container", "acme/web", SHA_WEB],
        ["container", "acme/api", SHA_API],
        ["workspace", "acme/notes", SHA_NOTES],
      ],
    );
    // The files were read AT the fleet's shas; the workspace cost one call.
    for (const url of [
      `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_WEB}`,
      `https://api.github.com/repos/acme/api/contents/.devcontainer/devcontainer.json?ref=${SHA_API}`,
      "https://api.github.com/repos/acme/notes/commits/main",
    ])
      assert.equal(
        f.calls.some((c) => c.url === url),
        true,
      );
    assert.equal(
      f.calls.some((c) => c.url.includes("/repos/acme/notes/contents/")),
      false,
    );

    // bob: a single container's record under a pod fleet is REPORTED, never touched — no
    // down, no up, no cp, no volume, nothing under his project at all.
    const bob = r.items[1]!;
    assert.ok(bob.detail.includes("single container (acme/web)"), bob.detail);
    assert.ok(bob.detail.includes("removes it manually"), bob.detail);
    assert.deepEqual(scriptsFor(f, "dev-bob"), []);

    // The summary: one pod row with the members column and the selection;
    // the workspace is a (workspace) line; the v1 row says single-container.
    assert.ok(
      r.summary.includes(
        "| Pod | Developer | Repo | Members | Selected | Outcome | Detail |",
      ),
      r.summary,
    );
    assert.ok(
      r.summary.includes(
        `| \`dev-alice\` | alice | acme/web, acme/api | \`web:2201@${SHA_WEB.slice(0, 7)}\`<br>\`api:2202@${SHA_API.slice(0, 7)}\`<br>\`notes\` (workspace)@${SHA_NOTES.slice(0, 7)} | \`acme/web\` | converged |`,
      ),
      r.summary,
    );
    assert.ok(r.summary.includes("| `dev-bob` | bob | "), r.summary);
    assert.ok(r.summary.includes("| single-container |"), r.summary);
  });

  it("a repo ADDED to the fleet becomes a member of every existing pod; a REMOVED member is absent from the rendered compose (--remove-orphans), its files go, its volumes stay unless its recorded policy said preserveVolumes: false; a departed selection is a ::warning:: with the host's fallback", async () => {
    const file = fleetDir(POD_FLEET);
    // alice's pod held `web` and `gone` (which left the fleet and had opted
    // OUT of keeping volumes), selected `gone`; bob's held `web` and `stale`
    // (opted in, the default). The fleet now says web + api.
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf(
          "alice",
          [
            { slug: "acme/web", service: "web", sshPort: 2201 },
            {
              slug: "acme/gone",
              service: "gone",
              sshPort: 2203,
              preserveVolumes: false,
              hostnames: [
                "dev-alice.acme.example",
                "gone-dev-alice.acme.example",
              ],
            },
          ],
          "acme/gone",
        ),
        podRecordOf("bob", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
          { slug: "acme/stale", service: "stale", sshPort: 2203 },
        ]),
      ],
      records: {
        "gone-dev-alice.acme.example": [
          {
            id: "gone-rec",
            name: "gone-dev-alice.acme.example",
            type: "CNAME",
            content: "x",
            comment: "managed-by=factory/acme-hel1",
          },
        ],
      },
      frontDoor: 2201,
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [
        ["dev-alice", "converged"],
        ["dev-bob", "converged"],
      ],
    );
    for (const user of ["alice", "bob"]) {
      const script = findScript(f, `docker-compose.dev-${user}.yml`);
      const compose = heredocFile(
        script,
        `/opt/factory/containers/dev-${user}/docker-compose.dev-${user}.yml.tmp`,
      );
      // The added repo is a member of BOTH pods; the departed one is in neither.
      assert.match(compose, /^ {2}api:$/m);
      assert.match(compose, /^ {2}web:$/m);
      assert.doesNotMatch(compose, /^ {2}(gone|stale):$/m);
      // UNATTENDED: pull, then up without recreating any running container.
      assert.ok(
        script.includes("up -d --no-recreate --remove-orphans"),
        script,
      );
      assert.ok(!script.includes("--pull always"), script);
      assert.ok(!script.includes("--force-recreate"), script);
      assert.doesNotMatch(script, /down.*(-v|--volumes)/);
    }
    // alice's departed `gone` had opted out: its keys are removed by name
    // and its files go; bob's `stale` keeps every volume.
    const [aliceGone] = scriptsFor(f, "departed member gone");
    assert.notEqual(aliceGone, undefined);
    assert.ok(aliceGone?.includes("flock -w 600 9"), aliceGone);
    assert.ok(
      aliceGone?.includes(
        "for k in repo-data postgres-data ssh-keys docker-data redis-data s3-data; do",
      ),
      aliceGone,
    );
    assert.ok(
      aliceGone?.includes(`docker volume rm 'dev-alice_gone-'"$k"`),
      aliceGone,
    );
    assert.ok(
      aliceGone?.includes("rm -rf '/opt/factory/containers/dev-alice/gone'"),
      aliceGone,
    );
    assert.ok(
      aliceGone?.includes(
        "rm -f '/opt/factory/containers/dev-alice/routes/gone.yml'",
      ),
      aliceGone,
    );
    assert.doesNotMatch(aliceGone!, /\bdown\b/);
    const [bobStale] = scriptsFor(f, "departed member stale");
    assert.notEqual(bobStale, undefined);
    // (the host-side sweep after it names no volume of a member that stays)
    assert.ok(
      !bobStale!
        .split("# members the pod no longer holds")[0]
        ?.includes("docker volume rm"),
    );
    assert.ok(
      bobStale?.includes("rm -rf '/opt/factory/containers/dev-bob/stale'"),
      bobStale,
    );
    // Nothing anywhere removes a KEPT member's volume.
    for (const s of f.sshScripts.map((s) => s.script)) {
      assert.ok(!s.includes("dev-bob_stale-"), s);
      assert.ok(!s.includes("dev-alice_web-"), s);
      assert.ok(!s.includes("dev-bob_web-"), s);
    }
    // gone's exclusive name was pruned from DNS; the apex stayed.
    const deleted = f.calls
      .filter((c) => c.method === "DELETE")
      .map((c) => c.url);
    assert.deepEqual(deleted, [
      "https://api.cloudflare.com/client/v4/zones/zone-1/dns_records/gone-rec",
    ]);
    // alice's selection was `gone`: the host fell back (pod.default) and the
    // sync says so — as a ::warning:: line and in the row.
    const alice = r.items[0]!;
    assert.equal(alice.pod?.selected, "acme/web");
    assert.deepEqual(alice.pod?.warnings, [
      "pod dev-alice: the selected member acme/gone is no longer in alice's pod — the host selected acme/web",
    ]);
    assert.ok(alice.detail.includes("departed acme/gone"), alice.detail);
    assert.ok(
      f.logs.includes(
        "::warning::pod dev-alice: the selected member acme/gone is no longer in alice's pod — the host selected acme/web",
      ),
    );
    assert.deepEqual(r.items[1]!.pod?.warnings, []);
    assert.ok(r.summary.includes("the host selected acme/web"), r.summary);
  });

  it("ONE provision per pod under one flock, UNATTENDED: no running container is ever recreated — EXECUTED under a stateful docker stub: a moved sha changes nothing, changed member files or a moved image leave the container running and report it `pod-stale=`, a stopped or added member still starts, an added workspace is cloned through a running member", async () => {
    const file = fleetDir(POD_FLEET);
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201, sha: SHA_WEB },
          { slug: "acme/api", service: "api", sshPort: 2202 },
        ]),
      ],
      frontDoor: 2201,
    });
    await fleetSync({ fleetPath: file }, f.deps);
    const script = findScript(f, "docker-compose.dev-alice.yml");
    assert.equal(script.match(/flock -w 600 9/g)?.length, 1);
    // The sha is recorded, never a reason to recreate (recreating would restart a
    // developer's container mid-session on every push to the tracked branch).
    assert.ok(!script.includes("old_sha"), script);
    assert.ok(!script.includes("--force-recreate"), script);
    assert.ok(!script.includes("--pull always"), script);
    assert.ok(
      script.includes(
        `docker compose -p 'dev-alice' -f '/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml' pull --quiet`,
      ),
      script,
    );
    assert.ok(
      script.includes(
        `docker compose -p 'dev-alice' -f '/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml' up -d --no-recreate --remove-orphans`,
      ),
      script,
    );
    // net and every member are probed against the image the pull left.
    assert.ok(
      script.includes(
        `image_moved 'dev-alice-net-1' 'ghcr.io/clankerlabs/factory-base:6@${SIGNED_DIGEST}' && stale_add 'net' image`,
      ),
      script,
    );
    assert.ok(
      script.includes(
        `image_moved 'dev-alice-web-1' 'ghcr.io/clankerlabs/factory-base:6@${SIGNED_DIGEST}' && stale_add 'web' image`,
      ),
      script,
    );

    // EXECUTED, not read: the gate (cmp, the container ids, the image ids)
    // under a stateful `docker` stub — `container inspect` answers from a
    // state dir the stub's own `compose up` fills; IMAGE_ID is what `image
    // inspect` answers (a moved float), containers always run `img-0`.
    const dir = tempDir("pod-gate-");
    const root = path.join(dir, "opt");
    const state = path.join(dir, "docker-state");
    fs.mkdirSync(path.join(root, "factory", "dynamic"), { recursive: true });
    fs.mkdirSync(path.join(state, "c"), { recursive: true });
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/bash
S="$DOCKER_STATE"
echo "$*" >> "$S/argv.log"
# Read stdin for docker login --password-stdin like the real one (a stub that exits first SIGPIPEs the writer).
[ "$1" = login ] && cat > /dev/null
if [ "$1 $2" = "container inspect" ]; then
  name="\${@: -1}"
  [ -f "$S/c/$name" ] || exit 1
  case "$*" in *.Image*) echo img-0;; *Id*) cat "$S/c/$name";; *Running*) echo true;; esac
  exit 0
fi
if [ "$1 $2" = "image inspect" ]; then echo "\${IMAGE_ID:-img-0}"; exit 0; fi
if [ "$1" = compose ] && printf '%s\\n' "$@" | grep -qx up; then
  if printf '%s\\n' "$@" | grep -qx -- --force-recreate; then echo "force-recreate under unattended" >&2; exit 99; fi
  printf '%s\\n' "$@" | grep -qx -- --no-recreate || { echo "up without --no-recreate" >&2; exit 98; }
  for svc in net web api; do [ -f "$S/c/dev-alice-$svc-1" ] || echo "id-$svc" > "$S/c/dev-alice-$svc-1"; done
fi
exit 0
`,
      { mode: 0o755 },
    );
    const rewritten = stripPodGuard(script).replaceAll(
      "/opt/factory",
      `${root}/factory`,
    );
    const run = (extra: Record<string, string> = {}) => {
      fs.rmSync(path.join(state, "argv.log"), { force: true });
      const r = spawnSync("bash", ["-c", rewritten], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          DOCKER_STATE: state,
          ...extra,
        },
      });
      if (r.status !== 0)
        throw new Error(`script exited ${r.status}: ${r.stderr}`);
      const argv = fs.readFileSync(path.join(state, "argv.log"), "utf8");
      return {
        stdout: r.stdout,
        stale: /^pod-stale=(.*)$/m.exec(r.stdout)?.[1],
        ups: argv
          .split("\n")
          .filter((l) => l.startsWith("compose ") && / up /.test(l)),
        ids: Object.fromEntries(
          ["net", "web", "api"].map((svc) => [
            svc,
            fs.readFileSync(
              path.join(state, "c", `dev-alice-${svc}-1`),
              "utf8",
            ),
          ]),
        ),
      };
    };
    const live = path.join(
      root,
      "factory",
      "containers",
      "dev-alice",
      "container.json",
    );
    // 1. a fresh host: one plain up creates everything; nothing is stale.
    const first = run();
    assert.deepEqual(first.ups, [
      `compose -p dev-alice -f ${root}/factory/containers/dev-alice/docker-compose.dev-alice.yml up -d --no-recreate --remove-orphans`,
    ]);
    assert.equal(first.stale, undefined);
    const ids = first.ids;
    // 2. the same fleet again: identical staged bytes → nothing stale, the same containers.
    const again = run();
    assert.equal(again.stale, undefined);
    assert.deepEqual(again.ids, ids);
    // 3. web's sha moved in the LIVE record → NOT a change: nothing stale, nothing restarted.
    const rec = JSON.parse(fs.readFileSync(live, "utf8"));
    rec.repos.find((m: { service: string }) => m.service === "web").fleet.sha =
      "9".repeat(40);
    fs.writeFileSync(live, JSON.stringify(rec, null, 2) + "\n");
    const moved = run();
    assert.equal(moved.stale, undefined);
    assert.ok(!moved.stdout.includes("stale"), moved.stdout);
    assert.deepEqual(moved.ids, ids);
    // 4. web's live manifest differs from the fleet's → installed in place for
    //    the next boot, the container LEFT RUNNING, reported stale (files).
    const webManifest = path.join(
      root,
      "factory",
      "containers",
      "dev-alice",
      "web",
      "manifest.json",
    );
    fs.writeFileSync(webManifest, "{}\n");
    const changed = run();
    assert.equal(changed.stale, "web:files");
    assert.ok(
      changed.stdout.includes(
        "stale (not restarted — the developer's provision applies it): web:files",
      ),
      changed.stdout,
    );
    assert.deepEqual(changed.ids, ids);
    assert.notEqual(fs.readFileSync(webManifest, "utf8"), "{}\n");
    // 5. the pull moved the image every container runs (a release moved the
    //    float): every container is reported, none restarted; a member whose
    //    files changed too carries both reasons.
    fs.writeFileSync(webManifest, "{}\n");
    const release = run({ IMAGE_ID: "img-1" });
    assert.equal(release.stale, "web:files,image net:image api:image");
    assert.deepEqual(release.ids, ids);
    // 5b. the COMPOSE file alone differs from the fleet's (a mount, a sidecar,
    //     an image ref): installed for the next boot, every RUNNING container
    //     reported `compose`, none restarted, so the sync never says
    //     "converged" while a member is on the old mounts.
    const composeFile = path.join(
      root,
      "factory",
      "containers",
      "dev-alice",
      "docker-compose.dev-alice.yml",
    );
    fs.writeFileSync(composeFile, "name: dev-alice\nservices: {}\n");
    const mounts = run();
    assert.equal(mounts.stale, "net:compose web:compose api:compose");
    assert.deepEqual(mounts.ids, ids);
    assert.notEqual(
      fs.readFileSync(composeFile, "utf8"),
      "name: dev-alice\nservices: {}\n",
    );
    // 6. a member's container is gone (stopped and removed by hand): the plain
    //    up creates it — that is a start, not a restart of anything running.
    fs.rmSync(path.join(state, "c", "dev-alice-api-1"));
    const restarted = run();
    assert.equal(restarted.stale, undefined);
    assert.equal(restarted.ids.api, "id-api\n");
    // 7. a workspace ADDED to the fleet (the live record lacks `notes`): no
    //    member is touched; clone_workspaces runs through ONE running member
    //    so the clone appears on the shared volume.
    const rec3 = JSON.parse(fs.readFileSync(live, "utf8"));
    rec3.repos = rec3.repos.filter(
      (m: { kind: string }) => m.kind !== "workspace",
    );
    fs.writeFileSync(live, JSON.stringify(rec3, null, 2) + "\n");
    const added = run();
    assert.equal(added.stale, undefined);
    assert.ok(
      added.stdout.includes(
        "workspace set changed: the clones are synced after up",
      ),
      added.stdout,
    );
    assert.ok(
      added.stdout.includes("workspaces: synced through dev-alice-web-1"),
      added.stdout,
    );
    const argv = fs.readFileSync(path.join(state, "argv.log"), "utf8");
    assert.deepEqual(
      argv.split("\n").filter((l) => l.includes("clone_workspaces")),
      [
        `exec dev-alice-web-1 bash -c FACTORY_ENTRYPOINT_SOURCED=1 . ${root}/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_git_credentials; clone_workspaces; setup_workspaces_root`,
      ],
    );
    // (the path is the test's rewrite of /opt/factory; the real exec sources /opt/factory/entrypoint.sh inside the member)
    assert.ok(
      script.includes(
        "bash -c 'FACTORY_ENTRYPOINT_SOURCED=1 . /opt/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_git_credentials; clone_workspaces; setup_workspaces_root'",
      ),
      script,
    );
    // 8. unchanged again: no sync, nothing stale.
    const settled = run();
    assert.equal(settled.stale, undefined);
    assert.ok(
      !settled.stdout.includes("workspace set changed"),
      settled.stdout,
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("what the host left running is a `stale` row, not `converged`: the script's `pod-stale=` names each container and why, the row's detail and a ::warning:: say the developer's own provision applies it, the sync still succeeds", async () => {
    const file = fleetDir(POD_FLEET);
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201, sha: SHA_WEB },
          { slug: "acme/api", service: "api", sshPort: 2202 },
        ]),
      ],
      frontDoor: 2201,
      hostStale: "web:files,image net:image",
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    const row = r.items.find((i) => i.project === "dev-alice")!;
    assert.equal(row.outcome, "stale");
    assert.ok(
      row.detail.includes(
        "pod dev-alice: not restarted — web (files, image), net (image); alice's own `provision` applies it",
      ),
      row.detail,
    );
    assert.deepEqual(row.pod?.warnings, [
      "pod dev-alice: not restarted — web (files, image), net (image); alice's own `provision` applies it",
    ]);
    assert.ok(
      f.logs.includes(
        "::warning::pod dev-alice: not restarted — web (files, image), net (image); alice's own `provision` applies it",
      ),
    );
    assert.ok(r.summary.includes("| stale |"), r.summary);
    // fleet-sync's provision script is the UNATTENDED one (lifecycle.test.ts pins a developer's own as the attended one).
    assert.equal(
      f.sshScripts.some(
        (s) =>
          s.script.includes("pod-selected=") &&
          s.script.includes("--no-recreate"),
      ),
      true,
    );
  });

  it("a WORKSPACE entry whose ref does not resolve is warned about like an invalid container entry (it routes on the read's status, not its kind) and the pod is `failed`, nothing converged", async () => {
    const file = fleetDir(
      POD_FLEET.replace(
        "url: acme/notes\n    ref: main",
        "url: acme/notes\n    ref: gone",
      ),
    );
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201, sha: SHA_WEB },
          { slug: "acme/api", service: "api", sshPort: 2202 },
        ]),
      ],
    });
    await assert.rejects(
      fleetSync({ fleetPath: file }, f.deps),
      FleetSyncError,
    );
    assert.equal(
      f.logs.some((l) =>
        /^::warning::fleet repo acme\/notes@: fleet repo `acme\/notes`: cannot resolve ref `gone`/.test(
          l,
        ),
      ),
      true,
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("docker compose")),
      false,
    );
  });

  it("a TRANSIENT failure of the org membership API (5xx) makes the pod `failed` with NO compose command run — never a smaller pod, never a teardown; a user authorised for NOTHING is `skipped-unauthorised`, never torn down", async () => {
    const file = fleetDir(
      POD_FLEET.replace(/users: \[alice, bob, carol\]/g, "org: acme"),
    );
    const transient = await containerFake({
      github: POD_GITHUB,
      orgMemberStatus: 503,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
          { slug: "acme/api", service: "api", sshPort: 2202 },
        ]),
      ],
    });
    await assert.rejects(
      fleetSync({ fleetPath: file }, transient.deps),
      FleetSyncError,
    );
    try {
      await fleetSync({ fleetPath: file }, transient.deps);
    } catch (e) {
      const items = (e as FleetSyncError).result.items;
      assert.deepEqual(
        items.map((i) => [i.project, i.outcome]),
        [["dev-alice", "failed"]],
      );
      assert.match(
        items[0]!.detail,
        /alice is not a member of the acme org \(HTTP 503\)/,
      );
      // The row still shows the pod AS RECORDED.
      assert.deepEqual(
        items[0]!.pod?.members.map((m) => m.slug),
        ["acme/web", "acme/api"],
      );
    }
    assert.equal(
      transient.sshScripts.some((s) => s.script.includes("docker compose")),
      false,
    );
    assert.deepEqual(scriptsFor(transient, "dev-alice"), []);

    // A 302 (GitHub redirecting a requester who cannot see the org) and an
    // invisible org (GET /orgs/acme → 404) are token problems, not verdicts:
    // `failed`, no compose command, no departed-member script, no DNS delete.
    for (const shape of [
      { orgMemberStatus: 302 },
      { orgStatus: 404 },
    ] as const) {
      const g = await containerFake({
        github: POD_GITHUB,
        ...shape,
        hostContainers: [
          podRecordOf("alice", [
            { slug: "acme/web", service: "web", sshPort: 2201 },
            { slug: "acme/api", service: "api", sshPort: 2202 },
          ]),
        ],
        records: {
          "api-dev-alice.acme.example": [
            {
              id: "api-rec",
              name: "api-dev-alice.acme.example",
              type: "CNAME",
              content: "x",
              comment: "managed-by=factory/acme-hel1",
            },
          ],
        },
      });
      await assert.rejects(
        fleetSync({ fleetPath: file }, g.deps),
        FleetSyncError,
      );
      assert.equal(
        g.sshScripts.some((s) => s.script.includes("docker compose")),
        false,
      );
      assert.equal(
        g.sshScripts.some((s) => s.script.includes("--remove-orphans")),
        false,
      );
      assert.equal(
        g.sshScripts.some((s) => s.script.includes("departed member")),
        false,
      );
      assert.equal(
        g.calls.some((c) => c.method === "DELETE"),
        false,
      );
    }

    // mallory is DEFINITIVELY outside the org (404 for every member).
    const none = await containerFake({
      github: POD_GITHUB,
      orgMemberStatus: 404,
      hostContainers: [
        podRecordOf("mallory", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
      ],
    });
    const r = await fleetSync({ fleetPath: file }, none.deps);
    assert.equal(r.items.length, 1);
    assertParts(r.items[0]!, {
      project: "dev-mallory",
      user: "mallory",
      outcome: "skipped-unauthorised",
    });
    assert.ok(
      r.items[0]!.detail.includes("mallory is not authorised for any repo in"),
    );
    // The only things written are the record of WHEN it was first seen and the close
    // (every container stopped, nothing removed).
    assert.deepEqual(
      scriptsFor(none, "dev-mallory").filter(
        (s) =>
          !s.includes("pod-record-patched=1") && !s.includes("pod-closed="),
      ),
      [],
    );
    assert.equal(
      scriptsFor(none, "dev-mallory").some(
        (s) => s.includes("pod-closed=") && / stop\n/.test(s),
      ),
      true,
    );
    assert.equal(
      none.sshScripts.some((s) => s.script.includes("down --remove-orphans")),
      false,
    );
    assert.equal(
      none.calls.some((c) => c.method === "DELETE"),
      false,
    );
  });

  it("a fleet with NO enabled container entry left tears every pod down from its record (the whole-pod script without -v, the tagged union, the one device)", async () => {
    const file = fleetDir(
      POD_FLEET.replace(
        "  - url: https://github.com/acme/web\n    ref: main\n",
        "  - url: https://github.com/acme/web\n    ref: main\n    enabled: false\n",
      ).replace(
        `  - url: acme/api\n    ref: ${SHA_API}\n`,
        `  - url: acme/api\n    ref: ${SHA_API}\n    enabled: false\n`,
      ),
    );
    const f = await containerFake({
      github: POD_GITHUB,
      devices: [{ id: "d-alice", name: "dev-alice.tail.ts.net", online: true }],
      records: {
        "dev-alice.acme.example": [
          {
            id: "apex",
            name: "dev-alice.acme.example",
            type: "CNAME",
            content: "x",
            comment: "managed-by=factory/acme-hel1",
          },
        ],
      },
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
      ],
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [["dev-alice", "torn-down"]],
    );
    assert.ok(r.items[0]!.detail.includes("no enabled container entry"));
    const down = f.sshScripts.find((s) =>
      s.script.includes("down --remove-orphans"),
    );
    assert.ok(
      down?.script?.includes("docker-compose.dev-alice.yml"),
      down?.script,
    );
    assert.doesNotMatch(down!.script!, /-v\b|--volumes/);
    assert.ok(
      down?.script?.includes("teardown.preserveVolumes == false"),
      down?.script,
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-selected=")),
      false,
    );
    const deleted = f.calls
      .filter((c) => c.method === "DELETE")
      .map((c) => c.url);
    assert.deepEqual(deleted, [
      "https://api.cloudflare.com/client/v4/zones/zone-1/dns_records/apex",
      "https://api.tailscale.com/api/v2/device/d-alice",
    ]);
    assert.ok(r.summary.includes("| torn-down |"), r.summary);
  });

  it("the pod-less fleet is untouched: the same repos without `pod:` render the v1 table byte for byte and run the v1 verbs", async () => {
    const file = fleetDir(FLEET);
    const f = await containerFake({
      github: GITHUB,
      hostContainers: [
        {
          v: 1,
          project: "dev-alice",
          user: "alice",
          repo: {
            url: "https://github.com/acme/web",
            slug: "acme/web",
            name: "web",
          },
          source: "fleet",
        },
      ],
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(r.items, [
      {
        project: "dev-alice",
        user: "alice",
        repo: "acme/web",
        outcome: "converged",
        detail: SHA_WEB,
      },
    ]);
    assert.equal(
      r.summary,
      `## Fleet sync — acme-hel1\n\nFleet: \`${file}\`\n\n| Container | Developer | Repo | Outcome | Detail |\n|---|---|---|---|---|\n| \`dev-alice\` | alice | acme/web | converged | ${SHA_WEB} |\n`,
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-selected=")),
      false,
    );
  });
});

describe("fleet sync and the developer's verbs share the pod's lock", () => {
  const podHost = () => [
    podRecordOf("alice", [
      { slug: "acme/web", service: "web", sshPort: 2201 },
      { slug: "acme/api", service: "api", sshPort: 2202 },
    ]),
  ];

  describe("sixty pods", () => {
    const users = Array.from(
      { length: 60 },
      (_, i) => `u${String(i).padStart(2, "0")}`,
    );
    const fleetFor = (extra = "") =>
      POD_FLEET.replace(
        /users: \[alice, bob, carol\]/g,
        `users: [${users.join(", ")}]`,
      ).replace(
        "pod:\n  default: acme/web\n",
        `pod:\n  default: acme/web\n${extra}`,
      );
    const hostOf = (u: string) =>
      podRecordOf(u, [
        { slug: "acme/web", service: "web", sshPort: 2201 },
        { slug: "acme/api", service: "api", sshPort: 2202 },
      ]);

    /** The fake's ssh, wrapped to count how many runs are in flight at once. */
    const counted = async (extra?: string) => {
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: users.map(hostOf),
        frontDoor: 2201,
      });
      let inFlight = 0;
      let peak = 0;
      const run = f.deps.ssh.run.bind(f.deps.ssh);
      f.deps.ssh.run = async (...a: Parameters<typeof run>) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        try {
          await new Promise((r) => setImmediate(r));
          return await run(...a);
        } finally {
          inFlight--;
        }
      };
      const file = fleetDir(fleetFor(extra));
      return { f, file, peak: () => peak };
    };

    it("converges all sixty in the host's order, more than one at a time and never past the bound, each row timed", async () => {
      const { f, file, peak } = await counted();
      const r = await fleetSync({ fleetPath: file }, f.deps);
      assert.deepEqual(
        r.items.map((i) => i.project),
        users.map((u) => `dev-${u}`),
      );
      assert.deepEqual(
        new Set(r.items.map((i) => i.outcome)),
        new Set(["converged"]),
      );
      assert.ok(peak() > 1);
      assert.ok(peak() <= 4);
      assert.equal(
        r.items.every((i) => i.seconds !== undefined),
        true,
      );
      assert.match(r.summary, /\| Detail \| Time \|/);
    });

    it("`sync.concurrency: 1` is the old one-at-a-time loop, and the bound is the fleet's to set", async () => {
      const one = await counted("sync:\n  concurrency: 1\n");
      await fleetSync({ fleetPath: one.file }, one.f.deps);
      assert.equal(one.peak(), 1);
      const eight = await counted("sync:\n  concurrency: 8\n");
      await fleetSync({ fleetPath: eight.file }, eight.f.deps);
      assert.ok(eight.peak() > 4);
      assert.ok(eight.peak() <= 8);
    });
  });

  it("the summary says how much disk the host has free and what each pod's volumes hold", async () => {
    const file = fleetDir(POD_FLEET);
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
      ],
      frontDoor: 2201,
      hostDiskFreeGib: 83,
      hostVolumes: {
        "dev-alice_web-repo-data": 3 * 1024 * 1024,
        "dev-other_web-repo-data": 1024 * 1024,
      },
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.equal(r.items[0]!.diskMib, 3072);
    assert.ok(r.summary.includes("Disk: 83 GiB free"), r.summary);
    assert.match(r.summary, /\| Time \| Disk \|/);
    assert.ok(r.summary.includes("| 3 GiB |"), r.summary);
  });

  it("a disk that cannot be read is a warning and a dash, never a failed sync", async () => {
    const file = fleetDir(POD_FLEET);
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
      ],
      frontDoor: 2201,
    });
    const run = f.deps.ssh.run.bind(f.deps.ssh);
    f.deps.ssh.run = async (...a: Parameters<typeof run>) => {
      if (a[1].includes("disk-done=1")) throw new Error("ssh: dropped");
      return run(...a);
    };
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.equal(r.items[0]!.outcome, "converged");
    assert.equal(r.items[0]!.diskMib, undefined);
    assert.ok(!r.summary.includes("Disk:"), r.summary);
  });

  describe("sync.sleep: the host's own program is kept to what the fleet asks", () => {
    const withSleep = async (
      fleet: string,
      host: { installed?: boolean; asleep?: boolean; answer?: string } = {},
      user = "alice",
    ) => {
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [
          podRecordOf(user, [
            { slug: "acme/web", service: "web", sshPort: 2201 },
          ]),
        ],
        frontDoor: 2201,
      });
      const all: string[] = [];
      const run = f.deps.ssh.run.bind(f.deps.ssh);
      f.deps.ssh.run = async (...a: Parameters<typeof run>) => {
        all.push(a[1]);
        if (a[1].includes("sleep-install=ok"))
          return host.answer ?? "sleep-install=ok\n";
        if (a[1].includes("sleep-removed=1")) return "sleep-removed=1\n";
        const out = await run(...a);
        if (a[1].includes("sleep-installed=1") && host.installed)
          return `${out}\nsleep-installed=1\n`;
        if (a[1].includes("pod-record-digest=$") && host.asleep)
          return `${out}pod-asleep=1\n`;
        return out;
      };
      const result = await fleetSync({ fleetPath: fleetDir(fleet) }, f.deps);
      return { result, all };
    };
    const SLEEP = `${POD_FLEET}sync:\n  sleep:\n    mode: stop\n`;

    it("does nothing at all on a fleet without it, and takes it away where it was", async () => {
      const never = await withSleep(POD_FLEET);
      assert.doesNotMatch(never.all.join("\n"), /systemctl/);
      const before = await withSleep(POD_FLEET, { installed: true });
      const removal = before.all.filter((s) => s.includes("sleep-removed=1"));
      assert.equal(removal.length, 1);
      // After the converge: nothing is left asleep, and nothing is left behind.
      assert.ok(removal[0]?.includes("pod-sleep.sh' off"));
    });

    it("installs it after the converge and puts what the host knows in the summary", async () => {
      const r = await withSleep(SLEEP, {
        answer: `sleep-install=ok\n${JSON.stringify({ pod: "dev-alice", user: "alice", state: "awake", now: 2, last: 1, why: "ssh", since: 0, keep: 0, log: [] })}\n`,
      });
      assert.equal(r.result.items[0]!.outcome, "converged");
      assert.ok(
        r.result.summary.includes("Sleep: on, after 60 minutes"),
        r.result.summary,
      );
      assert.ok(
        r.result.summary.includes("dev-alice (alice): awake"),
        r.result.summary,
      );
    });

    it("says so, and does not fail, on a host that cannot run it", async () => {
      const r = await withSleep(SLEEP, {
        answer: "sleep-install=unsupported\n",
      });
      assert.equal(r.result.items[0]!.outcome, "converged");
      assert.ok(
        r.result.summary.includes("Sleep: not in effect on this host"),
        r.result.summary,
      );
    });

    it("leaves a sleeping pod asleep: nothing of it is written or started", async () => {
      const r = await withSleep(SLEEP, { installed: true, asleep: true });
      assert.equal(r.result.items[0]!.outcome, "asleep");
      assert.doesNotMatch(r.all.join("\n"), / up -d /);
    });

    it("still closes a sleeping pod whose owner is no longer allowed", async () => {
      const r = await withSleep(
        SLEEP,
        { installed: true, asleep: true },
        "mallory",
      );
      assert.equal(r.result.items[0]!.outcome, "skipped-unauthorised");
      const close = r.all.find((s) => s.includes("pod-closed="))!;
      assert.ok(close.indexOf("release 'dev-mallory'") > -1);
      assert.ok(
        close.indexOf("release 'dev-mallory'") < close.indexOf(" stop\n"),
      );
    });

    it("refuses to stop a server that is billed all the same", async () => {
      await assert.rejects(withSleep(`${SLEEP}    stopServer: true\n`), {
        message: /would not end its bill/,
      });
    });
  });

  describe("sync.idleReportDays: pods nobody uses are reported, never touched", () => {
    const withIdle = async (
      fleet: string,
      answer: string | Error,
    ): Promise<{
      result: Awaited<ReturnType<typeof fleetSync>>;
      idleScripts: string[];
      all: string[];
    }> => {
      const file = fleetDir(fleet);
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [
          podRecordOf("alice", [
            { slug: "acme/web", service: "web", sshPort: 2201 },
          ]),
        ],
        frontDoor: 2201,
      });
      const idleScripts: string[] = [];
      const all: string[] = [];
      const run = f.deps.ssh.run.bind(f.deps.ssh);
      f.deps.ssh.run = async (...a: Parameters<typeof run>) => {
        all.push(a[1]);
        if (a[1].includes("idle-done=1")) {
          idleScripts.push(a[1]);
          if (answer instanceof Error) throw answer;
          return answer;
        }
        return run(...a);
      };
      return {
        result: await fleetSync({ fleetPath: file }, f.deps),
        idleScripts,
        all,
      };
    };

    it("a pod with no file written for the days says so in the summary, and keeps running", async () => {
      const r = await withIdle(
        `${POD_FLEET}sync:\n  idleReportDays: 7\n`,
        "idle-pod=dev-alice\nidle-done=1\n",
      );
      assert.equal(r.idleScripts.length, 1);
      // 7 days, in minutes, for the `find`; the pod's own project is the one asked about.
      assert.ok(r.idleScripts[0]?.includes("mins=10080"));
      assert.ok(r.idleScripts[0]?.includes("dev-alice"));
      assert.equal(r.result.items[0]!.idleDays, 7);
      assert.equal(r.result.items[0]!.outcome, "converged");
      assert.ok(
        r.result.summary.includes(
          "idle: no file written for 7 days (sync.idleReportDays; reported only, the pod keeps running)",
        ),
        r.result.summary,
      );
      // Reported only: nothing the sync ran after the report stops, closes or removes a container.
      const after = r.all.slice(r.all.indexOf(r.idleScripts[0]!) + 1);
      assert.doesNotMatch(after.join("\n"), /docker (stop|rm|kill|compose)/);
    });

    it("a pod that was active is not mentioned", async () => {
      const r = await withIdle(
        `${POD_FLEET}sync:\n  idleReportDays: 7\n`,
        "idle-done=1\n",
      );
      assert.equal(r.result.items[0]!.idleDays, undefined);
      assert.ok(!r.result.summary.includes("idle:"), r.result.summary);
    });

    it("without the key nothing is asked: developer pods keep no clock", async () => {
      const r = await withIdle(POD_FLEET, "idle-pod=dev-alice\n");
      assert.deepEqual(r.idleScripts, []);
      assert.ok(!r.result.summary.includes("idle:"), r.result.summary);
    });

    it("a host that cannot answer is a warning and no note, never a failed sync", async () => {
      const r = await withIdle(
        `${POD_FLEET}sync:\n  idleReportDays: 1\n`,
        new Error("ssh: dropped"),
      );
      assert.equal(r.result.items[0]!.outcome, "converged");
      assert.ok(!r.result.summary.includes("idle:"), r.result.summary);
    });
  });

  it("a teardown that ran while the sync was queued is SEEN: the pod is `gone`, nothing is rebuilt", async () => {
    const file = fleetDir(POD_FLEET);
    const gone: string[] = [];
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: podHost(),
      goneProjects: gone,
      sshHook: (script) => {
        // The discovery found the pod; the teardown ran right after it.
        if (script.includes("{project: (.project //")) gone.push("dev-alice");
        return undefined;
      },
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [["dev-alice", "gone"]],
    );
    assert.ok(r.items[0]!.detail.includes("is gone"));
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-selected=")),
      false,
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("down --remove")),
      false,
    );
  });

  it("a teardown between the read and the flock: the guard answers changed, the re-read finds no pod, the cron stops", async () => {
    const file = fleetDir(POD_FLEET);
    const gone: string[] = [];
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: podHost(),
      goneProjects: gone,
      sshHook: (script) => {
        if (!script.includes("pod-selected=")) return undefined;
        gone.push("dev-alice");
        return "pod-guard=changed\n";
      },
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => i.outcome),
      ["gone"],
    );
    assert.equal(
      f.sshScripts.filter((s) => s.script.includes("pod-selected=")).length,
      1,
    );
  });

  it("a pod a teardown left half removed is FINISHED by the cron from its record, never converged", async () => {
    const file = fleetDir(POD_FLEET);
    const record = {
      ...(podHost()[0] as object),
      phase: "tearing-down",
    };
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [record],
      hostRecord: record,
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [["dev-alice", "torn-down"]],
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-selected=")),
      false,
    );
    // The record goes last.
    assert.ok(lastPodScript(f).script.includes("tearing-down"));
  });

  it("a pod's departed members are measured from the record the run applied against, not the discovery's snapshot", async () => {
    const file = fleetDir(POD_FLEET);
    // Discovery saw web + gone; by the time the pod is read, it holds web + api only.
    const seen = podRecordOf("alice", [
      { slug: "acme/web", service: "web", sshPort: 2201 },
      { slug: "acme/gone", service: "gone", sshPort: 2203 },
    ]);
    const now = podRecordOf("alice", [
      { slug: "acme/web", service: "web", sshPort: 2201 },
      { slug: "acme/api", service: "api", sshPort: 2202 },
    ]);
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [seen],
      hostRecord: now,
      frontDoor: 2201,
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.equal(r.items[0]!.outcome, "converged");
    assert.ok(!r.items[0]!.detail.includes("departed"));
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("# departed member")),
      false,
    );
  });

  describe("a pod whose owner is no longer allowed is a recorded state, not a summary row", () => {
    const FIRST_DAY = "2026-09-07"; // 9 days before the fake's clock
    const TODAY = "2026-09-16";
    const SINCE = `${FIRST_DAY}T00:00:00Z`;
    const gone = (extra: object = {}) => ({
      ...(podRecordOf("zed", [
        { slug: "acme/web", service: "web", sshPort: 2201 },
      ]) as object),
      ...extra,
    });
    const patches = (f: { sshScripts: { script: string }[] }) =>
      f.sshScripts.filter((s) => s.script.includes("pod-record-patched=1"));

    it("the first run that sees it records `membership` with the date and says so", async () => {
      const file = fleetDir(POD_FLEET);
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [gone()],
      });
      const r = await fleetSync({ fleetPath: file }, f.deps);
      assert.deepEqual(
        r.items.map((i) => [i.project, i.outcome]),
        [["dev-zed", "skipped-unauthorised"]],
      );
      assert.ok(
        r.items[0]!.detail.includes(
          `unauthorised since ${TODAY} (first seen in this run)`,
        ),
      );
      assert.equal(patches(f).length, 1);
      assert.ok(
        patches(f)[0]!.script.includes(
          `'{"membership":{"state":"unauthorised","since":"${TODAY}T00:00:00.000Z"}}'`,
        ),
      );
      // The pod is CLOSED the first time it is seen unauthorised: stopped, nothing removed.
      const closes = f.sshScripts.filter((s) =>
        s.script.includes("pod-closed="),
      );
      assert.equal(closes.length, 1);
      assert.match(closes[0]!.script, /docker compose -p 'dev-zed'.* stop\n/);
      assert.doesNotMatch(closes[0]!.script, /down|rm -|volume/);
      assert.ok(r.items[0]!.detail.includes("pod closed"));
      // Nothing else touched the pod.
      assert.equal(
        f.sshScripts.some((s) => s.script.includes("pod-selected=")),
        false,
      );
      assert.equal(
        f.sshScripts.some((s) => s.script.includes("down --remove")),
        false,
      );
    });

    it("later runs report the age and write nothing", async () => {
      const file = fleetDir(POD_FLEET);
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [
          gone({ membership: { state: "unauthorised", since: SINCE } }),
        ],
      });
      const r = await fleetSync({ fleetPath: file }, f.deps);
      assert.equal(r.items[0]!.outcome, "skipped-unauthorised");
      assert.ok(
        r.items[0]!.detail.includes(
          `unauthorised for 9 days (since ${FIRST_DAY})`,
        ),
      );
      assert.deepEqual(patches(f), []);
      assert.equal(
        f.sshScripts.some((s) => s.script.includes("down --remove")),
        false,
      );
    });

    it("the default closes: a pod unauthorised for a year is stopped again on every run, and still not removed", async () => {
      const file = fleetDir(POD_FLEET);
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [
          gone({
            membership: {
              state: "unauthorised",
              since: "2025-09-07T00:00:00Z",
            },
          }),
        ],
      });
      const r = await fleetSync({ fleetPath: file }, f.deps);
      assert.equal(r.items[0]!.outcome, "skipped-unauthorised");
      assert.ok(r.items[0]!.detail.includes("unauthorised for 374 days"));
      assert.ok(r.items[0]!.detail.includes("pod closed"));
      assert.equal(
        f.sshScripts.filter((s) => s.script.includes("pod-closed=")).length,
        1,
      );
      assert.equal(
        f.sshScripts.some((s) => s.script.includes("down --remove")),
        false,
      );
    });

    it("`sync.offboard: report` only says so: nothing is stopped", async () => {
      const file = fleetDir(`${POD_FLEET}sync:\n  offboard: report\n`);
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [gone()],
      });
      const r = await fleetSync({ fleetPath: file }, f.deps);
      assert.equal(r.items[0]!.outcome, "skipped-unauthorised");
      assert.ok(!r.items[0]!.detail.includes("closed"));
      assert.equal(
        f.sshScripts.some((s) => s.script.includes("pod-closed=")),
        false,
      );
    });

    it("a pod that cannot be closed is a failed row, never a quiet one", async () => {
      const file = fleetDir(POD_FLEET);
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [gone()],
      });
      const run = f.deps.ssh.run.bind(f.deps.ssh);
      f.deps.ssh.run = async (...a: Parameters<typeof run>) => {
        if (a[1].includes("pod-closed=")) throw new Error("ssh: refused");
        return run(...a);
      };
      await assert.rejects(
        fleetSync({ fleetPath: file }, f.deps),
        FleetSyncError,
      );
    });

    it("`sync.offboard: teardown` removes the pod once `offboardAfterDays` have passed, and not before", async () => {
      const opt = (days: number) =>
        fleetDir(
          `${POD_FLEET}sync:\n  offboard: teardown\n  offboardAfterDays: ${days}\n`,
        );
      const early = await containerFake({
        github: POD_GITHUB,
        hostContainers: [
          gone({ membership: { state: "unauthorised", since: SINCE } }),
        ],
      });
      const e = await fleetSync({ fleetPath: opt(14) }, early.deps);
      assert.equal(e.items[0]!.outcome, "skipped-unauthorised");
      assert.ok(e.items[0]!.detail.includes("torn down after 14 days"));
      assert.equal(
        early.sshScripts.some((s) => s.script.includes("down --remove")),
        false,
      );

      const due = await containerFake({
        github: POD_GITHUB,
        hostContainers: [
          gone({ membership: { state: "unauthorised", since: SINCE } }),
        ],
        hostRecords: {
          "dev-zed": gone({
            membership: { state: "unauthorised", since: SINCE },
          }),
        },
      });
      const d = await fleetSync({ fleetPath: opt(7) }, due.deps);
      assert.deepEqual(
        d.items.map((i) => [i.project, i.outcome]),
        [["dev-zed", "torn-down"]],
      );
      assert.ok(
        d.items[0]!.detail.includes(
          "unauthorised for 9 day(s) (sync.offboardAfterDays: 7)",
        ),
      );
      assert.equal(
        due.sshScripts.some((s) => s.script.includes("down --remove")),
        true,
      );
      // The record goes last, and the pod is never rebuilt.
      assert.ok(lastPodScript(due).script.includes("pod-removed=1"));
      assert.equal(
        due.sshScripts.some((s) => s.script.includes("pod-selected=")),
        false,
      );
    });

    it("a transient GitHub failure is never a verdict: the row fails and nothing is recorded", async () => {
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [gone()],
        orgMemberStatus: 500,
        orgMemberStatuses: {},
      });
      // zed is on no `users` list and the org check is a 5xx: not a definitive denial.
      const text = POD_FLEET.replaceAll(
        "users: [alice, bob, carol]",
        "org: acme",
      );
      await assert.rejects(fleetSync({ fleetPath: fleetDir(text) }, f.deps), {
        message: /failed/,
      });
      assert.deepEqual(patches(f), []);
    });

    it("a person allowed again drops the state: the provision's record carries no `membership`", async () => {
      const file = fleetDir(POD_FLEET);
      const back = {
        ...(podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
          { slug: "acme/api", service: "api", sshPort: 2202 },
        ]) as object),
        membership: { state: "unauthorised", since: SINCE },
      };
      const f = await containerFake({
        github: POD_GITHUB,
        hostContainers: [back],
        frontDoor: 2201,
      });
      const r = await fleetSync({ fleetPath: file }, f.deps);
      assert.equal(r.items[0]!.outcome, "converged");
      const script = f.sshScripts.find((s) =>
        s.script.includes("pod-selected="),
      )!.script;
      assert.ok(
        !(
          "membership" in
          JSON.parse(
            heredocFile(
              script,
              "/opt/factory/containers/dev-alice/container.json.tmp",
            ),
          )
        ),
      );
    });
  });

  it("a teardown the discovery saw half done, when the developer has since provisioned again, is left alone: nothing stopped, no name or device removed", async () => {
    const file = fleetDir(POD_FLEET);
    const seen = {
      ...(podRecordOf("alice", [
        { slug: "acme/web", service: "web", sshPort: 2201 },
      ]) as { pod: { tailscaleDeviceId?: string } }),
      phase: "tearing-down",
    };
    seen.pod.tailscaleDeviceId = "d-old";
    // What the host holds under the flock when the sync gets to the pod: a running pod, provisioned again.
    const now = podRecordOf("alice", [
      { slug: "acme/web", service: "web", sshPort: 2201 },
    ]) as { pod: { tailscaleDeviceId?: string } };
    now.pod.tailscaleDeviceId = "d-new";
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [seen],
      hostRecord: now,
      devices: [{ id: "d-new", name: "dev-alice.tail.ts.net", online: true }],
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [["dev-alice", "gone"]],
    );
    // No DNS record and no device of the live pod is removed.
    assert.deepEqual(
      f.calls.filter((c) => c.method === "DELETE"),
      [],
    );
  });

  it("a half-removed pod whose record holds the device id but no hostname still loses its device, by id, before the record goes", async () => {
    const file = fleetDir(POD_FLEET);
    const al = {
      ...(podRecordOf("al", [
        { slug: "acme/web", service: "web", sshPort: 2201 },
      ]) as { pod: Record<string, unknown> }),
      phase: "tearing-down",
    };
    delete al.pod.tailscaleHostname;
    al.pod.tailscaleDeviceId = "d1";
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [al],
      hostRecords: { "dev-al": al },
      devices: [{ id: "d1", name: "dev-al.tail.ts.net", online: true }],
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [["dev-al", "torn-down"]],
    );
    assert.deepEqual(
      f.calls
        .filter((c) => c.method === "DELETE" && c.url.includes("/device/"))
        .map((c) => c.url.split("/").pop()),
      ["d1"],
    );
  });

  it("a device that is already gone (404 on its delete) does not keep a half-removed pod's record forever", async () => {
    const file = fleetDir(POD_FLEET);
    const al = {
      ...(podRecordOf("al", [
        { slug: "acme/web", service: "web", sshPort: 2201 },
      ]) as { pod: Record<string, unknown> }),
      phase: "tearing-down",
    };
    al.pod.tailscaleDeviceId = "d1";
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [al],
      hostRecords: { "dev-al": al },
      devices: [{ id: "d1", name: "dev-al.tail.ts.net", online: true }],
      deleteDeviceStatuses: { d1: 404 },
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [["dev-al", "torn-down"]],
    );
  });

  it("finishing a half-removed pod of login `al` removes al's device by id and spares the pod of `al-2`", async () => {
    const file = fleetDir(POD_FLEET);
    const al = {
      ...(podRecordOf("al", [
        { slug: "acme/web", service: "web", sshPort: 2201 },
      ]) as { pod: object }),
      phase: "tearing-down",
    };
    (al.pod as { tailscaleDeviceId?: string }).tailscaleDeviceId = "d1";
    const al2 = podRecordOf("al-2", [
      { slug: "acme/web", service: "web", sshPort: 2201 },
    ]) as { pod: { tailscaleDeviceId?: string } };
    al2.pod.tailscaleDeviceId = "d2";
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [al, al2],
      hostRecords: { "dev-al": al, "dev-al-2": al2 },
      devices: [
        { id: "d1", name: "dev-al.tail.ts.net", online: true },
        { id: "d2", name: "dev-al-2.tail.ts.net", online: true },
      ],
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.project, i.outcome]),
      [
        ["dev-al", "torn-down"],
        ["dev-al-2", "skipped-unauthorised"],
      ],
    );
    assert.deepEqual(
      f.calls
        .filter((c) => c.method === "DELETE" && c.url.includes("/device/"))
        .map((c) => c.url.split("/").pop()),
      ["d1"],
    );
  });
});

describe("fleet sync on a fleet of several hosts", () => {
  const MULTI = POD_FLEET.replace(
    "host: ./hosts/acme-hel1.yml\n",
    `hosts:
  eu: ./hosts/acme-hel1.yml
  us: ./hosts/acme-hel1.yml
place:
  - host: eu
    users: [alice]
  - host: us
`,
  );

  it("each host is its own run: a pod stays where the fleet places its owner, the other host's pods are `misplaced` and left alone", async () => {
    const file = fleetDir(MULTI);
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
        podRecordOf("bob", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
      ],
      frontDoor: 2201,
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.equal(r.hosts?.length, 2);
    assert.deepEqual(
      r.items.map((i) => [i.host, i.user, i.outcome]),
      [
        ["eu", "alice", "converged"],
        ["eu", "bob", "misplaced"],
        ["us", "alice", "misplaced"],
        ["us", "bob", "converged"],
      ],
    );
    const bobOnEu = r.items.find((i) => i.host === "eu" && i.user === "bob")!;
    assert.ok(
      bobOnEu.detail.includes("places bob on another host"),
      bobOnEu.detail,
    );
    assert.ok(bobOnEu.detail.includes("teardown"), bobOnEu.detail);
  });

  it("a host that cannot be synced is a failed row for that host and the other host still converges", async () => {
    const file = fleetDir(
      MULTI.replace("us: ./hosts/acme-hel1.yml", "us: ./hosts/missing.yml"),
    );
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
      ],
      frontDoor: 2201,
    });
    let error: unknown;
    try {
      await fleetSync({ fleetPath: file }, f.deps);
    } catch (e) {
      error = e;
    }
    assert.ok(error instanceof FleetSyncError);
    const result = (error as FleetSyncError).result;
    assert.deepEqual(
      result.items.map((i) => [i.host, i.user, i.outcome]),
      [
        ["eu", "alice", "converged"],
        ["us", "", "failed"],
      ],
    );
  });

  it("`--host` runs the host asked for even when another host's spec cannot be read", async () => {
    const file = fleetDir(
      MULTI.replace("us: ./hosts/acme-hel1.yml", "us: ./hosts/missing.yml"),
    );
    const dir = path.dirname(file);
    const spec = loadHostSpec(path.join(dir, "hosts", "acme-hel1.yml"), dir);
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
      ],
      frontDoor: 2201,
    });
    const r = await fleetSync(
      { fleetPath: file, hostSpec: { spec, source: "test" } },
      f.deps,
    );
    assert.deepEqual(
      r.items.map((i) => [i.host, i.user, i.outcome]),
      [["eu", "alice", "converged"]],
    );
  });

  it("a verb for a person is run on the host the fleet places them on: another host named on the command line is refused before anything is opened", async () => {
    const file = fleetDir(
      MULTI.replace("us: ./hosts/acme-hel1.yml", "us: ./hosts/acme-fsn.yml"),
    );
    const dir = path.dirname(file);
    fs.writeFileSync(
      path.join(dir, "hosts", "acme-fsn.yml"),
      fs
        .readFileSync(path.join(dir, "hosts", "acme-hel1.yml"), "utf8")
        .replace("id: acme-hel1", "id: acme-fsn"),
    );
    const f = await containerFake({ github: POD_GITHUB });
    const base = {
      env: {},
      root: "/nonexistent",
      manifestPath: file,
      resolvers: {
        fetchText: async (url: string, headers: Record<string, string>) => {
          const r = await f.deps.fetch(url, { headers });
          if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
          return r.text();
        },
      },
    };
    const wrong = await loadContainerInput({
      ...base,
      user: "alice",
      host: path.join(dir, "hosts", "acme-fsn.yml"),
    });
    assert.equal(wrong.ok, false);
    if (!wrong.ok) {
      assert.ok(
        wrong.errors[0]?.includes(
          "places alice on host `eu` (acme-hel1), not on `acme-fsn`",
        ),
      );
      assert.ok(wrong.errors[0]?.includes("teardown"));
    }
    const right = await loadContainerInput({
      ...base,
      user: "alice",
      host: path.join(dir, "hosts", "acme-hel1.yml"),
    });
    assert.equal(right.ok, true);
    // Without --host the placement chooses: carol is the default, on `us`.
    const chosen = await loadContainerInput({ ...base, user: "carol" });
    assert.equal(chosen.ok, true);
    if (chosen.ok) assert.equal(chosen.input.spec.id, "acme-fsn");
    // A person no rule names is refused naming the fix.
    const text = fs
      .readFileSync(file, "utf8")
      .replace("  - host: us\n", "  - host: us\n    users: [dave]\n");
    fs.writeFileSync(file, text);
    const nobody = await loadContainerInput({ ...base, user: "carol" });
    assert.equal(nobody.ok, false);
    if (!nobody.ok)
      assert.ok(nobody.errors[0]?.includes("no `place` rule names carol"));
  });
});

describe("`place` by team: the membership is read before any host is opened", () => {
  const TEAM_FLEET = POD_FLEET.replace(
    "host: ./hosts/acme-hel1.yml\n",
    `hosts:
  eu: ./hosts/acme-hel1.yml
  us: ./hosts/acme-fsn.yml
place:
  - host: eu
    team: acme/platform
  - host: us
`,
  );

  /** The fake's fetch with GitHub's team-members list answered by `answer`; every host the engine opens is counted. */
  async function withTeams(answer: (team: string) => Response | string[]) {
    const f = await containerFake({
      github: POD_GITHUB,
      hostContainers: [
        podRecordOf("alice", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
        podRecordOf("bob", [
          { slug: "acme/web", service: "web", sshPort: 2201 },
        ]),
      ],
      frontDoor: 2201,
    });
    const opened: unknown[] = [];
    const openHost = f.deps.automation.open;
    f.deps.automation = {
      open: async (...a: Parameters<typeof openHost>) => {
        opened.push(a);
        return openHost(...a);
      },
    };
    const teamCalls: string[] = [];
    const inner = f.deps.fetch;
    f.deps.fetch = async (url, init) => {
      const m = /\/orgs\/([^/]+)\/teams\/([^/]+)\/members/.exec(url);
      if (!m) return inner(url, init);
      teamCalls.push(url);
      const r = answer(`${m[1]}/${m[2]}`);
      if (Array.isArray(r))
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(r.map((login) => ({ login }))),
        };
      return { ok: false, status: r.status, text: async () => "" };
    };
    return { f, opened, teamCalls };
  }

  function teamFleetDir(): string {
    const file = fleetDir(TEAM_FLEET);
    const dir = path.dirname(file);
    fs.writeFileSync(
      path.join(dir, "hosts", "acme-fsn.yml"),
      fs
        .readFileSync(path.join(dir, "hosts", "acme-hel1.yml"), "utf8")
        .replace("id: acme-hel1", "id: acme-fsn"),
    );
    return file;
  }

  const token = async () => "installation-token";

  it("a sync places a team's members on its host and everyone else on the default, reading the team once", async () => {
    // Both hosts are the fixture host: the fake opens one stack.
    const file = fleetDir(
      TEAM_FLEET.replace(
        "us: ./hosts/acme-fsn.yml",
        "us: ./hosts/acme-hel1.yml",
      ),
    );
    const { f, teamCalls, opened } = await withTeams(() => ["Alice"]);
    const r = await fleetSync({ fleetPath: file, teamOrgToken: token }, f.deps);
    assert.deepEqual(
      r.items.map((i) => [i.host, i.user, i.outcome]),
      [
        ["eu", "alice", "converged"],
        ["eu", "bob", "misplaced"],
        ["us", "alice", "misplaced"],
        ["us", "bob", "converged"],
      ],
    );
    assert.equal(teamCalls.length, 1);
    // The same fake does open hosts when the read succeeds, so the refusal test's empty list means something.
    assert.ok(opened.length > 0);
  });

  it("a team that cannot be read refuses the sync before any host is opened, naming the team and the App permission", async () => {
    const file = fleetDir(
      TEAM_FLEET.replace(
        "us: ./hosts/acme-fsn.yml",
        "us: ./hosts/acme-hel1.yml",
      ),
    );
    const { f, opened } = await withTeams(
      () => ({ status: 404 }) as unknown as Response,
    );
    await assert.rejects(
      fleetSync({ fleetPath: file, teamOrgToken: token }, f.deps),
      { message: /team `acme\/platform` could not be read.*"Members: read"/ },
    );
    assert.deepEqual(opened, []);
    assert.deepEqual(f.sshScripts, []);
  });

  it("a verb for a person is placed by the team read, and refused before anything is opened when the team cannot be read", async () => {
    const file = teamFleetDir();
    const base = (f: Awaited<ReturnType<typeof withTeams>>["f"]) => ({
      env: {},
      root: "/nonexistent",
      manifestPath: file,
      deps: f.deps,
      teamOrgToken: token,
      resolvers: {
        fetchText: async (url: string, headers: Record<string, string>) => {
          const r = await f.deps.fetch(url, { headers });
          if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
          return r.text();
        },
      },
    });
    const ok = await withTeams(() => ["alice"]);
    const alice = await loadContainerInput({ ...base(ok.f), user: "alice" });
    assert.equal(alice.ok, true);
    if (alice.ok) assert.equal(alice.input.spec.id, "acme-hel1");
    const carol = await loadContainerInput({ ...base(ok.f), user: "carol" });
    assert.equal(carol.ok, true);
    if (carol.ok) assert.equal(carol.input.spec.id, "acme-fsn");

    const down = await withTeams(
      () => ({ status: 403 }) as unknown as Response,
    );
    const refused = await loadContainerInput({
      ...base(down.f),
      user: "alice",
    });
    assert.equal(refused.ok, false);
    if (!refused.ok)
      assert.match(
        refused.errors[0]!,
        /team `acme\/platform` could not be read.*"Members: read"/,
      );
    assert.deepEqual(down.opened, []);

    const noAccess = await loadContainerInput({
      ...base(ok.f),
      deps: undefined,
      user: "alice",
    });
    assert.equal(noAccess.ok, false);
    if (!noAccess.ok) assert.ok(noAccess.errors[0]?.includes("names a team"));
  });
});
