import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../../src/cli.ts";
import {
  applyRecords,
  fleetStatus,
  renderFleetStatus,
  statusScript,
  type FleetStatusRow,
} from "../../src/container/fleet-status.ts";
import { parseDiscovery } from "../../src/container/fleet-sync.ts";
import type { Route } from "../helpers/fake-fetch.ts";
import { containerFake, FIXTURES } from "./helpers.ts";

/**
 * `orchestrator fleet status`: each entry once — owner, kind, resolved sha,
 * explicit or discovered, and what the host's pod records say — with no
 * GitHub write and no change on the host.
 */
const SHA_WEB = "a1".repeat(20);
const SHA_API = "b2".repeat(20);
const SHA_NEW = "c3".repeat(20);
const SHA_OLD = "0".repeat(40);
const SHA_FOUND = "d4".repeat(20);

const dc = (name: string, port: number) =>
  JSON.stringify({
    image: "ghcr.io/clankerlabs/factory-base:5",
    workspaceFolder: `/home/developer/${name}`,
    forwardPorts: [port],
    portsAttributes: { [String(port)]: { label: name } },
    customizations: {
      orchestrator: {
        repo: { name },
        ports: {
          [name]: { public: true, auth: "none", default: true, health: "/h" },
        },
      },
    },
  });

const GITHUB = {
  "acme/web": {
    branches: { main: SHA_WEB },
    files: { ".devcontainer/devcontainer.json": dc("web", 3000) },
  },
  "acme/api": {
    shas: [SHA_API],
    files: { ".devcontainer/devcontainer.json": dc("api", 4000) },
  },
  "acme/found": {
    branches: { main: SHA_FOUND },
    files: { ".devcontainer/devcontainer.json": dc("found", 5000) },
  },
  "acme/notes": { branches: { main: SHA_NEW }, files: {} },
};

const ACCESS = "    access:\n      github:\n        users: [alice, bob]\n";
const FLEET = `version: 1
host: ./hosts/acme-hel1.yml
pod:
  default: acme/web
repos:
  - url: acme/web
    ref: main
    owner: platform
${ACCESS}  - url: acme/api
    ref: ${SHA_API}
    owner: platform
${ACCESS}  - url: acme/notes
    ref: main
    devcontainer: false
${ACCESS}  - url: acme/off
    ref: main
    enabled: false
${ACCESS}discover:
  - org: acme
    topic: orchestrator
${ACCESS}`;

function fleetFile(text = FLEET): string {
  const dir = tempDir("fleet-status-");
  fs.mkdirSync(path.join(dir, "hosts"));
  fs.copyFileSync(
    path.join(FIXTURES, "hosts", "acme-hel1.yml"),
    path.join(dir, "hosts", "acme-hel1.yml"),
  );
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(file, text);
  return file;
}

const member = (slug: string, service: string, port: number, sha: string) => ({
  kind: "container",
  slug,
  url: `https://github.com/${slug}`,
  name: service,
  service,
  container: `dev-x-${service}-1`,
  sshPort: port,
  ports: [],
  hostnames: [],
  health: "/h",
  netns: "shared",
  preserveVolumes: true,
  fleet: {
    ref: "main",
    sha,
    devcontainerPath: ".devcontainer/devcontainer.json",
  },
});

const pod = (user: string, members: object[], at: number) => ({
  v: 2,
  kind: "pod",
  project: `dev-${user}`,
  user,
  source: "fleet",
  repo: { url: "https://github.com/acme/web", slug: "acme/web", name: "web" },
  pod: {
    net: "n",
    hostname: "h",
    tailscaleHostname: "t",
    frontDoor: { port: 22, target: 2201 },
  },
  selected: "acme/web",
  selectedAt: "2026-09-19T00:00:00Z",
  repos: members,
  _syncedAt: at,
});

function listing(status: number, body: unknown, seen: string[] = []): Route {
  return (c) => {
    if (!/api\.github\.com\/orgs\/acme\/repos\?/.test(c.url)) return undefined;
    seen.push(c.url);
    return { status, body };
  };
}
const tagged = [
  {
    name: "found",
    full_name: "acme/found",
    topics: ["orchestrator"],
    default_branch: "main",
  },
];

