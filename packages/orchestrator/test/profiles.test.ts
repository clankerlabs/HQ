import { describe, it, expect } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../src/cli.js";
import { initHost } from "../src/init-host.js";
import {
  PROFILES,
  PROFILE_IDS,
  READINESS_CHECKS,
  profilesJson,
  profilesOf,
} from "../src/profiles.js";
import { RUNTIMES, TRANSPORTS, MACHINE_PROVIDERS } from "../src/schema/host.js";
import { runtimeOf } from "../src/runtime/index.js";

const built = (runtime: Parameters<typeof runtimeOf>[0]["runtime"]): boolean =>
  runtimeOf({ runtime }).built;
import { loadSpec, REPO_ROOT } from "./helpers/specs.js";

/**
 * The profiles are DATA: one table (`src/profiles.ts`) that `profiles --json` prints, `init host` writes from,
 * the schema checks every host spec against and the doctor's readiness section reads. `profiles --json` is a
 * GOLDEN because agents read it: a change is a deliberate fixture update,
 * UPDATE_GOLDEN=1 pnpm exec jest profiles.
 */
const GOLDEN = path.join(__dirname, "fixtures", "golden", "profiles.json");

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
    expect(r.code).toBe(0);
    if (process.env.UPDATE_GOLDEN) fs.writeFileSync(GOLDEN, `${r.out}\n`);
    expect(`${r.out}\n`).toBe(fs.readFileSync(GOLDEN, "utf8"));
    expect(JSON.parse(r.out)).toEqual(
      JSON.parse(JSON.stringify(profilesJson(built))),
    );
  });

  it("`profiles` prints one block per profile, its shape, its features and its checks", async () => {
    const r = await cli(["profiles"]);
    expect(r.code).toBe(0);
    for (const p of PROFILES) {
      expect(r.out).toContain(`${p.id}: ${p.summary}`);
      expect(r.out).toContain(`doctor --host checks: ${p.checks.join(", ")}`);
    }
    expect(r.out).toContain(
      "kind: a kind cluster HQ makes on the machine hq runs on (not built in this release)",
    );
    expect(r.out).toContain(
      "docker: Docker on the machine hq runs on\n  machine existing, runtime compose, transport local\n  gateway yes, tailnet no, pod run yes, gpu no, arch amd64, arm64",
    );
  });

  it("every row is a shape the schema's values can say, and built follows the runtime seam", () => {
    for (const p of PROFILES) {
      for (const m of p.machine)
        expect(MACHINE_PROVIDERS as readonly string[]).toContain(m);
      expect(RUNTIMES as readonly string[]).toContain(p.runtime);
      expect(TRANSPORTS as readonly string[]).toContain(p.transport);
      for (const c of p.checks)
        expect(READINESS_CHECKS as readonly string[]).toContain(c);
      // The checks are listed in the order the doctor prints them.
      expect([...p.checks]).toEqual(
        READINESS_CHECKS.filter((c) =>
          (p.checks as readonly string[]).includes(c),
        ),
      );
    }
    expect(profilesJson(built).profiles.map((p) => [p.id, p.built])).toEqual(
      PROFILES.map((p) => [p.id, runtimeOf({ runtime: p.runtime }).built]),
    );
    // Each profile is told apart by its shape: kind is the cluster whose machine HQ makes.
    for (const p of PROFILES)
      expect(
        profilesOf({
          machine: { provider: p.machine[0] },
          runtime: p.runtime,
          transport: { provider: p.transport },
        }).map((x) => x.id),
      ).toEqual([p.id]);
  });

  it("every host spec the repository ships is the profile it is named for", () => {
    const of = (file: string) =>
      profilesOf(loadSpec(path.join(REPO_ROOT, file))).map((p) => p.id);
    expect(of("examples/.hq/hosts/docker.yml")).toEqual(["docker"]);
    expect(of("examples/.hq/hosts/ssh.yml")).toEqual(["ssh"]);
    expect(of("examples/.hq/hosts/aws.yml")).toEqual(["aws"]);
    expect(of("examples/.hq/hosts/kubernetes.yml")).toEqual(["kubernetes"]);
    expect(of("examples/.hq/hosts/custom.yml")).toEqual(["ssh"]);
    expect(of("examples/.hq/hosts/acme.yml")).toEqual(["hetzner"]);
    for (const f of fs.readdirSync(path.join(REPO_ROOT, "examples/.hq/hosts")))
      expect(of(`examples/.hq/hosts/${f}`)).toHaveLength(1);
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
        hostedZone: "Z0123456789ABCDEFGHIJ",
        email: "a@example.com",
      },
    };
    for (const id of PROFILE_IDS) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profiles-"));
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
        expect(r.ok).toBe(false);
        continue;
      }
      expect(r.errors).toEqual([]);
      expect(profilesOf(r.spec!).map((p) => p.id)).toEqual([id]);
    }
  });
});
