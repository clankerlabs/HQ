import { describe, it, expect } from "@jest/globals";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import {
  HostSpecSchema,
  MACHINE_PROVIDERS,
  RUNTIMES,
  TRANSPORTS,
  STATE_BACKENDS,
  ACCESS_PROVIDERS,
} from "../src/schema/host.js";
import { HOST_PROFILES } from "../src/init-host.js";
import { PROFILES as PROFILE_TABLE } from "../src/profiles.js";

/**
 * THE NAMING CONVENTION of the host spec:
 *   1. a value in a file or a flag names the MECHANISM, lowercase kebab; no value
 *      is `local` except the transport (the engine runs on the host);
 *   2. words a person reads name the PLACE: "this machine", or another host by its
 *      id; prose never says "local" for a host and never "mode" for a profile;
 *   3. a profile is ONE word, the mechanism or the vendor you hand HQ: `docker`
 *      (Docker on the machine hq runs on), `kind` (a kind cluster HQ makes there),
 *      `ssh` (a server you have), `kubernetes` (a cluster from your kubeconfig),
 *      or a vendor HQ creates and pays for the server on (`hetzner`, `aws`). The
 *      list is closed: a seventh is a decision, then a change of this test.
 * The checkers below are what the tests hold the engine to, and each is shown to
 * refuse a name outside the convention.
 */

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The profiles, in the order a person is offered them. */
const PROFILES = [
  "docker",
  "kind",
  "ssh",
  "kubernetes",
  "hetzner",
  "aws",
] as const;

/** The vendors among them: HQ creates the machine there (a value of `machine.provider`). */
const VENDOR_PROFILES = ["hetzner", "aws"] as const;

function profileViolations(profiles: readonly string[]): string[] {
  const out = profiles
    .filter((p) => !(PROFILES as readonly string[]).includes(p))
    .map((p) => `profile \`${p}\` is not one of ${PROFILES.join(", ")}`);
  for (const p of PROFILES)
    if (!profiles.includes(p)) out.push(`profile \`${p}\` is missing`);
  return out;
}

/**
 * Keys whose values are a vendor's own identifiers, written as the vendor writes them: not words of the host
 * spec's vocabulary.
 */
const VENDOR_CODES = new Set([
  // Cloudflare's location hints for an R2 bucket (`WNAM`, `EEUR`, ...).
  "resources.r2.location",
]);

/** `enums` maps a key path (`transport.provider`) to its values. */
function enumViolations(enums: Record<string, readonly string[]>): string[] {
  const out: string[] = [];
  for (const [key, values] of Object.entries(enums))
    for (const v of values) {
      if (!KEBAB.test(v) && !VENDOR_CODES.has(key))
        out.push(`${key}: \`${v}\` is not lowercase kebab`);
      if (v === "local" && key !== "transport.provider")
        out.push(`${key}: \`local\` is a value of the transport only`);
    }
  return out;
}

/** Every enum of the host spec, by its path in the JSON schema. */
function specEnums(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const walk = (node: unknown, at: string[]): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((n) => walk(n, at));
      return;
    }
    const o = node as Record<string, unknown>;
    if (Array.isArray(o.enum) && o.enum.every((v) => typeof v === "string"))
      out[at.join(".")] = [
        ...(out[at.join(".")] ?? []),
        ...(o.enum as string[]),
      ];
    if (typeof o.const === "string")
      out[at.join(".")] = [...(out[at.join(".")] ?? []), o.const];
    for (const [k, v] of Object.entries(o)) {
      if (k === "properties" && v && typeof v === "object")
        for (const [name, child] of Object.entries(v))
          walk(child, [...at, name]);
      else if (k !== "enum" && k !== "const") walk(v, at);
    }
  };
  walk(
    z.toJSONSchema(HostSpecSchema, { io: "input", unrepresentable: "any" }),
    [],
  );
  return out;
}

/** A line a person reads that calls a host "local", or a profile a "mode". */
const PROSE = [
  /\blocal mode\b/i,
  /\b(a|the) local (host|server|profile)\b/i,
  /\blocal (host|server)s?\b/i,
  /\b(docker|kind|ssh|kubernetes|hetzner|aws) mode\b/i,
];

function proseViolations(name: string, text: string): string[] {
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    if (PROSE.some((re) => re.test(line)))
      out.push(`${name}:${i + 1}  ${line.trim()}`);
  });
  return out;
}

const ROOT = path.resolve(__dirname, "..", "..", "..");