describe("fleet status", () => {
  it("--offline reads the file alone: no GitHub, no host; every entry unresolved, ports by position, a discover rule said to be unexpanded", async () => {
    const r = await fleetStatus({ fleetPath: fleetFile(), offline: true });
    assert.equal(r.offline, true);
    assert.equal(r.records, false);
    assert.deepEqual(
      r.entries.map((e) => [e.slug, e.kind, e.state, e.sshPort, e.owner]),
      [
        ["acme/web", "container", "unresolved", 2201, "platform"],
        ["acme/api", "container", "unresolved", 2202, "platform"],
        ["acme/notes", "workspace", "unresolved", null, undefined],
        ["acme/off", "container", "disabled", 2203, undefined],
      ],
    );
    assert.ok(
      r.warnings[0]?.includes("1 discover rule(s) not expanded (--offline)"),
    );
    const text = renderFleetStatus(r);
    assert.ok(text.includes("owner platform"), text);
    assert.ok(text.includes("no owner"), text);
    assert.ok(text.includes("offline: refs and pods not consulted"), text);
  });

  it("online with the host's records: shas, how many pods hold each entry and at which sha, the newest sync, departed members, pending and discovered entries", async () => {
    const file = fleetFile();
    const f = await containerFake({
      github: GITHUB,
      hostContainers: [
        pod(
          "alice",
          [
            member("acme/web", "web", 2201, SHA_WEB),
            member("acme/api", "api", 2202, SHA_API),
            member("acme/gone", "gone", 2203, SHA_OLD),
          ],
          1_790_000_000,
        ),
        pod("bob", [member("acme/web", "web", 2201, SHA_OLD)], 1_790_100_000),
      ],
      extraRoutes: [
        listing(200, [
          ...tagged,
          {
            name: "later",
            full_name: "acme/later",
            topics: ["orchestrator"],
            default_branch: "main",
          },
        ]),
      ],
      frontDoor: 2201,
    });
    const writes = () =>
      f.calls.filter((c) => c.method !== "GET" && c.method !== undefined);
    const before = f.sshScripts.length;
    const r = await fleetStatus({ fleetPath: file }, f.deps);
    assert.equal(r.records, true);
    const row = (slug: string) => r.entries.find((e) => e.slug === slug)!;
    assertParts(row("acme/web"), {
      sha: SHA_WEB,
      state: "behind",
      source: "explicit",
      owner: "platform",
      sshPort: 2201,
      pods: { holding: 2, current: 1, users: ["alice", "bob"] },
      lastSync: new Date(1_790_100_000 * 1000).toISOString(),
    });
    assertParts(row("acme/api"), {
      state: "in sync",
      pods: { holding: 1, current: 1 },
    });
    assertParts(row("acme/notes"), {
      kind: "workspace",
      state: "not provisioned",
      sha: SHA_NEW,
    });
    assertParts(row("acme/off"), {
      state: "disabled",
      enabled: false,
    });
    // `plan-only` rule: found, shown, not joined; the repository a pod still holds is departed.
    assertParts(row("acme/found"), {
      state: "pending",
      source: "discovered",
      joined: false,
    });
    assertParts(row("acme/later"), { state: "pending" });
    assertParts(row("acme/gone"), {
      state: "departed",
      pods: { holding: 1, current: 0, users: ["alice"] },
    });
    assert.deepEqual(
      r.pods.map((p) => [p.project, p.members, p.syncedAt]),
      [
        ["dev-alice", 3, new Date(1_790_000_000 * 1000).toISOString()],
        ["dev-bob", 1, new Date(1_790_100_000 * 1000).toISOString()],
      ],
    );
    // Reads only: nothing written to GitHub, one read-only script on the host.
    assert.deepEqual(writes(), []);
    assert.equal(f.sshScripts.length - before, 1);
    assert.ok(f.sshScripts.at(-1)!.script.includes("_syncedAt"));
    assert.doesNotMatch(f.sshScripts.at(-1)!.script, /docker|rm |compose/);
  });

  it("a joined rule's repository is `discovered`; an unreachable listing is flagged on what it still holds and never reported as removed", async () => {
    const joined = FLEET.replace(
      "topic: orchestrator\n",
      "topic: orchestrator\n    autoJoin: join\n",
    );
    const f = await containerFake({
      github: GITHUB,
      hostContainers: [
        pod("alice", [member("acme/web", "web", 2201, SHA_WEB)], 1_790_000_000),
      ],
      extraRoutes: [listing(200, tagged)],
      frontDoor: 2201,
    });
    const ok = await fleetStatus({ fleetPath: fleetFile(joined) }, f.deps);
    assertParts(
      ok.entries.find((e) => e.slug === "acme/found"),
      {
        source: "discovered",
        joined: true,
        sha: SHA_FOUND,
        state: "not provisioned",
        sshPort: 2204,
      },
    );

    const down = await containerFake({
      github: GITHUB,
      hostContainers: [
        pod(
          "alice",
          [
            member("acme/web", "web", 2201, SHA_WEB),
            member("acme/found", "found", 2204, SHA_OLD),
          ],
          1_790_000_000,
        ),
      ],
      extraRoutes: [listing(404, { message: "Not Found" })],
      frontDoor: 2201,
    });
    const bad = await fleetStatus({ fleetPath: fleetFile(joined) }, down.deps);
    assert.equal(bad.discovery[0]!.status, "unreachable");
    assertParts(
      bad.entries.find((e) => e.slug === "acme/found"),
      {
        state: "departed",
        unreachable: true,
        pods: { holding: 1 },
      },
    );
    assert.ok(renderFleetStatus(bad).includes("UNREACHABLE"));
    assert.ok(bad.warnings[0]?.includes("nothing removed"));
  });

  it("--no-records skips the host (GitHub only)", async () => {
    const f = await containerFake({
      github: GITHUB,
      hostContainers: [],
      extraRoutes: [listing(200, tagged)],
      frontDoor: 2201,
    });
    const before = f.sshScripts.length;
    const r = await fleetStatus(
      { fleetPath: fleetFile(), records: false },
      f.deps,
    );
    assert.equal(f.sshScripts.length, before);
    assert.equal(r.records, false);
    assertParts(
      r.entries.find((e) => e.slug === "acme/web"),
      {
        state: "ok",
        sha: SHA_WEB,
      },
    );
  });

  it("an entry whose file does not resolve is `unreadable` with its errors", async () => {
    const f = await containerFake({
      github: {
        ...GITHUB,
        "acme/web": { branches: { main: SHA_WEB }, files: {} },
      },
      extraRoutes: [listing(200, tagged)],
      frontDoor: 2201,
    });
    const r = await fleetStatus(
      { fleetPath: fleetFile(), records: false },
      f.deps,
    );
    const web = r.entries.find((e) => e.slug === "acme/web")!;
    assert.equal(web.state, "unreadable");
    assert.match(web.errors!.join(), /devcontainer/);
  });

  it("the CLI prints the table, or JSON with --json, and --offline needs no deps", async () => {
    const file = fleetFile();
    const out: string[] = [];
    const code = await run(["fleet", "status", "--fleet", file, "--offline"], {
      out: (s) => out.push(s),
      err: () => undefined,
      env: {},
    });
    assert.equal(code, 0);
    assert.ok(out.join("\n").includes("acme/web@main"));
    const j: string[] = [];
    await run(["fleet", "status", "--fleet", file, "--offline", "--json"], {
      out: (s) => j.push(s),
      err: () => undefined,
      env: {},
    });
    assert.equal(JSON.parse(j.join("")).entries.length, 4);
  });

  it("statusScript only reads (stat, jq); applyRecords is pure and leaves pending/disabled rows alone", () => {
    assert.match(
      statusScript({
        id: "h",
        machine: { provider: "hetzner" },
        runtime: "compose",
        transport: { provider: "ssh" },
      } as never),
      /stat -c %Y/,
    );
    const rows: FleetStatusRow[] = [
      {
        slug: "a/p",
        url: "u",
        ref: "m",
        sha: "",
        kind: "container",
        enabled: true,
        source: "discovered",
        joined: false,
        sshPort: null,
        state: "pending",
      },
    ];
    const out = applyRecords(
      rows,
      parseDiscovery(
        JSON.stringify(pod("alice", [member("a/p", "p", 2201, SHA_OLD)], 1)),
      ),
      [],
    );
    assert.equal(out.rows.find((r) => r.slug === "a/p")!.state, "pending");
  });
});
