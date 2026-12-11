import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { orchestrator } from "../src/index.js";
import type { AppDefinition } from "../src/index.js";
import { repoDoctor } from "../src/repo-doctor.js";
import {
  publishedTag,
  replicaAppNames,
  replicaFindings,
  replicaProblems,
  repositoryFromRemote,
} from "../src/replicator-config.js";

/**
 * The `replicas` block of `orchestrator.config.ts`: the shape the config's `app()` refuses, the
 * checks that need the repository on disk, and what `orchestrator doctor --dir` reports about each
 * target. No value of a stored secret is read or printed anywhere here: the doctor is handed names.
 */
const entry = (over: Record<string, unknown> = {}) => ({
  name: "hq",
  repository: "acme/hq",
  manifest: "replicas/hq/manifest.json",
  mode: "push",
  ...over,
});

const app = (replicas: unknown) =>
  orchestrator.app({
    name: "demo",
    stages: { staging: {} },
    replicas,
    run: () => ({}),
  } as never);

function repoWithManifest(rel = "replicas/hq/manifest.json"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replicas-"));
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), "{}\n");
  return dir;
}

describe("replicas: accepted shapes", () => {
  it("accepts none, an empty list, the minimal entry and every optional field", () => {
    expect(() => app(undefined)).not.toThrow();
    expect(() => app([])).not.toThrow();
    expect(() => app([entry()])).not.toThrow();
    expect(() =>
      app([
        entry({
          mode: "branch",
          ownerName: "Acme Labs",
          values: {
            siteDomain: "docs.example.org",
            pagesProject: "acme-docs",
            appDomain: "app.example.org",
            appPagesProject: "acme-app",
            stateAccountId: "1234567890abcdef1234567890abcdef",
          },
        }),
        entry({
          name: "app-only",
          repository: "acme/app-only",
          values: {
            appDomain: "app.example.org",
            appPagesProject: "acme-app",
            stateAccountId: "1234567890abcdef1234567890abcdef",
          },
        }),
        entry({
          name: "second",
          repository: "acme/second.copy",
          manifest: "replicas/second/manifest.json",
        }),
      ]),
    ).not.toThrow();
  });
});

