/**
 * One toolchain across the root and every workspace.
 *
 * A dependency two of them declare is declared at ONE version: npm then installs
 * it once (the tsx pins that differed, `^4.20.6` against `4.20.6`, left a second
 * esbuild tree). And `@types/node` follows the runtime the
 * `engines` field names, not the newest release: types for Node 24 compile calls a
 * Node 22 process does not have.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(__dirname, "..");

interface Manifest {
  name?: string;
  engines?: { node?: string; npm?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function manifests(): Record<string, Manifest> {
  const out: Record<string, Manifest> = {
    ".": JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")),
  };
  for (const d of fs.readdirSync(path.join(ROOT, "packages"))) {
    const p = path.join(ROOT, "packages", d, "package.json");
    if (fs.existsSync(p)) {
      out[`packages/${d}`] = JSON.parse(fs.readFileSync(p, "utf8"));
    }
  }
  return out;
}

/** dependency name -> workspace -> declared range, only for names declared more than once. */
function shared(
  all: Record<string, Manifest>,
): Record<string, Record<string, string>> {
  const by: Record<string, Record<string, string>> = {};
  for (const [where, m] of Object.entries(all)) {
    const deps = { ...m.devDependencies, ...m.dependencies };
    for (const [name, range] of Object.entries(deps)) {
      (by[name] ??= {})[where] = range;
    }
  }
  return Object.fromEntries(
    Object.entries(by).filter(([, w]) => Object.keys(w).length > 1),
  );
}

describe("toolchain pins", () => {
  const all = manifests();

  it("reads the root and every workspace (not vacuous)", () => {
    expect(Object.keys(all).length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(shared(all))).toEqual(
      expect.arrayContaining(["@types/node", "tsx", "typescript"]),
    );
  });

  it("declares a shared dependency at one version", () => {
    const split = Object.entries(shared(all))
      .filter(([, w]) => new Set(Object.values(w)).size > 1)
      .map(([name, w]) => `${name}: ${JSON.stringify(w)}`);
    expect(split).toEqual([]);
  });

  it("pins @types/node and tsx exactly", () => {
    const loose: string[] = [];
    for (const [where, m] of Object.entries(all)) {
      const deps = { ...m.devDependencies, ...m.dependencies };
      for (const name of ["@types/node", "tsx"]) {
        const r = deps[name];
        if (r !== undefined && !/^\d+\.\d+\.\d+$/.test(r)) {
          loose.push(`${where}: ${name}@${r}`);
        }
      }
    }
    expect(loose).toEqual([]);
  });

  it("types the Node major the engines field names", () => {
    const major = (range: string): string | undefined =>
      /(\d+)/.exec(range)?.[1];
    const wrong: string[] = [];
    for (const [where, m] of Object.entries(all)) {
      const types = m.devDependencies?.["@types/node"];
      if (types === undefined || m.engines?.node === undefined) continue;
      if (major(types) !== major(m.engines.node)) {
        wrong.push(
          `${where}: @types/node ${types} vs engines ${m.engines.node}`,
        );
      }
    }
    expect(wrong).toEqual([]);
  });

  it("names no npm engine: pnpm is the one package manager", () => {
    const named = Object.entries(all)
      .filter(([, m]) => m.engines?.npm !== undefined)
      .map(([where]) => where);
    expect(named).toEqual([]);
  });

  it("the control: a split version would be reported", () => {
    const fake = {
      a: { devDependencies: { x: "1.0.0" } },
      b: { devDependencies: { x: "^1.0.0" } },
    };
    const w = shared(fake)["x"];
    expect(new Set(Object.values(w ?? {})).size).toBe(2);
  });
});

/**
 * `scripts/audit.mjs` (security review, section 4): `pnpm audit` over the root and the
 * three standalone units, and the engine's pinned images, with an allow-list that must explain every advisory it lets
 * through. EXECUTED here on captured `pnpm audit --json` documents (`--fixture`), so the
 * test needs no network.
 */
const SCRIPT = path.join(ROOT, "scripts", "audit.mjs");

type Row = { ghsa: string; severity: string; pkg: string };
const doc = (rows: Row[]) =>
  JSON.stringify({
    advisories: Object.fromEntries(
      rows.map((r, i) => [
        String(i + 1),
        {
          id: i + 1,
          github_advisory_id: r.ghsa,
          severity: r.severity,
          module_name: r.pkg,
          vulnerable_versions: "<9",
          patched_versions: ">=9",
          findings: [{ paths: [`.>${r.pkg}`] }],
        },
      ]),
    ),
  });

