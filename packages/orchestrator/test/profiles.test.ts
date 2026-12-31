import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import { initHost } from "../src/init/init-host.ts";
import {
  PROFILES,
  PROFILE_IDS,
  READINESS_CHECKS,
  profilesJson,
  profilesOf,
} from "../src/host/profiles.ts";
import { RUNTIMES, TRANSPORTS, MACHINE_PROVIDERS } from "../src/schema/host.ts";
import { runtimeOf } from "../src/runtime/index.ts";
import { loadSpec, REPO_ROOT } from "./helpers/specs.ts";

const built = (runtime: Parameters<typeof runtimeOf>[0]["runtime"]): boolean =>
  runtimeOf({ runtime }).built;

/**
 * The profiles are DATA: one table (`src/host/profiles.ts`) that `profiles --json` prints, `init host` writes from,
 * the schema checks every host spec against and the doctor's readiness section reads. `profiles --json` is a
 * GOLDEN because agents read it: a change is a deliberate fixture update,
 * UPDATE_GOLDEN=1 node --test packages/orchestrator/test/profiles.test.ts.
 */
const GOLDEN = path.join(
  import.meta.dirname,
  "fixtures",
  "golden",
  "profiles.json",
);

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await run(args, {
    out: (s) => out.push(s),
    err: (s) => out.push(s),
    env: {},
  });
  return { code, out: out.join("\n") };
}

describe("the profile table", () => {
  it("`profiles --json` is the golden, byte for byte, and exits 0", async () => {
    const r = await cli(["profiles", "--json"]);
    assert.equal(r.code, 0);
    if (process.env.UPDATE_GOLDEN) fs.writeFileSync(GOLDEN, `${r.out}\n`);
    assert.equal(`${r.out}\n`, fs.readFileSync(GOLDEN, "utf8"));
    assert.deepEqual(
      JSON.parse(r.out),
      JSON.parse(JSON.stringify(profilesJson(built))),
    );
  });

  it("`profiles` prints one block per profile, its shape, its features and its checks", async () => {
    const r = await cli(["profiles"]);
    assert.equal(r.code, 0);
    for (const p of PROFILES) {
      assert.ok(r.out.includes(`${p.id}: ${p.summary}`), r.out);
      assert.ok(
        r.out.includes(`doctor --host checks: ${p.checks.join(", ")}`),
        r.out,
      );
    }
    assert.ok(
      r.out.includes(
        "docker: Docker on the machine hq runs on\n  machine existing, runtime compose, transport local\n  gateway yes, tailnet no, pod run yes, gpu no, arch amd64, arm64",
      ),
      r.out,
    );
  });

  it("every row is a shape the schema's values can say, and built follows the runtime seam", () => {
    for (const p of PROFILES) {
      for (const m of p.machine)
        assert.ok((MACHINE_PROVIDERS as readonly string[]).includes(m));
      assert.ok((RUNTIMES as readonly string[]).includes(p.runtime));
      assert.ok((TRANSPORTS as readonly string[]).includes(p.transport));
      for (const c of p.checks)
        assert.ok((READINESS_CHECKS as readonly string[]).includes(c));
      // The checks are listed in the order the doctor prints them.
      assert.deepEqual(
        [...p.checks],
        READINESS_CHECKS.filter((c) =>
          (p.checks as readonly string[]).includes(c),
        ),
      );
    }
    assert.deepEqual(
      profilesJson(built).profiles.map((p) => [p.id, p.built]),
      PROFILES.map((p) => [p.id, runtimeOf({ runtime: p.runtime }).built]),
    );
    // Each profile is told apart by its shape: kind is the cluster whose machine HQ makes.
    for (const p of PROFILES)
      assert.deepEqual(
        profilesOf({
          machine: { provider: p.machine[0] },
          runtime: p.runtime,
          transport: { provider: p.transport },
        }).map((x) => x.id),
        [p.id],
      );
  });

  it("every host spec the repository ships is the profile it is named for", () => {
    const of = (file: string) =>
      profilesOf(loadSpec(path.join(REPO_ROOT, file))).map((p) => p.id);
    assert.deepEqual(of("examples/.hq/hosts/docker.yml"), ["docker"]);
    assert.deepEqual(of("examples/.hq/hosts/ssh.yml"), ["ssh"]);
    assert.deepEqual(of("examples/.hq/hosts/aws.yml"), ["aws"]);
    assert.deepEqual(of("examples/.hq/hosts/custom.yml"), ["ssh"]);
    assert.deepEqual(of("examples/.hq/hosts/acme.yml"), ["hetzner"]);
    for (const f of fs.readdirSync(path.join(REPO_ROOT, "examples/.hq/hosts")))
      assert.equal(of(`examples/.hq/hosts/${f}`).length, 1);
  });

  it("init host writes, for each profile it builds, a spec of that profile", () => {
    const flags: Record<string, Record<string, string>> = {
      docker: {},
      ssh: {
        zone: "dev.example.com",
        address: "203.0.113.7",
        email: "a@example.com",
      },
      hetzner: {
        zone: "dev.example.com",
        account: "0123456789abcdef".repeat(2),
      },
      aws: {
        zone: "dev.example.com",
        region: "eu-west-1",
        stateBucket: "acme-hq-state",
        hostedZone: "Z0123456789ABCDEFGHIJ",
        email: "a@example.com",
      },
    };
    for (const id of PROFILE_IDS) {
      const dir = tempDir("profiles-");
      const r = initHost({
        dir,
        profile: id,
        ...(id === "docker" ? {} : { id: "box" }),
        ...(flags[id] ?? {}),
      });
      if (
        !runtimeOf({ runtime: PROFILES.find((p) => p.id === id)!.runtime })
          .built
      ) {
        assert.equal(r.ok, false);
        continue;
      }
      assert.deepEqual(r.errors, []);
      assert.deepEqual(
        profilesOf(r.spec!).map((p) => p.id),
        [id],
      );
    }
  });
});