describe("replicas: refusals of the shape (the config's app())", () => {
  it("refuses a block that is not a list, and an entry that is not an object", () => {
    expect(() => app({})).toThrow(/replicas must be a list/);
    expect(() => app(["acme/hq"])).toThrow(/replicas\[0\] must be an entry/);
  });

  it.each([["Hq"], ["1hq"], ["h_q"], [""], ["a".repeat(41)], [undefined]])(
    "refuses the name %p",
    (name) => {
      expect(() => app([entry({ name })])).toThrow(/name/);
    },
  );

  it("refuses two entries with one name", () => {
    expect(() => app([entry(), entry({ repository: "acme/other" })])).toThrow(
      /also the name of replicas\[0\]/,
    );
  });

  it.each([
    ["acme"],
    ["acme/"],
    ["/hq"],
    ["a b/hq"],
    ["acme/hq/x"],
    ["acme/.."],
  ])("refuses the repository %p", (repository) => {
    expect(() => app([entry({ repository })])).toThrow(/must be `owner\/name`/);
  });

  it("refuses two entries with one repository, whatever the case", () => {
    expect(() =>
      app([entry(), entry({ name: "again", repository: "ACME/HQ" })]),
    ).toThrow(/also the target of replicas\[0\]: one repository, one replica/);
  });

  it.each([["merge"], ["Push"], [undefined]])("refuses the mode %p", (mode) => {
    expect(() => app([entry({ mode })])).toThrow(
      /mode .* must be one of push, branch/,
    );
  });

  it.each([
    ["../outside/manifest.json"],
    ["replicas/../../x.json"],
    ["/etc/manifest.json"],
    ["C:/manifest.json"],
    ["replicas\\hq\\manifest.json"],
    ["./replicas/hq/manifest.json"],
    ["replicas//manifest.json"],
    ["replicas/hq/manifest.yml"],
    [""],
    [undefined],
  ])("refuses the manifest path %p", (manifest) => {
    expect(() => app([entry({ manifest })])).toThrow(/manifest/);
  });

  it("refuses an unknown key of an entry and an unknown value key", () => {
    expect(() => app([entry({ branch: "main" })])).toThrow(
      /unknown key `branch` \(known: /,
    );
    expect(() => app([entry({ values: { owner: "acme" } })])).toThrow(
      /values\.owner is not a declared value \(declared: siteDomain, pagesProject, appDomain, appPagesProject, stateAccountId\)/,
    );
    expect(() => app([entry({ values: [] })])).toThrow(
      /values must be an object/,
    );
  });

  it("refuses a declared value of the wrong shape", () => {
    expect(() =>
      app([entry({ values: { siteDomain: "Docs Example" } })]),
    ).toThrow(/values\.siteDomain must be a lowercase host name/);
    expect(() => app([entry({ values: { pagesProject: "-docs" } })])).toThrow(
      /values\.pagesProject/,
    );
    expect(() => app([entry({ values: { stateAccountId: "abc" } })])).toThrow(
      /values\.stateAccountId must be a 32-character/,
    );
    expect(() => app([entry({ values: { siteDomain: 7 } })])).toThrow(
      /values\.siteDomain/,
    );
  });

  it("holds the declared values to pairs, to one state account and to two projects", () => {
    const account = "1234567890abcdef1234567890abcdef";
    expect(() =>
      app([entry({ values: { siteDomain: "a.example.org" } })]),
    ).toThrow(
      /declare siteDomain and pagesProject together or neither \(pagesProject is missing\)/,
    );
    expect(() =>
      app([entry({ values: { appDomain: "app.example.org" } })]),
    ).toThrow(
      /declare appDomain and appPagesProject together or neither \(appPagesProject is missing\)/,
    );
    expect(() => app([entry({ values: { stateAccountId: account } })])).toThrow(
      /values\.stateAccountId declares nothing alone/,
    );
    expect(() =>
      app([
        entry({
          values: { appDomain: "app.example.org", appPagesProject: "acme-app" },
        }),
      ]),
    ).toThrow(
      /declare stateAccountId, the account that holds the copy's state/,
    );
    expect(() =>
      app([
        entry({
          values: {
            siteDomain: "same.example.org",
            pagesProject: "acme-site",
            appDomain: "same.example.org",
            appPagesProject: "acme-app",
            stateAccountId: account,
          },
        }),
      ]),
    ).toThrow(
      /are both same\.example\.org: the landing page and the app are two projects/,
    );
    expect(() =>
      app([
        entry({
          values: {
            siteDomain: "a.example.org",
            pagesProject: "acme-same",
            appDomain: "b.example.org",
            appPagesProject: "acme-same",
            stateAccountId: account,
          },
        }),
      ]),
    ).toThrow(
      /values\.pagesProject and values\.appPagesProject are both acme-same/,
    );
  });

  it("holds the app values to the same shapes and limits", () => {
    expect(() =>
      app([entry({ values: { appDomain: "App Example" } })]),
    ).toThrow(/values\.appDomain must be a lowercase host name/);
    expect(() => app([entry({ values: { appPagesProject: "-app" } })])).toThrow(
      /values\.appPagesProject/,
    );
    expect(() =>
      app([entry({ values: { appDomain: `${"a".repeat(50)}.org` } })]),
    ).toThrow(/values\.appDomain/);
  });

  it.each([[""], [" Acme"], ["Acme\nLabs"], ["x".repeat(81)], [3]])(
    "refuses the ownerName %p",
    (ownerName) => {
      expect(() => app([entry({ ownerName })])).toThrow(/ownerName/);
    },
  );

  it("names every problem, each with its entry", () => {
    expect(() => app([entry({ mode: "x" }), entry({ name: "B" })])).toThrow(
      /replicas\[0\] \(hq\): mode.*replicas\[1\] \(B\): name/,
    );
  });
});

describe("replicas: the checks that need the repository", () => {
  it("refuses an entry that names this repository itself, whatever the case", () => {
    expect(
      replicaProblems([entry({ repository: "Acme/HQ" })], { self: "acme/hq" }),
    ).toEqual([
      expect.stringContaining(
        "is this repository: a replica is never published to its own source",
      ),
    ]);
    expect(replicaProblems([entry()], { self: "acme/source" })).toEqual([]);
  });

  it("refuses a manifest that is not in the repository", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replicas-empty-"));
    expect(replicaProblems([entry()], { dir })).toEqual([
      expect.stringContaining(
        `manifest \`${entry().manifest}\` is not in this repository`,
      ),
    ]);
  });

  it("refuses a manifest that is a folder, and one that is a link out of the repository", () => {
    const dir = repoWithManifest("replicas/hq/manifest.json");
    fs.mkdirSync(path.join(dir, "replicas", "dir.json"));
    expect(
      replicaProblems([entry({ manifest: "replicas/dir.json" })], { dir }),
    ).toEqual([expect.stringContaining("is not a file")]);
    const outside = repoWithManifest("elsewhere.json");
    fs.symlinkSync(
      path.join(outside, "elsewhere.json"),
      path.join(dir, "replicas", "link.json"),
    );
    expect(
      replicaProblems([entry({ manifest: "replicas/link.json" })], { dir }),
    ).toEqual([expect.stringContaining("resolves outside this repository")]);
  });

  it("accepts a manifest that is there, and hands it to the classification seam", () => {
    const dir = repoWithManifest();
    expect(replicaProblems([entry()], { dir, self: "acme/source" })).toEqual(
      [],
    );
    const seen: string[] = [];
    const problems = replicaProblems([entry()], {
      dir,
      classifyManifest: (file, root) => {
        seen.push(path.relative(root, file));
        return ["docs/a.md is not classified"];
      },
    });
    expect(seen).toEqual(["replicas/hq/manifest.json"]);
    expect(problems).toEqual([
      expect.stringContaining(
        `manifest \`${entry().manifest}\`: docs/a.md is not classified`,
      ),
    ]);
  });
});

