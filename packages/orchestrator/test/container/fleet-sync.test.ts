import { spawnSync } from "node:child_process";
import { SIGNED_DIGEST } from "../helpers/signed-images.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  discoverScript,
  fleetSync,
  FleetSyncError,
  parseDiscovery,
} from "../../src/container/fleet-sync.js";
import { loadContainerInput } from "../../src/container/input.js";
import { loadHostSpec } from "../../src/host/engine.js";
import { isPodInput, provision } from "../../src/container/lifecycle.js";
import { resolvedManifestText } from "../../src/schema/resolved.js";
import {
  containerFake,
  findScript,
  heredocFile,
  stripPodGuard,
  FIXTURES,
} from "./helpers.js";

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
    image: "ghcr.io/clankerlabs/factory-base:3",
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-sync-"));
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
    expect(script).toContain("container.json");
    expect(script).not.toContain("manifest.json");
    expect(script).not.toContain("FACTORY_USER=");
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
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      project: "dev-alice",
      user: "alice",
      repoUrl: "https://github.com/acme/web",
    });
    expect(out[0]!.record.source).toBe("fleet");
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
            await import("./helpers.js").then((h) =>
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
    expect(r.items.map((i) => [i.project, i.outcome, i.detail])).toEqual([
      ["dev-alice", "converged", SHA_WEB],
      ["dev-carol", "torn-down", "volumes removed"],
      ["dev-bob", "converged", SHA_API],
    ]);
    // alice's container was re-provisioned from acme/web AT SHA_WEB: the
    // record on the host says so, and the file was read at that sha.
    const script = findScript(f, "docker-compose.dev-alice.yml");
    const record = JSON.parse(
      heredocFile(script, "/opt/factory/containers/dev-alice/container.json"),
    );
    expect(record).toMatchObject({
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
    expect(
      f.calls.some(
        (c) =>
          c.url ===
          `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_WEB}`,
      ),
    ).toBe(true);
    // carol's departed container came down with -v (its own policy).
    const down = f.sshScripts.find((s) =>
      s.script.includes("down --remove-orphans -v"),
    );
    expect(down?.script).toContain("dev-carol");
    expect(r.summary).toContain(
      "| `dev-alice` | alice | acme/web | converged |",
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
    expect(r.items).toEqual([
      expect.objectContaining({
        project: "dev-mallory",
        user: "mallory",
        outcome: "skipped-unauthorised",
      }),
    ]);
    expect(
      f.sshScripts.some((s) => s.script.includes("down --remove-orphans")),
    ).toBe(false);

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
    await expect(fleetSync({ fleetPath: file }, g.deps)).rejects.toThrow(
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["legacy-thing", "skipped-unmanaged"],
      ["dev-bob", "skipped-unmanaged"],
    ]);
    expect(f.sshScripts.some((s) => s.script.includes("compose"))).toBe(false);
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
    await expect(fleetSync({ fleetPath: file }, f.deps)).rejects.toThrow(
      FleetSyncError,
    );
    try {
      await fleetSync({ fleetPath: file }, f.deps);
    } catch (e) {
      const items = (e as FleetSyncError).result.items;
      expect(items.map((i) => [i.project, i.outcome])).toEqual([
        ["dev-alice", "failed"],
        ["dev-bob", "converged"],
      ]);
      expect(items[0]!.detail).toContain(
        "no `.devcontainer/devcontainer.json` at ref `main`",
      );
    }
    expect(
      f.logs.some((l) => l.includes("::warning::fleet repo acme/web@")),
    ).toBe(true);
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
    expect(ok.ok).toBe(true);
    if (!ok.ok || isPodInput(ok.input)) return;
    expect(ok.input.fleet).toEqual({
      path: file,
      slug: "acme/web",
      url: "https://github.com/acme/web",
      ref: "main",
      sha: SHA_WEB,
      devcontainerPath: ".devcontainer/devcontainer.json",
      allow: { computed: true },
    });
    expect(ok.input.manifest.repo.name).toBe("web");
    expect(ok.input.spec.id).toBe("acme-hel1");
    const gh = f.calls.filter((c) =>
      c.url.startsWith("https://api.github.com/"),
    );
    expect(gh.map((c) => c.url)).toEqual([
      "https://api.github.com/repos/acme/web/commits/main",
      `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_WEB}`,
    ]);

    const missing = await loadContainerInput({
      ...base,
      manifestPath: file,
      user: "alice",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok)
      expect(missing.errors[0]).toContain(
        "name the entry to provision with --entry",
      );
    const unknown = await loadContainerInput({
      ...base,
      manifestPath: file,
      entry: "acme/nope",
      user: "alice",
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok)
      expect(unknown.errors[0]).toContain(
        "lists no entry for acme/nope (entries: acme/web, acme/api)",
      );
    const devcontainer = await loadContainerInput({
      ...base,
      manifestPath: path.join(
        __dirname,
        "..",
        "fixtures",
        "devcontainer",
        "minimal.json",
      ),
      entry: "acme/web",
      user: "alice",
    });
    expect(devcontainer.ok).toBe(false);
    if (!devcontainer.ok)
      expect(devcontainer.errors[0]).toContain(
        "is not a `version: 1` fleet file",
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
    expect(loaded.ok).toBe(true);
    if (!loaded.ok || isPodInput(loaded.input)) return;
    const r = await provision(loaded.input, f.deps);
    expect(r.env.file.find((e) => e.name === "SANDBOX_TEMPLATE")).toMatchObject(
      { source: "computed", value: "tpl-123" },
    );
    // The script ran from a scratch tree that mirrors the repo, not from the fleet's directory.
    const run = f.computedRuns.find((c) => c.script === "scripts/e2b.sh");
    expect(run?.cwd).toMatch(/factory-computed-/);
    expect(
      fs.readFileSync(path.join(run!.cwd, "scripts", "e2b.sh"), "utf8"),
    ).toContain("example-sandbox");
    const script = findScript(f, "docker-compose.dev-alice.yml");
    expect(script).toContain("one domain per developer");
    expect(script).toContain(`[ "$have" != 'https://github.com/acme/web' ]`);
    expect(
      heredocFile(script, "/opt/factory/containers/dev-alice/container.json"),
    ).toContain('"source": "fleet"');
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
  it("routes on the record's v: a v2 pod is CONVERGED (one provision at the fleet's shas: every member, the workspace, the selection); a v1 container is `needs-migration` and NO script touches it", async () => {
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
    expect(r.items.map((i) => [i.project, i.user, i.outcome])).toEqual([
      ["dev-alice", "alice", "converged"],
      ["dev-bob", "bob", "needs-migration"],
    ]);

    // alice: ONE pod provision — both members at the fleet's shas, the
    // workspace, the selection (pod.default; the record's `selected` is
    // still a member).
    const alice = r.items[0]!;
    expect(alice.repo).toBe("acme/web, acme/api");
    expect(alice.detail).toBe(
      `selected acme/web; members web@${SHA_WEB.slice(0, 7)}, api@${SHA_API.slice(0, 7)}`,
    );
    expect(alice.pod).toEqual({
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
    expect(provisions).toHaveLength(1);
    const script = provisions[0]!.script;
    expect(script).toContain("docker-compose.dev-alice.yml");
    const record = JSON.parse(
      heredocFile(
        script,
        "/opt/factory/containers/dev-alice/container.json.tmp",
      ),
    ) as {
      v: number;
      repos: { kind: string; slug: string; fleet: { sha: string } }[];
    };
    expect(record.v).toBe(2);
    expect(record.repos.map((m) => [m.kind, m.slug, m.fleet.sha])).toEqual([
      ["container", "acme/web", SHA_WEB],
      ["container", "acme/api", SHA_API],
      ["workspace", "acme/notes", SHA_NOTES],
    ]);
    // The files were read AT the fleet's shas; the workspace cost one call.
    for (const url of [
      `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_WEB}`,
      `https://api.github.com/repos/acme/api/contents/.devcontainer/devcontainer.json?ref=${SHA_API}`,
      "https://api.github.com/repos/acme/notes/commits/main",
    ])
      expect(f.calls.some((c) => c.url === url)).toBe(true);
    expect(
      f.calls.some((c) => c.url.includes("/repos/acme/notes/contents/")),
    ).toBe(false);

    // bob: a v1 record under a pod fleet is REPORTED, never touched — no
    // down, no up, no cp, no volume, nothing under his project at all.
    const bob = r.items[1]!;
    expect(bob.detail).toContain("v1 single container (acme/web)");
    expect(bob.detail).toContain("removes it manually");
    expect(scriptsFor(f, "dev-bob")).toEqual([]);

    // The summary: one pod row with the members column and the selection;
    // the workspace is a (workspace) line; the v1 row says needs-migration.
    expect(r.summary).toContain(
      "| Pod | Developer | Repo | Members | Selected | Outcome | Detail |",
    );
    expect(r.summary).toContain(
      `| \`dev-alice\` | alice | acme/web, acme/api | \`web:2201@${SHA_WEB.slice(0, 7)}\`<br>\`api:2202@${SHA_API.slice(0, 7)}\`<br>\`notes\` (workspace)@${SHA_NOTES.slice(0, 7)} | \`acme/web\` | converged |`,
    );
    expect(r.summary).toContain("| `dev-bob` | bob | ");
    expect(r.summary).toContain("| needs-migration |");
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["dev-alice", "converged"],
      ["dev-bob", "converged"],
    ]);
    for (const user of ["alice", "bob"]) {
      const script = findScript(f, `docker-compose.dev-${user}.yml`);
      const compose = heredocFile(
        script,
        `/opt/factory/containers/dev-${user}/docker-compose.dev-${user}.yml.tmp`,
      );
      // The added repo is a member of BOTH pods; the departed one is in neither.
      expect(compose).toMatch(/^ {2}api:$/m);
      expect(compose).toMatch(/^ {2}web:$/m);
      expect(compose).not.toMatch(/^ {2}(gone|stale):$/m);
      // UNATTENDED: pull, then up without recreating any running container.
      expect(script).toContain("up -d --no-recreate --remove-orphans");
      expect(script).not.toContain("--pull always");
      expect(script).not.toContain("--force-recreate");
      expect(script).not.toMatch(/down.*(-v|--volumes)/);
    }
    // alice's departed `gone` had opted out: its keys are removed by name
    // and its files go; bob's `stale` keeps every volume.
    const [aliceGone] = scriptsFor(f, "departed member gone");
    expect(aliceGone).toBeDefined();
    expect(aliceGone).toContain("flock -w 600 9");
    expect(aliceGone).toContain(
      "for k in repo-data postgres-data ssh-keys docker-data redis-data s3-data; do",
    );
    expect(aliceGone).toContain(`docker volume rm 'dev-alice_gone-'"$k"`);
    expect(aliceGone).toContain(
      "rm -rf '/opt/factory/containers/dev-alice/gone'",
    );
    expect(aliceGone).toContain(
      "rm -f '/opt/factory/containers/dev-alice/routes/gone.yml'",
    );
    expect(aliceGone).not.toMatch(/\bdown\b/);
    const [bobStale] = scriptsFor(f, "departed member stale");
    expect(bobStale).toBeDefined();
    // (the host-side sweep after it names no volume of a member that stays)
    expect(
      bobStale!.split("# members the pod no longer holds")[0],
    ).not.toContain("docker volume rm");
    expect(bobStale).toContain(
      "rm -rf '/opt/factory/containers/dev-bob/stale'",
    );
    // Nothing anywhere removes a KEPT member's volume.
    for (const s of f.sshScripts.map((s) => s.script)) {
      expect(s).not.toContain("dev-bob_stale-");
      expect(s).not.toContain("dev-alice_web-");
      expect(s).not.toContain("dev-bob_web-");
    }
    // gone's exclusive name was pruned from DNS; the apex stayed.
    const deleted = f.calls
      .filter((c) => c.method === "DELETE")
      .map((c) => c.url);
    expect(deleted).toEqual([
      "https://api.cloudflare.com/client/v4/zones/zone-1/dns_records/gone-rec",
    ]);
    // alice's selection was `gone`: the host fell back (pod.default) and the
    // sync says so — as a ::warning:: line and in the row.
    const alice = r.items[0]!;
    expect(alice.pod?.selected).toBe("acme/web");
    expect(alice.pod?.warnings).toEqual([
      "pod dev-alice: the selected member acme/gone is no longer in alice's pod — the host selected acme/web",
    ]);
    expect(alice.detail).toContain("departed acme/gone");
    expect(f.logs).toContain(
      "::warning::pod dev-alice: the selected member acme/gone is no longer in alice's pod — the host selected acme/web",
    );
    expect(r.items[1]!.pod?.warnings).toEqual([]);
    expect(r.summary).toContain("the host selected acme/web");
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
    expect(script.match(/flock -w 600 9/g)).toHaveLength(1);
    // The sha is recorded, never a reason to recreate (recreating would restart a
    // developer's container mid-session on every push to the tracked branch).
    expect(script).not.toContain("old_sha");
    expect(script).not.toContain("--force-recreate");
    expect(script).not.toContain("--pull always");
    expect(script).toContain(
      `docker compose -p 'dev-alice' -f '/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml' pull --quiet`,
    );
    expect(script).toContain(
      `docker compose -p 'dev-alice' -f '/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml' up -d --no-recreate --remove-orphans`,
    );
    // net and every member are probed against the image the pull left.
    expect(script).toContain(
      `image_moved 'dev-alice-net-1' 'ghcr.io/clankerlabs/factory-base:3@${SIGNED_DIGEST}' && stale_add 'net' image`,
    );
    expect(script).toContain(
      `image_moved 'dev-alice-web-1' 'ghcr.io/clankerlabs/factory-base:3@${SIGNED_DIGEST}' && stale_add 'web' image`,
    );

    // EXECUTED, not read: the gate (cmp, the container ids, the image ids)
    // under a stateful `docker` stub — `container inspect` answers from a
    // state dir the stub's own `compose up` fills; IMAGE_ID is what `image
    // inspect` answers (a moved float), containers always run `img-0`.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-gate-"));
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
    expect(first.ups).toEqual([
      `compose -p dev-alice -f ${root}/factory/containers/dev-alice/docker-compose.dev-alice.yml up -d --no-recreate --remove-orphans`,
    ]);
    expect(first.stale).toBeUndefined();
    const ids = first.ids;
    // 2. the same fleet again: identical staged bytes → nothing stale, the same containers.
    const again = run();
    expect(again.stale).toBeUndefined();
    expect(again.ids).toEqual(ids);
    // 3. web's sha moved in the LIVE record → NOT a change: nothing stale, nothing restarted.
    const rec = JSON.parse(fs.readFileSync(live, "utf8"));
    rec.repos.find((m: { service: string }) => m.service === "web").fleet.sha =
      "9".repeat(40);
    fs.writeFileSync(live, JSON.stringify(rec, null, 2) + "\n");
    const moved = run();
    expect(moved.stale).toBeUndefined();
    expect(moved.stdout).not.toContain("stale");
    expect(moved.ids).toEqual(ids);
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
    expect(changed.stale).toBe("web:files");
    expect(changed.stdout).toContain(
      "stale (not restarted — the developer's provision applies it): web:files",
    );
    expect(changed.ids).toEqual(ids);
    expect(fs.readFileSync(webManifest, "utf8")).not.toBe("{}\n");
    // 5. the pull moved the image every container runs (a release moved the
    //    float): every container is reported, none restarted; a member whose
    //    files changed too carries both reasons.
    fs.writeFileSync(webManifest, "{}\n");
    const release = run({ IMAGE_ID: "img-1" });
    expect(release.stale).toBe("web:files,image net:image api:image");
    expect(release.ids).toEqual(ids);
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
    expect(mounts.stale).toBe("net:compose web:compose api:compose");
    expect(mounts.ids).toEqual(ids);
    expect(fs.readFileSync(composeFile, "utf8")).not.toBe(
      "name: dev-alice\nservices: {}\n",
    );
    // 6. a member's container is gone (stopped and removed by hand): the plain
    //    up creates it — that is a start, not a restart of anything running.
    fs.rmSync(path.join(state, "c", "dev-alice-api-1"));
    const restarted = run();
    expect(restarted.stale).toBeUndefined();
    expect(restarted.ids.api).toBe("id-api\n");
    // 7. a workspace ADDED to the fleet (the live record lacks `notes`): no
    //    member is touched; clone_workspaces runs through ONE running member
    //    so the clone appears on the shared volume.
    const rec3 = JSON.parse(fs.readFileSync(live, "utf8"));
    rec3.repos = rec3.repos.filter(
      (m: { kind: string }) => m.kind !== "workspace",
    );
    fs.writeFileSync(live, JSON.stringify(rec3, null, 2) + "\n");
    const added = run();
    expect(added.stale).toBeUndefined();
    expect(added.stdout).toContain(
      "workspace set changed: the clones are synced after up",
    );
    expect(added.stdout).toContain(
      "workspaces: synced through dev-alice-web-1",
    );
    const argv = fs.readFileSync(path.join(state, "argv.log"), "utf8");
    expect(
      argv.split("\n").filter((l) => l.includes("clone_workspaces")),
    ).toEqual([
      `exec dev-alice-web-1 bash -c FACTORY_ENTRYPOINT_SOURCED=1 . ${root}/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_git_credentials; clone_workspaces; setup_workspaces_root`,
    ]);
    // (the path is the test's rewrite of /opt/factory; the real exec sources /opt/factory/entrypoint.sh inside the member)
    expect(script).toContain(
      "bash -c 'FACTORY_ENTRYPOINT_SOURCED=1 . /opt/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_git_credentials; clone_workspaces; setup_workspaces_root'",
    );
    // 8. unchanged again: no sync, nothing stale.
    const settled = run();
    expect(settled.stale).toBeUndefined();
    expect(settled.stdout).not.toContain("workspace set changed");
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
    expect(row.outcome).toBe("stale");
    expect(row.detail).toContain(
      "pod dev-alice: not restarted — web (files, image), net (image); alice's own `provision` applies it",
    );
    expect(row.pod?.warnings).toEqual([
      "pod dev-alice: not restarted — web (files, image), net (image); alice's own `provision` applies it",
    ]);
    expect(f.logs).toContain(
      "::warning::pod dev-alice: not restarted — web (files, image), net (image); alice's own `provision` applies it",
    );
    expect(r.summary).toContain("| stale |");
    // fleet-sync's provision script is the UNATTENDED one (lifecycle.test.ts pins a developer's own as the attended one).
    expect(
      f.sshScripts.some(
        (s) =>
          s.script.includes("pod-selected=") &&
          s.script.includes("--no-recreate"),
      ),
    ).toBe(true);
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
    await expect(fleetSync({ fleetPath: file }, f.deps)).rejects.toThrow(
      FleetSyncError,
    );
    expect(
      f.logs.some((l) =>
        /^::warning::fleet repo acme\/notes@: fleet repo `acme\/notes`: cannot resolve ref `gone`/.test(
          l,
        ),
      ),
    ).toBe(true);
    expect(f.sshScripts.some((s) => s.script.includes("docker compose"))).toBe(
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
    await expect(
      fleetSync({ fleetPath: file }, transient.deps),
    ).rejects.toThrow(FleetSyncError);
    try {
      await fleetSync({ fleetPath: file }, transient.deps);
    } catch (e) {
      const items = (e as FleetSyncError).result.items;
      expect(items.map((i) => [i.project, i.outcome])).toEqual([
        ["dev-alice", "failed"],
      ]);
      expect(items[0]!.detail).toMatch(
        /alice is not a member of the acme org \(HTTP 503\)/,
      );
      // The row still shows the pod AS RECORDED.
      expect(items[0]!.pod?.members.map((m) => m.slug)).toEqual([
        "acme/web",
        "acme/api",
      ]);
    }
    expect(
      transient.sshScripts.some((s) => s.script.includes("docker compose")),
    ).toBe(false);
    expect(scriptsFor(transient, "dev-alice")).toEqual([]);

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
      await expect(fleetSync({ fleetPath: file }, g.deps)).rejects.toThrow(
        FleetSyncError,
      );
      expect(
        g.sshScripts.some((s) => s.script.includes("docker compose")),
      ).toBe(false);
      expect(
        g.sshScripts.some((s) => s.script.includes("--remove-orphans")),
      ).toBe(false);
      expect(
        g.sshScripts.some((s) => s.script.includes("departed member")),
      ).toBe(false);
      expect(g.calls.some((c) => c.method === "DELETE")).toBe(false);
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
    expect(r.items).toEqual([
      expect.objectContaining({
        project: "dev-mallory",
        user: "mallory",
        outcome: "skipped-unauthorised",
      }),
    ]);
    expect(r.items[0]!.detail).toContain(
      "mallory is not authorised for any repo in",
    );
    // The only things written are the record of WHEN it was first seen and the close
    // (every container stopped, nothing removed).
    expect(
      scriptsFor(none, "dev-mallory").filter(
        (s) =>
          !s.includes("pod-record-patched=1") && !s.includes("pod-closed="),
      ),
    ).toEqual([]);
    expect(
      scriptsFor(none, "dev-mallory").some(
        (s) => s.includes("pod-closed=") && / stop\n/.test(s),
      ),
    ).toBe(true);
    expect(
      none.sshScripts.some((s) => s.script.includes("down --remove-orphans")),
    ).toBe(false);
    expect(none.calls.some((c) => c.method === "DELETE")).toBe(false);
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["dev-alice", "torn-down"],
    ]);
    expect(r.items[0]!.detail).toContain("no enabled container entry");
    const down = f.sshScripts.find((s) =>
      s.script.includes("down --remove-orphans"),
    );
    expect(down?.script).toContain("docker-compose.dev-alice.yml");
    expect(down?.script).not.toMatch(/-v\b|--volumes/);
    expect(down?.script).toContain("teardown.preserveVolumes == false");
    expect(f.sshScripts.some((s) => s.script.includes("pod-selected="))).toBe(
      false,
    );
    const deleted = f.calls
      .filter((c) => c.method === "DELETE")
      .map((c) => c.url);
    expect(deleted).toEqual([
      "https://api.cloudflare.com/client/v4/zones/zone-1/dns_records/apex",
      "https://api.tailscale.com/api/v2/device/d-alice",
    ]);
    expect(r.summary).toContain("| torn-down |");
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
    expect(r.items).toEqual([
      {
        project: "dev-alice",
        user: "alice",
        repo: "acme/web",
        outcome: "converged",
        detail: SHA_WEB,
      },
    ]);
    expect(r.summary).toBe(
      `## Fleet sync — acme-hel1\n\nFleet: \`${file}\`\n\n| Container | Developer | Repo | Outcome | Detail |\n|---|---|---|---|---|\n| \`dev-alice\` | alice | acme/web | converged | ${SHA_WEB} |\n`,
    );
    expect(f.sshScripts.some((s) => s.script.includes("pod-selected="))).toBe(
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
      expect(r.items.map((i) => i.project)).toEqual(
        users.map((u) => `dev-${u}`),
      );
      expect(new Set(r.items.map((i) => i.outcome))).toEqual(
        new Set(["converged"]),
      );
      expect(peak()).toBeGreaterThan(1);
      expect(peak()).toBeLessThanOrEqual(4);
      expect(r.items.every((i) => i.seconds !== undefined)).toBe(true);
      expect(r.summary).toMatch(/\| Detail \| Time \|/);
    });

    it("`sync.concurrency: 1` is the old one-at-a-time loop, and the bound is the fleet's to set", async () => {
      const one = await counted("sync:\n  concurrency: 1\n");
      await fleetSync({ fleetPath: one.file }, one.f.deps);
      expect(one.peak()).toBe(1);
      const eight = await counted("sync:\n  concurrency: 8\n");
      await fleetSync({ fleetPath: eight.file }, eight.f.deps);
      expect(eight.peak()).toBeGreaterThan(4);
      expect(eight.peak()).toBeLessThanOrEqual(8);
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
    expect(r.items[0]!.diskMib).toBe(3072);
    expect(r.summary).toContain("Disk: 83 GiB free");
    expect(r.summary).toMatch(/\| Time \| Disk \|/);
    expect(r.summary).toContain("| 3 GiB |");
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
    expect(r.items[0]!.outcome).toBe("converged");
    expect(r.items[0]!.diskMib).toBeUndefined();
    expect(r.summary).not.toContain("Disk:");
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
      expect(never.all.join("\n")).not.toMatch(/systemctl/);
      const before = await withSleep(POD_FLEET, { installed: true });
      const removal = before.all.filter((s) => s.includes("sleep-removed=1"));
      expect(removal).toHaveLength(1);
      // After the converge: nothing is left asleep, and nothing is left behind.
      expect(removal[0]).toContain("pod-sleep.sh' off");
    });

    it("installs it after the converge and puts what the host knows in the summary", async () => {
      const r = await withSleep(SLEEP, {
        answer: `sleep-install=ok\n${JSON.stringify({ pod: "dev-alice", user: "alice", state: "awake", now: 2, last: 1, why: "ssh", since: 0, keep: 0, log: [] })}\n`,
      });
      expect(r.result.items[0]!.outcome).toBe("converged");
      expect(r.result.summary).toContain("Sleep: on, after 60 minutes");
      expect(r.result.summary).toContain("dev-alice (alice): awake");
    });

    it("says so, and does not fail, on a host that cannot run it", async () => {
      const r = await withSleep(SLEEP, {
        answer: "sleep-install=unsupported\n",
      });
      expect(r.result.items[0]!.outcome).toBe("converged");
      expect(r.result.summary).toContain("Sleep: not in effect on this host");
    });

    it("leaves a sleeping pod asleep: nothing of it is written or started", async () => {
      const r = await withSleep(SLEEP, { installed: true, asleep: true });
      expect(r.result.items[0]!.outcome).toBe("asleep");
      expect(r.all.join("\n")).not.toMatch(/ up -d /);
    });

    it("still closes a sleeping pod whose owner is no longer allowed", async () => {
      const r = await withSleep(
        SLEEP,
        { installed: true, asleep: true },
        "mallory",
      );
      expect(r.result.items[0]!.outcome).toBe("skipped-unauthorised");
      const close = r.all.find((s) => s.includes("pod-closed="))!;
      expect(close.indexOf("release 'dev-mallory'")).toBeGreaterThan(-1);
      expect(close.indexOf("release 'dev-mallory'")).toBeLessThan(
        close.indexOf(" stop\n"),
      );
    });

    it("refuses to stop a server that is billed all the same", async () => {
      await expect(withSleep(`${SLEEP}    stopServer: true\n`)).rejects.toThrow(
        /would not end its bill/,
      );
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
      expect(r.idleScripts).toHaveLength(1);
      // 7 days, in minutes, for the `find`; the pod's own project is the one asked about.
      expect(r.idleScripts[0]).toContain("mins=10080");
      expect(r.idleScripts[0]).toContain("dev-alice");
      expect(r.result.items[0]!.idleDays).toBe(7);
      expect(r.result.items[0]!.outcome).toBe("converged");
      expect(r.result.summary).toContain(
        "idle: no file written for 7 days (sync.idleReportDays; reported only, the pod keeps running)",
      );
      // Reported only: nothing the sync ran after the report stops, closes or removes a container.
      const after = r.all.slice(r.all.indexOf(r.idleScripts[0]!) + 1);
      expect(after.join("\n")).not.toMatch(/docker (stop|rm|kill|compose)/);
    });

    it("a pod that was active is not mentioned", async () => {
      const r = await withIdle(
        `${POD_FLEET}sync:\n  idleReportDays: 7\n`,
        "idle-done=1\n",
      );
      expect(r.result.items[0]!.idleDays).toBeUndefined();
      expect(r.result.summary).not.toContain("idle:");
    });

    it("without the key nothing is asked: developer pods keep no clock", async () => {
      const r = await withIdle(POD_FLEET, "idle-pod=dev-alice\n");
      expect(r.idleScripts).toEqual([]);
      expect(r.result.summary).not.toContain("idle:");
    });

    it("a host that cannot answer is a warning and no note, never a failed sync", async () => {
      const r = await withIdle(
        `${POD_FLEET}sync:\n  idleReportDays: 1\n`,
        new Error("ssh: dropped"),
      );
      expect(r.result.items[0]!.outcome).toBe("converged");
      expect(r.result.summary).not.toContain("idle:");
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["dev-alice", "gone"],
    ]);
    expect(r.items[0]!.detail).toContain("is gone");
    expect(f.sshScripts.some((s) => s.script.includes("pod-selected="))).toBe(
      false,
    );
    expect(f.sshScripts.some((s) => s.script.includes("down --remove"))).toBe(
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
    expect(r.items.map((i) => i.outcome)).toEqual(["gone"]);
    expect(
      f.sshScripts.filter((s) => s.script.includes("pod-selected=")),
    ).toHaveLength(1);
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["dev-alice", "torn-down"],
    ]);
    expect(f.sshScripts.some((s) => s.script.includes("pod-selected="))).toBe(
      false,
    );
    // The record goes last.
    expect(lastPodScript(f).script).toContain("tearing-down");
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
    expect(r.items[0]!.outcome).toBe("converged");
    expect(r.items[0]!.detail).not.toContain("departed");
    expect(
      f.sshScripts.some((s) => s.script.includes("# departed member")),
    ).toBe(false);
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
      expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
        ["dev-zed", "skipped-unauthorised"],
      ]);
      expect(r.items[0]!.detail).toContain(
        `unauthorised since ${TODAY} (first seen in this run)`,
      );
      expect(patches(f)).toHaveLength(1);
      expect(patches(f)[0]!.script).toContain(
        `'{"membership":{"state":"unauthorised","since":"${TODAY}T00:00:00.000Z"}}'`,
      );
      // The pod is CLOSED the first time it is seen unauthorised: stopped, nothing removed.
      const closes = f.sshScripts.filter((s) =>
        s.script.includes("pod-closed="),
      );
      expect(closes).toHaveLength(1);
      expect(closes[0]!.script).toMatch(/docker compose -p 'dev-zed'.* stop\n/);
      expect(closes[0]!.script).not.toMatch(/down|rm -|volume/);
      expect(r.items[0]!.detail).toContain("pod closed");
      // Nothing else touched the pod.
      expect(f.sshScripts.some((s) => s.script.includes("pod-selected="))).toBe(
        false,
      );
      expect(f.sshScripts.some((s) => s.script.includes("down --remove"))).toBe(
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
      expect(r.items[0]!.outcome).toBe("skipped-unauthorised");
      expect(r.items[0]!.detail).toContain(
        `unauthorised for 9 days (since ${FIRST_DAY})`,
      );
      expect(patches(f)).toEqual([]);
      expect(f.sshScripts.some((s) => s.script.includes("down --remove"))).toBe(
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
      expect(r.items[0]!.outcome).toBe("skipped-unauthorised");
      expect(r.items[0]!.detail).toContain("unauthorised for 374 days");
      expect(r.items[0]!.detail).toContain("pod closed");
      expect(
        f.sshScripts.filter((s) => s.script.includes("pod-closed=")),
      ).toHaveLength(1);
      expect(f.sshScripts.some((s) => s.script.includes("down --remove"))).toBe(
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
      expect(r.items[0]!.outcome).toBe("skipped-unauthorised");
      expect(r.items[0]!.detail).not.toContain("closed");
      expect(f.sshScripts.some((s) => s.script.includes("pod-closed="))).toBe(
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
      await expect(fleetSync({ fleetPath: file }, f.deps)).rejects.toThrow(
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
      expect(e.items[0]!.outcome).toBe("skipped-unauthorised");
      expect(e.items[0]!.detail).toContain("torn down after 14 days");
      expect(
        early.sshScripts.some((s) => s.script.includes("down --remove")),
      ).toBe(false);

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
      expect(d.items.map((i) => [i.project, i.outcome])).toEqual([
        ["dev-zed", "torn-down"],
      ]);
      expect(d.items[0]!.detail).toContain(
        "unauthorised for 9 day(s) (sync.offboardAfterDays: 7)",
      );
      expect(
        due.sshScripts.some((s) => s.script.includes("down --remove")),
      ).toBe(true);
      // The record goes last, and the pod is never rebuilt.
      expect(lastPodScript(due).script).toContain("pod-removed=1");
      expect(
        due.sshScripts.some((s) => s.script.includes("pod-selected=")),
      ).toBe(false);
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
      await expect(
        fleetSync({ fleetPath: fleetDir(text) }, f.deps),
      ).rejects.toThrow(/failed/);
      expect(patches(f)).toEqual([]);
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
      expect(r.items[0]!.outcome).toBe("converged");
      const script = f.sshScripts.find((s) =>
        s.script.includes("pod-selected="),
      )!.script;
      expect(
        JSON.parse(
          heredocFile(
            script,
            "/opt/factory/containers/dev-alice/container.json.tmp",
          ),
        ),
      ).not.toHaveProperty("membership");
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["dev-alice", "gone"],
    ]);
    // No DNS record and no device of the live pod is removed.
    expect(f.calls.filter((c) => c.method === "DELETE")).toEqual([]);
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["dev-al", "torn-down"],
    ]);
    expect(
      f.calls
        .filter((c) => c.method === "DELETE" && c.url.includes("/device/"))
        .map((c) => c.url.split("/").pop()),
    ).toEqual(["d1"]);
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["dev-al", "torn-down"],
    ]);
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
    expect(r.items.map((i) => [i.project, i.outcome])).toEqual([
      ["dev-al", "torn-down"],
      ["dev-al-2", "skipped-unauthorised"],
    ]);
    expect(
      f.calls
        .filter((c) => c.method === "DELETE" && c.url.includes("/device/"))
        .map((c) => c.url.split("/").pop()),
    ).toEqual(["d1"]);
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
    expect(r.hosts).toHaveLength(2);
    expect(r.items.map((i) => [i.host, i.user, i.outcome])).toEqual([
      ["eu", "alice", "converged"],
      ["eu", "bob", "misplaced"],
      ["us", "alice", "misplaced"],
      ["us", "bob", "converged"],
    ]);
    const bobOnEu = r.items.find((i) => i.host === "eu" && i.user === "bob")!;
    expect(bobOnEu.detail).toContain("places bob on another host");
    expect(bobOnEu.detail).toContain("teardown");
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
    expect(error).toBeInstanceOf(FleetSyncError);
    const result = (error as FleetSyncError).result;
    expect(result.items.map((i) => [i.host, i.user, i.outcome])).toEqual([
      ["eu", "alice", "converged"],
      ["us", "", "failed"],
    ]);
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
    expect(r.items.map((i) => [i.host, i.user, i.outcome])).toEqual([
      ["eu", "alice", "converged"],
    ]);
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
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.errors[0]).toContain(
        "places alice on host `eu` (acme-hel1), not on `acme-fsn`",
      );
      expect(wrong.errors[0]).toContain("teardown");
    }
    const right = await loadContainerInput({
      ...base,
      user: "alice",
      host: path.join(dir, "hosts", "acme-hel1.yml"),
    });
    expect(right.ok).toBe(true);
    // Without --host the placement chooses: carol is the default, on `us`.
    const chosen = await loadContainerInput({ ...base, user: "carol" });
    expect(chosen.ok).toBe(true);
    if (chosen.ok) expect(chosen.input.spec.id).toBe("acme-fsn");
    // A person no rule names is refused naming the fix.
    const text = fs
      .readFileSync(file, "utf8")
      .replace("  - host: us\n", "  - host: us\n    users: [dave]\n");
    fs.writeFileSync(file, text);
    const nobody = await loadContainerInput({ ...base, user: "carol" });
    expect(nobody.ok).toBe(false);
    if (!nobody.ok)
      expect(nobody.errors[0]).toContain("no `place` rule names carol");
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
    expect(r.items.map((i) => [i.host, i.user, i.outcome])).toEqual([
      ["eu", "alice", "converged"],
      ["eu", "bob", "misplaced"],
      ["us", "alice", "misplaced"],
      ["us", "bob", "converged"],
    ]);
    expect(teamCalls).toHaveLength(1);
    // The same fake does open hosts when the read succeeds, so the refusal test's empty list means something.
    expect(opened.length).toBeGreaterThan(0);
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
    await expect(
      fleetSync({ fleetPath: file, teamOrgToken: token }, f.deps),
    ).rejects.toThrow(
      /team `acme\/platform` could not be read.*"Members: read"/,
    );
    expect(opened).toEqual([]);
    expect(f.sshScripts).toEqual([]);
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
    expect(alice.ok).toBe(true);
    if (alice.ok) expect(alice.input.spec.id).toBe("acme-hel1");
    const carol = await loadContainerInput({ ...base(ok.f), user: "carol" });
    expect(carol.ok).toBe(true);
    if (carol.ok) expect(carol.input.spec.id).toBe("acme-fsn");

    const down = await withTeams(
      () => ({ status: 403 }) as unknown as Response,
    );
    const refused = await loadContainerInput({
      ...base(down.f),
      user: "alice",
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok)
      expect(refused.errors[0]).toMatch(
        /team `acme\/platform` could not be read.*"Members: read"/,
      );
    expect(down.opened).toEqual([]);

    const noAccess = await loadContainerInput({
      ...base(ok.f),
      deps: undefined,
      user: "alice",
    });
    expect(noAccess.ok).toBe(false);
    if (!noAccess.ok) expect(noAccess.errors[0]).toContain("names a team");
  });
});
