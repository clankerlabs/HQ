import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import {
  fleetSync,
  retainedFromRecords,
} from "../../src/container/fleet-sync.ts";
import type { Route } from "../helpers/fake-fetch.ts";
import { containerFake, findScript, heredocFile, FIXTURES } from "./helpers.ts";

/**
 * `fleet sync` with a `discover` rule (join): a listing that cannot be read
 * removes NOTHING — the members a pod already holds from the rule's
 * organisation stay, pinned at the sha they were converged at; a listing
 * that answers and no longer carries a repository is a departure like any
 * other (its files go, its volumes stay unless it opted out).
 */
const SHA_WEB = "a1".repeat(20);
const SHA_OLD = "0".repeat(40);
const SHA_FRESH = "d4".repeat(20);

function devcontainer(name: string, port: number): string {
  return JSON.stringify({
    image: "ghcr.io/clankerlabs/factory-base:5",
    workspaceFolder: `/home/developer/${name}`,
    forwardPorts: [port],
    portsAttributes: { [String(port)]: { label: name } },
    customizations: {
      orchestrator: {
        repo: { name },
        ports: {
          [name]: {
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

const FLEET = `version: 1
host: ./hosts/acme-hel1.yml
pod:
  default: acme/web
repos:
  - url: acme/web
    ref: main
    access:
      github:
        users: [alice]
discover:
  - org: acme
    topic: orchestrator
    autoJoin: join
    access:
      github:
        users: [alice]
`;

function fleetDir(text: string): string {
  const dir = tempDir("fleet-sync-disc-");
  fs.mkdirSync(path.join(dir, "hosts"));
  fs.copyFileSync(
    path.join(FIXTURES, "hosts", "acme-hel1.yml"),
    path.join(dir, "hosts", "acme-hel1.yml"),
  );
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(file, text);
  return file;
}

const GITHUB = {
  "acme/web": {
    branches: { main: SHA_WEB },
    files: { ".devcontainer/devcontainer.json": devcontainer("web", 3000) },
  },
  // `found` was brought in by the rule earlier; pinned at SHA_OLD in the record.
  "acme/found": {
    shas: [SHA_OLD],
    branches: { main: SHA_WEB },
    files: { ".devcontainer/devcontainer.json": devcontainer("found", 4000) },
  },
  "acme/fresh": {
    branches: { main: SHA_FRESH },
    files: { ".devcontainer/devcontainer.json": devcontainer("fresh", 5000) },
  },
};

function member(slug: string, service: string, sshPort: number) {
  return {
    kind: "container",
    slug,
    url: `https://github.com/${slug}`,
    name: service,
    service,
    container: `dev-alice-${service}-1`,
    sshPort,
    ports: [],
    hostnames: ["dev-alice.acme.example"],
    health: "/healthz",
    netns: "shared",
    preserveVolumes: true,
    fleet: {
      ref: "main",
      sha: SHA_OLD,
      devcontainerPath: ".devcontainer/devcontainer.json",
    },
  };
}

const RECORD = {
  v: 2,
  kind: "pod",
  project: "dev-alice",
  user: "alice",
  source: "fleet",
  repo: { url: "https://github.com/acme/web", slug: "acme/web", name: "web" },
  pod: {
    net: "dev-alice-net-1",
    hostname: "dev-alice.acme.example",
    tailscaleHostname: "dev-alice",
    frontDoor: { port: 22, target: 2201 },
  },
  selected: "acme/web",
  selectedAt: "2026-09-19T00:00:00Z",
  repos: [member("acme/web", "web", 2201), member("acme/found", "found", 2202)],
};

function listing(
  answer: { status: number; body: unknown },
  seen: string[],
): Route {
  return (c) => {
    if (!/api\.github\.com\/orgs\/acme\/repos\?/.test(c.url)) return undefined;
    seen.push(c.url);
    return answer;
  };
}

const tagged = (names: string[]) =>
  names.map((n) => ({
    name: n,
    full_name: `acme/${n}`,
    topics: ["orchestrator"],
    archived: false,
    default_branch: "main",
  }));

describe("fleet sync with a `discover` rule", () => {
  it("a listing that answers 404 (or 502, or empty) keeps the discovered member: the pod converges WITH it, pinned at its recorded sha, and nothing departs", async () => {
    for (const answer of [
      { status: 404, body: { message: "Not Found" } },
      { status: 502, body: "bad gateway" },
      { status: 200, body: [] },
    ]) {
      const seen: string[] = [];
      const file = fleetDir(FLEET);
      const f = await containerFake({
        github: GITHUB,
        hostContainers: [RECORD],
        extraRoutes: [listing(answer, seen)],
        frontDoor: 2201,
      });
      const r = await fleetSync({ fleetPath: file }, f.deps);
      assert.ok(seen.length > 0);
      assert.deepEqual(
        r.items.map((i) => [i.project, i.outcome]),
        [["dev-alice", "converged"]],
      );
      assert.equal(r.items[0]!.pod?.members.length, 2);
      assertParts(r.items[0]!.pod!.members[0]!, {
        slug: "acme/web",
        sha: SHA_WEB,
      });
      assertParts(r.items[0]!.pod!.members[1]!, {
        slug: "acme/found",
        sshPort: 2202,
        sha: SHA_OLD,
      });
      const compose = heredocFile(
        findScript(f, "docker-compose.dev-alice.yml"),
        "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml.tmp",
      );
      assert.match(compose, /^ {2}found:$/m);
      const dep = f.sshScripts.filter((s) =>
        s.script.includes("# departed member "),
      );
      assert.equal(dep.length, 0);
      assert.equal(
        f.logs.some((l) => l.startsWith("::warning::discover acme")),
        true,
      );
    }
  });

  it("a listing that answers: a newly tagged repository joins the pod, one that lost its topic departs like any removed member (volumes kept)", async () => {
    const file = fleetDir(FLEET);
    const f = await containerFake({
      github: GITHUB,
      hostContainers: [RECORD],
      extraRoutes: [listing({ status: 200, body: tagged(["fresh"]) }, [])],
      frontDoor: 2201,
    });
    const r = await fleetSync({ fleetPath: file }, f.deps);
    assert.equal(r.items[0]!.outcome, "converged");
    assert.deepEqual(
      r.items[0]!.pod?.members.map((m) => m.slug),
      ["acme/web", "acme/fresh"],
    );
    const compose = heredocFile(
      findScript(f, "docker-compose.dev-alice.yml"),
      "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml.tmp",
    );
    assert.match(compose, /^ {2}fresh:$/m);
    assert.doesNotMatch(compose, /^ {2}found:$/m);
    const departed = f.sshScripts.filter((s) =>
      s.script.includes("# departed member found"),
    );
    assert.equal(departed.length, 1);
    assert.ok(
      !departed[0]!.script
        .split("# members the pod no longer holds")[0]
        ?.includes("docker volume rm"),
    );
  });

  it("retainedFromRecords: one member per slug, workspaces and containers, the recorded sha and file", () => {
    const x = retainedFromRecords([
      {
        project: "dev-alice",
        user: "alice",
        repoUrl: "",
        v: 2,
        record: {
          ...RECORD,
          repos: [
            ...RECORD.repos,
            {
              kind: "workspace",
              slug: "acme/ws",
              url: "https://github.com/acme/ws",
              name: "ws",
              path: "/workspace/ws",
              fleet: { ref: "main", sha: SHA_WEB },
            },
          ],
        } as never,
      },
      {
        project: "dev-bob",
        user: "bob",
        repoUrl: "",
        v: 1,
        record: { v: 1 } as never,
      },
    ]);
    assert.deepEqual(
      x.map((m) => [m.slug, m.kind, m.sha, m.devcontainerPath]),
      [
        ["acme/web", "container", SHA_OLD, ".devcontainer/devcontainer.json"],
        ["acme/found", "container", SHA_OLD, ".devcontainer/devcontainer.json"],
        ["acme/ws", "workspace", SHA_WEB, ""],
      ],
    );
  });
});