describe("replicas: small readers", () => {
  it("reads owner/name from a GitHub remote", () => {
    expect(repositoryFromRemote("https://github.com/acme/hq.git")).toBe(
      "acme/hq",
    );
    expect(repositoryFromRemote("git@github.com:acme/hq")).toBe("acme/hq");
    expect(repositoryFromRemote("https://example.org/acme/hq")).toBeUndefined();
  });

  it("reads the tag of a source marker and nothing else", () => {
    expect(
      publishedTag(
        JSON.stringify({ source: { tag: "v1.4.0", committedAt: "x" } }),
      ),
    ).toBe("v1.4.0");
    expect(publishedTag("not json")).toBeUndefined();
    expect(
      publishedTag(JSON.stringify({ source: { tag: "a b" } })),
    ).toBeUndefined();
    expect(publishedTag(JSON.stringify({}))).toBeUndefined();
  });
});

describe("orchestrator doctor --dir: replicas", () => {
  const def = (replicas: unknown): AppDefinition => app(replicas);
  const names = replicaAppNames();
  const stored = (...n: string[]) => new Set(n);

  async function doctorOf(
    dir: string,
    replicas: unknown,
    over: Parameters<typeof repoDoctor>[0] extends infer O
      ? Partial<O>
      : never = {},
  ) {
    fs.writeFileSync(path.join(dir, "orchestrator.config.ts"), "// stub\n");
    const report = await repoDoctor({
      dir,
      env: { GITHUB_REPOSITORY: "acme/source" },
      loadDefinition: async () => def(replicas),
      ...over,
    });
    return report.findings.filter((f) => f.area === "replicas");
  }

  it("reports each replica: the target, the mode and the manifest", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()]);
    expect(f[0]).toMatchObject({
      level: "ok",
      message:
        "replica hq: push to acme/hq, manifest replicas/hq/manifest.json",
    });
  });

  it("reads the last published tag from a checkout beside the repository, and says when it cannot", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "replicas-parent-"));
    const dir = path.join(parent, "source");
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dir, "replicas", "hq"), { recursive: true });
    fs.writeFileSync(path.join(dir, "replicas", "hq", "manifest.json"), "{}\n");
    const none = await doctorOf(dir, [entry()]);
    expect(none.map((x) => x.message)).toContain(
      "replica hq: last published tag not read (no checkout of acme/hq beside this repository)",
    );
    fs.mkdirSync(path.join(parent, "hq", ".distribution"), { recursive: true });
    fs.writeFileSync(
      path.join(parent, "hq", ".distribution", "source.json"),
      JSON.stringify({ source: { tag: "v2.0.1", committedAt: "2026-12-01" } }),
    );
    const read = await doctorOf(dir, [entry()]);
    expect(read.map((x) => x.message)).toContain(
      "replica hq: acme/hq last published v2.0.1",
    );
  });

  it("reads the tag through an injected reader and ignores an unreadable marker", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      readReplicaSource: () => "{ not json",
    });
    expect(f.map((x) => x.message)).toContain(
      "replica hq: last published tag not read (its source marker is not readable)",
    );
  });

  it("says the App values were not checked when no stored names are given", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()]);
    expect(f.map((x) => x.message)).toContain(
      "replica hq: App values not checked (run with --stage <stage> to read the stored names)",
    );
    expect(f.every((x) => x.level === "ok")).toBe(true);
  });

  it("is ok when the App's id and key are stored under the current names", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () =>
        stored(names.current.appId, names.current.privateKey),
    });
    expect(f.at(-1)).toMatchObject({
      level: "ok",
      message: expect.stringContaining("are stored"),
    });
  });

  it("warns, naming the old names, when only those are stored", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () =>
        stored(names.legacy.appId, names.legacy.privateKey),
    });
    expect(f.at(-1)).toMatchObject({
      level: "warn",
      message: expect.stringContaining(
        "old names (distributionAppId, distributionAppPrivateKey)",
      ),
    });
  });

  it("warns, naming what is missing and how to link the App, when it is not stored", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () => stored(names.current.appId),
    });
    expect(f.at(-1)).toMatchObject({ level: "warn" });
    expect(f.at(-1)!.message).toContain("replicatorAppPrivateKey not stored");
    expect(f.at(-1)!.message).toContain(
      "hq setup app link --purpose replicator --repository acme/hq",
    );
  });

  it("does not print a stored value: it is only ever given names", async () => {
    const dir = repoWithManifest();
    const secret = "PRIVATE-KEY-VALUE-42";
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () =>
        stored(names.current.appId, names.current.privateKey),
      env: {
        GITHUB_REPOSITORY: "acme/source",
        [names.current.privateKey]: secret,
      },
    });
    expect(JSON.stringify(f)).not.toContain(secret);
  });

  it("notes a failure to read the stored names instead of failing the report", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () => {
        throw new Error("state token is not set");
      },
    });
    expect(f.map((x) => x.message)).toContain(
      "replica hq: App values not checked (the stored names could not be read: state token is not set)",
    );
  });

  it("reports an entry that names this repository itself as a skew, and the report is not ok", async () => {
    const dir = repoWithManifest();
    fs.writeFileSync(path.join(dir, "orchestrator.config.ts"), "// stub\n");
    const report = await repoDoctor({
      dir,
      env: { GITHUB_REPOSITORY: "acme/hq" },
      loadDefinition: async () => def([entry()]),
    });
    const f = report.findings.filter((x) => x.area === "replicas");
    expect(f).toEqual([
      expect.objectContaining({
        level: "skew",
        files: ["orchestrator.config.ts"],
        message: expect.stringContaining("is this repository"),
      }),
    ]);
    expect(report.ok).toBe(false);
  });

  it("reports a missing manifest as a skew and skips that replica's other lines", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replicas-none-"));
    const f = await doctorOf(dir, [entry()]);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ level: "skew" });
    expect(f[0]!.message).toContain("is not in this repository");
  });

  it("adds nothing for a repository that declares no replica", async () => {
    const dir = repoWithManifest();
    expect(await doctorOf(dir, undefined)).toEqual([]);
    expect(
      replicaFindings([], "orchestrator.config.ts", { dir, env: {} }),
    ).toEqual([]);
  });

  it("the CLI's `doctor --dir` takes --stage and still answers without it", async () => {
    const dir = repoWithManifest();
    fs.writeFileSync(path.join(dir, "orchestrator.config.ts"), "// stub\n");
    const out: string[] = [];
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      env: {},
    };
    // No config of this repository loads (it is a stub): the report says so, and does not throw.
    const code = await run(["doctor", "--dir", dir, "--stage", "staging"], io);
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("orchestrator.config.ts does not load");
  });
});
