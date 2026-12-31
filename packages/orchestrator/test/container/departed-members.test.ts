import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { departedMembersScript } from "../../src/container/fleet-sync.ts";
import { podTeardownScript } from "../../src/container/pod-teardown.ts";
import { podPaths } from "../../src/container/layout.ts";
import type { HostSpec } from "../../src/schema/host.ts";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * The files and volumes of a member that left a pod go on the host under the pod's flock. The sweep is
 * the host's own: a run that was cut off after the converge (the ssh dropped, the process died) left the
 * member's directory behind, and the next sync finishes it from what the host holds, with the policy the
 * member's own manifest recorded.
 */
const SPEC = {
  machine: { provider: "hetzner" },
  runtime: "compose",
} as HostSpec;

function runOnFakeHost(
  members: Record<string, { preserveVolumes: boolean }>,
  script: (root: string) => string,
) {
  const dir = tempDir("departed-");
  try {
    const root = path.join(dir, "factory");
    const live = path.join(root, "containers", "dev-alice");
    fs.mkdirSync(path.join(live, "routes"), { recursive: true });
    fs.mkdirSync(path.join(live, "_egress"), { recursive: true });
    for (const [svc, m] of Object.entries(members)) {
      fs.mkdirSync(path.join(live, svc), { recursive: true });
      fs.writeFileSync(
        path.join(live, svc, "manifest.json"),
        JSON.stringify({ teardown: { preserveVolumes: m.preserveVolumes } }),
      );
      fs.writeFileSync(path.join(live, "routes", `${svc}.yml`), "r");
    }
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const log = path.join(dir, "docker.log");
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/sh\necho "$@" >> ${log}\nexit 0\n`,
      { mode: 0o755 },
    );
    const r = spawnSync(
      "bash",
      ["-c", script(root).replaceAll("/opt/factory", root)],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    );
    return {
      status: r.status,
      stderr: r.stderr,
      left: fs.existsSync(live) ? fs.readdirSync(live).sort() : [],
      routes: fs.existsSync(path.join(live, "routes"))
        ? fs.readdirSync(path.join(live, "routes")).sort()
        : [],
      docker: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("departedMembersScript, executed", () => {
  const paths = podPaths(SPEC, "dev-alice");

  it("removes a departed member's directory and routes, and its volumes only when its own policy says so", () => {
    const r = runOnFakeHost(
      { web: { preserveVolumes: true }, gone: { preserveVolumes: false } },
      () =>
        departedMembersScript({
          paths,
          project: "dev-alice",
          departed: [{ service: "gone", preserveVolumes: false }],
          keep: ["web"],
        }),
    );
    assert.equal(r.status, 0);
    assert.deepEqual(r.left, ["_egress", "routes", "web"]);
    assert.deepEqual(r.routes, ["web.yml"]);
    assert.ok(
      r.docker.includes("volume rm dev-alice_gone-repo-data"),
      r.docker,
    );
    assert.ok(!r.docker.includes("dev-alice_web-"), r.docker);
  });

  it("finishes a cleanup an earlier run did not: a member directory the pod no longer holds goes from what the host has", () => {
    // Nothing in `departed`: the record that named it was rewritten by the converge the cut-off run did.
    const r = runOnFakeHost(
      {
        web: { preserveVolumes: true },
        left: { preserveVolumes: false },
        kept: { preserveVolumes: true },
      },
      () =>
        departedMembersScript({
          paths,
          project: "dev-alice",
          departed: [],
          keep: ["web"],
        }),
    );
    assert.equal(r.status, 0);
    assert.deepEqual(r.left, ["_egress", "routes", "web"]);
    assert.deepEqual(r.routes, ["web.yml"]);
    assert.ok(
      r.docker.includes("volume rm dev-alice_left-repo-data"),
      r.docker,
    );
    assert.ok(!r.docker.includes("dev-alice_kept-"), r.docker);
  });

  it("never sweeps without knowing the members that stay", () => {
    const r = runOnFakeHost({ web: { preserveVolumes: false } }, () =>
      departedMembersScript({
        paths,
        project: "dev-alice",
        departed: [],
        keep: [],
      }),
    );
    assert.deepEqual(r.left, ["_egress", "routes", "web"]);
    assert.equal(r.docker, "");
  });
});

describe("podTeardownScript, executed", () => {
  it("removes the volumes of a member whose own manifest says preserveVolumes: false, and only of that member", () => {
    const paths = podPaths(SPEC, "dev-alice");
    const r = runOnFakeHost(
      { web: { preserveVolumes: true }, api: { preserveVolumes: false } },
      () =>
        podTeardownScript({
          paths,
          project: "dev-alice",
          removeVolumes: false,
          hostnames: [],
        }),
    );
    assert.equal(r.status, 0);
    assert.ok(r.docker.includes("volume rm dev-alice_api-repo-data"), r.docker);
    assert.ok(!r.docker.includes("dev-alice_web-"), r.docker);
  });
});