const run = (fixtures: Record<string, Row[]>, extra: string[] = []) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-"));
  const args = [SCRIPT, ...extra];
  for (const [unit, rows] of Object.entries(fixtures)) {
    const f = path.join(dir, `${unit.replace(/\W/g, "_")}.json`);
    fs.writeFileSync(f, doc(rows));
    args.push("--fixture", `${unit}=${f}`);
  }
  const r = spawnSync("node", args, { encoding: "utf8" });
  return { status: r.status, out: r.stdout, err: r.stderr };
};

// An advisory the allow-list below explains, for the unit it names. The test carries its own list: the
// shipped one may hold no entry at all (the published copy's is empty).
const EXPLAINED: Row = {
  ghsa: "GHSA-26w7-cxv4-gfx2",
  severity: "critical",
  pkg: "astro",
};

const ALLOW = (() => {
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "audit-allow-")),
    "allow.json",
  );
  fs.writeFileSync(
    file,
    JSON.stringify({
      entries: [
        {
          id: EXPLAINED.ghsa,
          package: EXPLAINED.pkg,
          unit: "apps/site",
          reason:
            "a build-time tool of a unit that no server runs, pinned until the move to a patched line",
          date: "2026-11-27",
        },
      ],
    }),
  );
  return file;
})();

describe("scripts/audit.mjs", () => {
  it("an unexplained advisory of high or worse fails and is named; a lower one does not", () => {
    const bad = run({
      ".": [{ ghsa: "GHSA-xxxx-yyyy-zzzz", severity: "high", pkg: "left-pad" }],
    });
    expect(bad.status).toBe(1);
    expect(bad.err).toContain("GHSA-xxxx-yyyy-zzzz left-pad");
    expect(bad.err).toContain("scripts/audit-allow.json");
    const low = run({
      ".": [
        { ghsa: "GHSA-xxxx-yyyy-zzzz", severity: "moderate", pkg: "left-pad" },
      ],
    });
    expect(low.status).toBe(0);
    // ...unless the level is lowered.
    expect(
      run(
        {
          ".": [
            {
              ghsa: "GHSA-xxxx-yyyy-zzzz",
              severity: "moderate",
              pkg: "left-pad",
            },
          ],
        },
        ["--audit-level", "moderate"],
      ).status,
    ).toBe(1);
  });

  it("an advisory the allow-list explains passes, for its own unit and package only", () => {
    const withAllow = ["--allow-file", ALLOW];
    const ok = run({ "apps/site": [EXPLAINED] }, ["--verbose", ...withAllow]);
    expect(ok.status).toBe(0);
    expect(ok.out).toContain("allowed GHSA-26w7-cxv4-gfx2 astro");
    // the same id in a unit the entry does not name, or another package, is not explained
    expect(run({ "apps/client": [EXPLAINED] }, withAllow).status).toBe(1);
    expect(
      run({ "apps/site": [{ ...EXPLAINED, pkg: "other" }] }, withAllow).status,
    ).toBe(1);
  });

  it("the shipped allow-list is valid: every entry has a GHSA id, a package, a reason and a date (a list with none is valid)", () => {
    const list = JSON.parse(
      fs.readFileSync(path.join(ROOT, "scripts", "audit-allow.json"), "utf8"),
    ) as { entries: Record<string, string>[] };
    expect(Array.isArray(list.entries)).toBe(true);
    for (const e of list.entries) {
      expect(e.id).toMatch(/^GHSA-/);
      expect(e.package).toBeTruthy();
      expect((e.reason ?? "").length).toBeGreaterThan(40);
      expect(e.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    // better-auth is on a release that fixes its advisories: no waiver for it remains.
    expect(list.entries.filter((e) => e.package === "better-auth")).toEqual([]);
  });

  it("loadAllow refuses an entry without a reason or a date, and a malformed file", () => {
    const r = spawnSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `import { loadAllow } from ${JSON.stringify(SCRIPT)};
         const a = loadAllow(JSON.stringify({ entries: [{ id: "GHSA-a-b", package: "x", reason: "short", date: "yesterday" }] }));
         const b = loadAllow("not json");
         const c = loadAllow(JSON.stringify({ entries: [{ id: "GHSA-a-b", package: "x", reason: "a full sentence that says why", date: "2026-11-27" }] }));
         console.log(JSON.stringify([a.errors.length, b.errors.length, c.errors.length]));`,
      ],
      { encoding: "utf8" },
    );
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual([2, 1, 0]);
  });

  it("an allow-list entry for a unit the tree does not carry is not reported stale", () => {
    const r = spawnSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `import { staleEntries } from ${JSON.stringify(SCRIPT)};
         const here = { id: "GHSA-a-b", package: "x", unit: "apps/gateway" };
         const gone = { id: "GHSA-c-d", package: "y", unit: "apps/site" };
         const any = { id: "GHSA-e-f", package: "z" };
         const used = new Set();
         const present = (unit) => unit !== "apps/site";
         console.log(JSON.stringify(staleEntries([here, gone, any], used, present).map((e) => e.id)));`,
      ],
      { encoding: "utf8" },
    );
    expect(r.stderr).toBe("");
    // The entry of the absent unit is left out; one that names no unit, or a unit that is here, still is reported.
    expect(JSON.parse(r.stdout)).toEqual(["GHSA-a-b", "GHSA-e-f"]);
  });

  it("the pinned container images are read against the Go vulnerability database, and an image without a row is refused", () => {
    const r = spawnSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `import { PROGRAMS, advisoryFor, auditImages, compareVersions, pinnedImages } from ${JSON.stringify(path.join(ROOT, "scripts", "audit-images.mjs"))};
         const M = "github.com/traefik/traefik/v3";
         const entry = (events, custom) => ({
           id: "GO-1", aliases: ["CVE-1", "GHSA-a-b"], summary: "s",
           affected: [{ package: { name: M }, ranges: [{ events }], ecosystem_specific: custom ? { custom_ranges: [{ events: custom }] } : {} }],
         });
         const two = [{ introduced: "0" }, { fixed: "3.6.14" }, { introduced: "3.7.0-ea.1" }, { fixed: "3.7.0-rc.2" }];
         const at = (e, v) => advisoryFor(e, M, v)?.patched ?? null;
         const db = { "index/modules.json": [{ path: M, vulns: [{ id: "GO-1" }] }], "ID/GO-1.json": entry(two) };
         const ask = async (f) => db[f];
         const images = pinnedImages(${JSON.stringify(ROOT)});
         console.log(JSON.stringify({
           two: ["v3.3.7", "3.6.14", "3.7.0-rc.1", "3.8.3"].map((v) => at(entry(two), v)),
           // the plain range knows the fix; the publisher's own range does not
           plainWins: at(entry(two, [{ introduced: "3.0.0-beta1" }]), "3.8.3"),
           customWins: [at(entry([{ introduced: "0" }], [{ introduced: "0" }, { fixed: "3.5.0" }]), "3.8.3"), at(entry([{ introduced: "0" }]), "3.8.3")],
           withdrawn: at({ ...entry(two), withdrawn: "2026-01-01" }, "3.3.7"),
           order: [compareVersions("3.7.0-rc.2", "3.7.0"), compareVersions("3.7.0-ea.10", "3.7.0-ea.9"), compareVersions("2026.12.2", "2025.11.1")],
           hit: (await auditImages([{ name: "traefik", version: "v3.3.7" }], ask)).rows.map((x) => x.id),
           unknown: (await auditImages([{ name: "new/image", version: "1" }], ask)).invalid.length,
           offline: (await auditImages([{ name: "traefik", version: "v3.3.7" }], async () => { throw new Error("no network"); })).error,
           everyImageHasARow: images.length > 9 && images.every((i) => PROGRAMS[i.name]),
           everyRowIsPinned: Object.keys(PROGRAMS).filter((n) => !images.some((i) => i.name === n)),
         }));`,
      ],
      { encoding: "utf8" },
    );
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({
      two: ["3.6.14", null, "3.7.0-rc.2", null],
      plainWins: null,
      customWins: [null, "no release"],
      withdrawn: null,
      order: [-1, 1, 1],
      hit: ["GHSA-a-b"],
      unknown: 1,
      offline: "no network",
      everyImageHasARow: true,
      everyRowIsPinned: [],
    });
  });

  it("is a step of `pnpm run verify`, offline-tolerant", () => {
    const r = spawnSync("node", ["scripts/verify.mjs", "--plan", "--all"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(r.stdout).toMatch(/dependency advisories/);
    expect(
      fs.readFileSync(path.join(ROOT, "scripts/verify.mjs"), "utf8"),
    ).toContain('"scripts/audit.mjs", "--allow-offline"');
  });
});
