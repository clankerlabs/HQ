import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import { orchestrator } from "../src/index.ts";
import type { AppDefinition } from "../src/index.ts";
import { repoDoctor } from "../src/doctor/repo-doctor.ts";
import {
  publishedTag,
  replicaAppNames,
  replicaFindings,
  replicaProblems,
  repositoryFromRemote,
} from "../src/replicator/targets.ts";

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
  const dir = tempDir("replicas-");
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), "{}\n");
  return dir;
}

describe("replicas: accepted shapes", () => {
  it("accepts none, an empty list, the minimal entry and every optional field", () => {
    assert.doesNotThrow(() => app(undefined));
    assert.doesNotThrow(() => app([]));
    assert.doesNotThrow(() => app([entry()]));
    assert.doesNotThrow(() =>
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
    );
  });
});

describe("replicas: refusals of the shape (the config's app())", () => {
  it("refuses a block that is not a list, and an entry that is not an object", () => {
    assert.throws(() => app({}), { message: /replicas must be a list/ });
    assert.throws(() => app(["acme/hq"]), {
      message: /replicas\[0\] must be an entry/,
    });
  });

  for (const [name] of [
    ["Hq"],
    ["1hq"],
    ["h_q"],
    [""],
    ["a".repeat(41)],
    [undefined],
  ] as [string | undefined][])
    it(`refuses the name ${JSON.stringify(name)}`, () => {
      assert.throws(() => app([entry({ name })]), { message: /name/ });
    });

  it("refuses two entries with one name", () => {
    assert.throws(() => app([entry(), entry({ repository: "acme/other" })]), {
      message: /also the name of replicas\[0\]/,
    });
  });

  for (const [repository] of [
    ["acme"],
    ["acme/"],
    ["/hq"],
    ["a b/hq"],
    ["acme/hq/x"],
    ["acme/.."],
  ] as [string][])
    it(`refuses the repository ${JSON.stringify(repository)}`, () => {
      assert.throws(() => app([entry({ repository })]), {
        message: /must be `owner\/name`/,
      });
    });

  it("refuses two entries with one repository, whatever the case", () => {
    assert.throws(
      () => app([entry(), entry({ name: "again", repository: "ACME/HQ" })]),
      {
        message:
          /also the target of replicas\[0\]: one repository, one replica/,
      },
    );
  });

  for (const [mode] of [["merge"], ["Push"], [undefined]] as [
    string | undefined,
  ][])
    it(`refuses the mode ${JSON.stringify(mode)}`, () => {
      assert.throws(() => app([entry({ mode })]), {
        message: /mode .* must be one of push, branch/,
      });
    });

  for (const [manifest] of [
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
  ] as [string | undefined][])
    it(`refuses the manifest path ${JSON.stringify(manifest)}`, () => {
      assert.throws(() => app([entry({ manifest })]), { message: /manifest/ });
    });

  it("refuses an unknown key of an entry and an unknown value key", () => {
    assert.throws(() => app([entry({ branch: "main" })]), {
      message: /unknown key `branch` \(known: /,
    });
    assert.throws(() => app([entry({ values: { owner: "acme" } })]), {
      message:
        /values\.owner is not a declared value \(declared: siteDomain, pagesProject, appDomain, appPagesProject, stateAccountId\)/,
    });
    assert.throws(() => app([entry({ values: [] })]), {
      message: /values must be an object/,
    });
  });

  it("refuses a declared value of the wrong shape", () => {
    assert.throws(
      () => app([entry({ values: { siteDomain: "Docs Example" } })]),
      { message: /values\.siteDomain must be a lowercase host name/ },
    );
    assert.throws(() => app([entry({ values: { pagesProject: "-docs" } })]), {
      message: /values\.pagesProject/,
    });
    assert.throws(() => app([entry({ values: { stateAccountId: "abc" } })]), {
      message: /values\.stateAccountId must be a 32-character/,
    });
    assert.throws(() => app([entry({ values: { siteDomain: 7 } })]), {
      message: /values\.siteDomain/,
    });
  });

  it("holds the declared values to pairs, to one state account and to two projects", () => {
    const account = "1234567890abcdef1234567890abcdef";
    assert.throws(
      () => app([entry({ values: { siteDomain: "a.example.org" } })]),
      {
        message:
          /declare siteDomain and pagesProject together or neither \(pagesProject is missing\)/,
      },
    );
    assert.throws(
      () => app([entry({ values: { appDomain: "app.example.org" } })]),
      {
        message:
          /declare appDomain and appPagesProject together or neither \(appPagesProject is missing\)/,
      },
    );
    assert.throws(() => app([entry({ values: { stateAccountId: account } })]), {
      message: /values\.stateAccountId declares nothing alone/,
    });
    assert.throws(
      () =>
        app([
          entry({
            values: {
              appDomain: "app.example.org",
              appPagesProject: "acme-app",
            },
          }),
        ]),
      {
        message:
          /declare stateAccountId, the account that holds the copy's state/,
      },
    );
    assert.throws(
      () =>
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
      {
        message:
          /are both same\.example\.org: the landing page and the app are two projects/,
      },
    );
    assert.throws(
      () =>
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
      {
        message:
          /values\.pagesProject and values\.appPagesProject are both acme-same/,
      },
    );
  });

  it("holds the app values to the same shapes and limits", () => {
    assert.throws(
      () => app([entry({ values: { appDomain: "App Example" } })]),
      { message: /values\.appDomain must be a lowercase host name/ },
    );
    assert.throws(() => app([entry({ values: { appPagesProject: "-app" } })]), {
      message: /values\.appPagesProject/,
    });
    assert.throws(
      () => app([entry({ values: { appDomain: `${"a".repeat(50)}.org` } })]),
      { message: /values\.appDomain/ },
    );
  });

  for (const [ownerName] of [
    [""],
    [" Acme"],
    ["Acme\nLabs"],
    ["x".repeat(81)],
    [3],
  ] as [string | number][])
    it(`refuses the ownerName ${JSON.stringify(ownerName)}`, () => {
      assert.throws(() => app([entry({ ownerName })]), {
        message: /ownerName/,
      });
    });

  it("names every problem, each with its entry", () => {
    assert.throws(() => app([entry({ mode: "x" }), entry({ name: "B" })]), {
      message: /replicas\[0\] \(hq\): mode.*replicas\[1\] \(B\): name/,
    });
  });
});

describe("replicas: the checks that need the repository", () => {
  it("refuses an entry that names this repository itself, whatever the case", () => {
    const got = replicaProblems([entry({ repository: "Acme/HQ" })], {
      self: "acme/hq",
    });
    assert.equal(got.length, 1);
    assert.ok(
      got[0]!.includes(
        "is this repository: a replica is never published to its own source",
      ),
      got[0]!,
    );
    assert.deepEqual(replicaProblems([entry()], { self: "acme/source" }), []);
  });

  it("refuses a manifest that is not in the repository", () => {
    const dir = tempDir("replicas-empty-");
    const got = replicaProblems([entry()], { dir });
    assert.equal(got.length, 1);
    assert.ok(
      got[0]!.includes(
        `manifest \`${entry().manifest}\` is not in this repository`,
      ),
      got[0]!,
    );
  });

  it("refuses a manifest that is a folder, and one that is a link out of the repository", () => {
    const dir = repoWithManifest("replicas/hq/manifest.json");
    fs.mkdirSync(path.join(dir, "replicas", "dir.json"));
    const got = replicaProblems([entry({ manifest: "replicas/dir.json" })], {
      dir,
    });
    assert.equal(got.length, 1);
    assert.ok(got[0]!.includes("is not a file"), got[0]!);
    const outside = repoWithManifest("elsewhere.json");
    fs.symlinkSync(
      path.join(outside, "elsewhere.json"),
      path.join(dir, "replicas", "link.json"),
    );
    const got2 = replicaProblems([entry({ manifest: "replicas/link.json" })], {
      dir,
    });
    assert.equal(got2.length, 1);
    assert.ok(got2[0]!.includes("resolves outside this repository"), got2[0]!);
  });

  it("accepts a manifest that is there, and hands it to the classification seam", () => {
    const dir = repoWithManifest();
    assert.deepEqual(
      replicaProblems([entry()], { dir, self: "acme/source" }),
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
    assert.deepEqual(seen, ["replicas/hq/manifest.json"]);
    assert.equal(problems.length, 1);
    assert.ok(
      problems[0]!.includes(
        `manifest \`${entry().manifest}\`: docs/a.md is not classified`,
      ),
      problems[0]!,
    );
  });
});

describe("replicas: small readers", () => {
  it("reads owner/name from a GitHub remote", () => {
    assert.equal(
      repositoryFromRemote("https://github.com/acme/hq.git"),
      "acme/hq",
    );
    assert.equal(repositoryFromRemote("git@github.com:acme/hq"), "acme/hq");
    assert.equal(
      repositoryFromRemote("https://example.org/acme/hq"),
      undefined,
    );
  });

  it("reads the tag of a source marker and nothing else", () => {
    assert.equal(
      publishedTag(
        JSON.stringify({ source: { tag: "v1.4.0", committedAt: "x" } }),
      ),
      "v1.4.0",
    );
    assert.equal(publishedTag("not json"), undefined);
    assert.equal(
      publishedTag(JSON.stringify({ source: { tag: "a b" } })),
      undefined,
    );
    assert.equal(publishedTag(JSON.stringify({})), undefined);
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
    assertParts(f[0], {
      level: "ok",
      message:
        "replica hq: push to acme/hq, manifest replicas/hq/manifest.json",
    });
  });

  it("reads the last published tag from a checkout beside the repository, and says when it cannot", async () => {
    const parent = tempDir("replicas-parent-");
    const dir = path.join(parent, "source");
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dir, "replicas", "hq"), { recursive: true });
    fs.writeFileSync(path.join(dir, "replicas", "hq", "manifest.json"), "{}\n");
    const none = await doctorOf(dir, [entry()]);
    assert.ok(
      none
        .map((x) => x.message)
        .includes(
          "replica hq: last published tag not read (no checkout of acme/hq beside this repository)",
        ),
    );
    fs.mkdirSync(path.join(parent, "hq", ".replica"), { recursive: true });
    fs.writeFileSync(
      path.join(parent, "hq", ".replica", "source.json"),
      JSON.stringify({ source: { tag: "v2.0.1", committedAt: "2026-12-01" } }),
    );
    const read = await doctorOf(dir, [entry()]);
    assert.ok(
      read
        .map((x) => x.message)
        .includes("replica hq: acme/hq last published v2.0.1"),
    );
  });

  it("reads the tag through an injected reader and ignores an unreadable marker", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      readReplicaSource: () => "{ not json",
    });
    assert.ok(
      f
        .map((x) => x.message)
        .includes(
          "replica hq: last published tag not read (its source marker is not readable)",
        ),
    );
  });

  it("says the App values were not checked when no stored names are given", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()]);
    assert.ok(
      f
        .map((x) => x.message)
        .includes(
          "replica hq: App values not checked (run with --stage <stage> to read the stored names)",
        ),
    );
    assert.equal(
      f.every((x) => x.level === "ok"),
      true,
    );
  });

  it("is ok when the App's id and key are stored under the current names", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () => stored(names.appId, names.privateKey),
    });
    const got = f.at(-1);
    assertParts(got, { level: "ok" });
    assert.ok(got!.message.includes("are stored"), got!.message);
  });

  it("reads the current names only: an App kept under any other name is not configured", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () =>
        stored("distributionAppId", "distributionAppPrivateKey"),
    });
    assertParts(f.at(-1), { level: "warn" });
    assert.ok(
      f
        .at(-1)!
        .message.includes(
          "replicatorAppId, replicatorAppPrivateKey not stored",
        ),
    );
  });

  it("warns, naming what is missing and how to link the App, when it is not stored", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () => stored(names.appId),
    });
    assertParts(f.at(-1), { level: "warn" });
    assert.ok(f.at(-1)!.message.includes("replicatorAppPrivateKey not stored"));
    assert.ok(
      f
        .at(-1)!
        .message.includes(
          "hq setup app link --purpose replicator --repository acme/hq",
        ),
    );
  });

  it("does not print a stored value: it is only ever given names", async () => {
    const dir = repoWithManifest();
    const secret = "PRIVATE-KEY-VALUE-42";
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () => stored(names.appId, names.privateKey),
      env: {
        GITHUB_REPOSITORY: "acme/source",
        [names.privateKey]: secret,
      },
    });
    assert.ok(!JSON.stringify(f).includes(secret));
  });

  it("notes a failure to read the stored names instead of failing the report", async () => {
    const dir = repoWithManifest();
    const f = await doctorOf(dir, [entry()], {
      storedNames: async () => {
        throw new Error("state token is not set");
      },
    });
    assert.ok(
      f
        .map((x) => x.message)
        .includes(
          "replica hq: App values not checked (the stored names could not be read: state token is not set)",
        ),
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
    assert.equal(f.length, 1);
    assertParts(f[0]!, {
      level: "skew",
      files: ["orchestrator.config.ts"],
    });
    assert.equal(f[0]!.files!.length, 1);
    assert.ok(f[0]!.message.includes("is this repository"), f[0]!.message);
    assert.equal(report.ok, false);
  });

  it("reports a missing manifest as a skew and skips that replica's other lines", async () => {
    const dir = tempDir("replicas-none-");
    const f = await doctorOf(dir, [entry()]);
    assert.equal(f.length, 1);
    assertParts(f[0], { level: "skew" });
    assert.ok(f[0]!.message.includes("is not in this repository"));
  });

  it("adds nothing for a repository that declares no replica", async () => {
    const dir = repoWithManifest();
    assert.deepEqual(await doctorOf(dir, undefined), []);
    assert.deepEqual(
      replicaFindings([], "orchestrator.config.ts", { dir, env: {} }),
      [],
    );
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
    assert.equal(code, 1);
    assert.ok(out.join("\n").includes("orchestrator.config.ts does not load"));
  });
});