function files(dir: string, ext: RegExp, skip: RegExp = /$^/): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.name === "node_modules" || e.name === "dist" || skip.test(full))
      return [];
    if (e.isDirectory()) return files(full, ext, skip);
    return ext.test(e.name) ? [full] : [];
  });
}

describe("the naming convention of hosts", () => {
  it("the profiles are exactly the six, and the check refuses any other name", () => {
    // The table is where every reader takes them from (`profiles --json`, `init host`, the schema).
    const ids = PROFILE_TABLE.map((p) => p.id);
    expect(ids).toEqual([...PROFILES]);
    expect([...HOST_PROFILES]).toEqual(ids);
    expect(profileViolations(ids)).toEqual([]);
    for (const p of ids) expect(p).toMatch(/^[a-z]+$/);
    expect(
      profileViolations([
        ...PROFILES,
        "this-machine",
        "own-server",
        "hetzner-server",
        "local",
        "remote",
        "cluster",
        "compose",
      ]),
    ).toHaveLength(7);
    expect(profileViolations(PROFILES.filter((p) => p !== "ssh"))).toEqual([
      "profile `ssh` is missing",
    ]);
  });

  it("a profile HQ makes the machine for is a machine provider, and the table says so: the vendors, and kind", () => {
    const making = [...VENDOR_PROFILES, "kind"];
    for (const p of making) {
      expect(MACHINE_PROVIDERS as readonly string[]).toContain(p);
      expect(PROFILE_TABLE.find((r) => r.id === p)?.machine).toEqual([p]);
    }
    // Every other profile creates nothing of its own: `existing` first.
    for (const r of PROFILE_TABLE)
      if (!making.includes(r.id)) expect(r.machine[0]).toBe("existing");
  });

  it("every enum of the host spec is lowercase kebab, and only the transport says `local`", () => {
    const enums = specEnums();
    expect(enums["machine.provider"]).toEqual([...MACHINE_PROVIDERS]);
    expect(enums["runtime"]).toEqual([...RUNTIMES]);
    expect(enums["transport.provider"]).toEqual([...TRANSPORTS]);
    expect(enums["state.orchestrator.backend"]).toEqual([...STATE_BACKENDS]);
    expect(enums["access.provider"]).toEqual([...ACCESS_PROVIDERS]);
    expect(enumViolations(enums)).toEqual([]);
  });

  it("the enum check refuses a value outside the convention", () => {
    expect(
      enumViolations({
        "machine.provider": ["existing", "Existing_Host"],
        "state.orchestrator.backend": ["local"],
        "access.provider": ["local"],
        "transport.provider": ["local"],
      }),
    ).toEqual([
      "machine.provider: `Existing_Host` is not lowercase kebab",
      "state.orchestrator.backend: `local` is a value of the transport only",
      "access.provider: `local` is a value of the transport only",
    ]);
  });

  it("no value an old spec used survives in the enums", () => {
    const all = Object.values(specEnums()).flat();
    for (const gone of ["existing-host", "ssh-direct", "own-server"])
      expect(all).not.toContain(gone);
    const enums = specEnums();
    for (const gone of ["cloudflare", "aws", "local"])
      expect(enums["state.orchestrator.backend"]).not.toContain(gone);
  });

  it("no printed line of the engine and no doc calls a host local or a profile a mode", () => {
    const sources = [
      ...files(path.join(ROOT, "packages", "orchestrator", "src"), /\.ts$/),
      ...files(path.join(ROOT, "packages", "hq", "src"), /\.ts$/),
      ...files(
        path.join(ROOT, "packages", "orchestrator", "templates"),
        /\.(tpl|yml|md)$/,
      ),
      ...files(path.join(ROOT, "docs"), /\.md$/),
      ...files(path.join(ROOT, ".agents", "skills"), /\.md$/),
      ...files(path.join(ROOT, "apps", "hqrepo", "src"), /\.(ts|tsx)$/),
      ...files(path.join(ROOT, "replicas"), /\.md$/),
      path.join(ROOT, "README.md"),
    ].filter((f) => fs.existsSync(f));
    expect(sources.length).toBeGreaterThan(50);
    const hits = sources.flatMap((f) =>
      proseViolations(path.relative(ROOT, f), fs.readFileSync(f, "utf8")),
    );
    expect(hits).toEqual([]);
  });

  it("the prose check refuses a line that calls a host local", () => {
    expect(
      proseViolations(
        "x.md",
        "Run it in local mode.\nThe local host has no zone.\nUse this machine.",
      ),
    ).toEqual([
      "x.md:1  Run it in local mode.",
      "x.md:2  The local host has no zone.",
    ]);
  });
});
