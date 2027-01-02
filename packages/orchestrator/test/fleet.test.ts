import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import { assertMemberAllowed } from "../src/container/container-input.ts";
import {
  cachedFetch,
  commitShaRequest,
  readFleet,
  readFleetFile,
} from "../src/fleet/read.ts";
import { parseDevcontainer } from "../src/fleet/parse-devcontainer.ts";
import {
  assignSshPorts,
  detectFileKind,
  FleetSchema,
  normaliseRepoUrl,
  POD_DEFAULTS,
  sshPortAssignments,
} from "../src/schema/fleet.ts";
import { formatIssues } from "../src/validate/issues.ts";
import { fleetCrossCheck, validateFile } from "../src/validate/validate.ts";
import { planPod } from "../src/plan/plan.ts";
import { fakeGithub, type FakeGithub } from "./helpers/fake-github.ts";

/**
 * The FLEET file: `version: 1` identifies the host-level format, the host is
 * a ref (a path or a repository reference) or inline,
 * every enabled repo's dev-container file is read at its ref through the
 * GitHub contents API (branch → sha first, then the file AT THE SHA), and
 * `access` is REQUIRED per entry because the fleet file is the host owner's
 * — a repo cannot grant itself a host.
 *
 * Every GitHub call goes through `host-ref.ts`'s `fetchText` seam, faked
 * here (`helpers/fake-github.ts`); nothing in this suite touches the network.
 */
const HOST_FIXTURE = path.join(
  import.meta.dirname,
  "fixtures",
  "manifests",
  "hosts",
  "acme-hel1.yml",
);
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

const BASELINE = `version: 1
host: ./hosts/acme-hel1.yml
repos:
  - url: https://github.com/acme/web
    ref: main
    access:
      github:
        org: acme
  - url: acme/api
    ref: ${SHA_C}
    devcontainer: .devcontainer/api/devcontainer.json
    access:
      github:
        users: [alice, bob]
`;

/**
 * Writes a fleet file into a temp dir with the fixture host beside it. The
 * host names a `podTag` of its own, so the report carries only what a test is
 * about (`ownTag: false` keeps the fixture as it is, pods on the host's tag).
 */
function fleetDir(
  text: string,
  { ownTag = true }: { ownTag?: boolean } = {},
): { dir: string; file: string } {
  const dir = tempDir("fleet-");
  fs.mkdirSync(path.join(dir, "hosts"));
  const host = fs.readFileSync(HOST_FIXTURE, "utf8");
  fs.writeFileSync(
    path.join(dir, "hosts", "acme-hel1.yml"),
    ownTag
      ? host.replace(
          "    tag: tag:dev\n",
          "    tag: tag:dev\n    podTag: tag:dev-pod\n",
        )
      : host,
  );
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(file, text);
  return { dir, file };
}

function github() {
  // Bare files on purpose: the pins below prove the seam REPORTS an
  // invalid file by name (a file with only a name has no container); `githubValid`
  // is the pair that resolves, for the validate-OK pins.
  return fakeGithub({
    "acme/web": {
      branches: { main: SHA_A, develop: SHA_B },
      files: { ".devcontainer/devcontainer.json": '{ "name": "web" }' },
    },
    "acme/api": {
      shas: [SHA_C],
      files: {
        ".devcontainer/api/devcontainer.json": '{ "name": "api" }',
      },
    },
  });
}

/** The smallest dev-container file the reader resolves: an image and one labelled port. */
const WEB_FILE =
  '{ "image": "acme/web", "forwardPorts": [3000], "portsAttributes": { "3000": { "label": "web" } }, "customizations": { "orchestrator": { "ports": { "web": { "auth": "none" } } } } }';
const API_FILE =
  '{ "image": "acme/api", "forwardPorts": [4000], "portsAttributes": { "4000": { "label": "api" } }, "customizations": { "orchestrator": { "ports": { "api": { "auth": "none" } } } } }';

function githubValid() {
  return fakeGithub({
    "acme/web": {
      branches: { main: SHA_A, develop: SHA_B },
      files: { ".devcontainer/devcontainer.json": WEB_FILE },
    },
    "acme/api": {
      shas: [SHA_C],
      files: { ".devcontainer/api/devcontainer.json": API_FILE },
    },
  });
}

describe("schema/fleet.ts", () => {
  const parse = (text: string) => FleetSchema.safeParse(yaml.parse(text));
  const issues = (text: string) => {
    const r = parse(text);
    if (r.success) throw new Error("expected a refusal");
    return formatIssues(r.error.issues);
  };

  it("accepts the baseline, defaulting devcontainer, enabled and sync", () => {
    const r = parse(BASELINE);
    assert.equal(r.success, true);
    if (!r.success) return;
    assertParts(r.data.repos[0], {
      devcontainer: ".devcontainer/devcontainer.json",
      enabled: true,
      access: { ssh: { keySource: "github-keys" } },
    });
    assert.deepEqual(r.data.sync, {});
  });

  it("`gateway` is not a key any more (it flagged the retired gateway's served repository): a file carrying it is refused", () => {
    for (const value of [true, false]) {
      const doc = yaml.parse(BASELINE);
      doc.repos[0].gateway = value;
      const r = FleetSchema.safeParse(doc);
      assert.equal(r.success, false);
      if (!r.success) assert.match(formatIssues(r.error.issues), /gateway/);
    }
  });

  it("normalises both url spellings to one identity (https URL, .git, trailing slash, bare slug)", () => {
    const expected = {
      url: "https://github.com/acme/web",
      slug: "acme/web",
      owner: "acme",
      name: "web",
    };
    for (const s of [
      "https://github.com/acme/web",
      "https://github.com/acme/web.git",
      "https://github.com/acme/web/",
      "acme/web",
    ])
      assert.deepEqual(normaliseRepoUrl(s), expected);
    for (const bad of [
      "http://github.com/acme/web",
      "git@github.com:acme/web.git",
      "https://gitlab.com/acme/web",
      "web",
      "acme/web/extra",
    ])
      assert.equal(normaliseRepoUrl(bad), null);
    assert.ok(
      issues(BASELINE.replace("acme/api", "git@github.com:acme/api")).includes(
        "repos[1].url: a GitHub repository as `https://github.com/<owner>/<name>` or `<owner>/<name>`",
      ),
    );
  });

  it("refuses the same repository listed twice, whichever spelling", () => {
    assert.ok(
      issues(
        BASELINE.replace(
          "url: acme/api",
          "url: https://github.com/acme/web.git",
        ),
      ).includes("repos[1].url: `acme/web` is already listed at repos[0]"),
    );
  });

  it("`access` is REQUIRED per entry, and `access.github` inside it", () => {
    const noAccess = BASELINE.replace(
      "    access:\n      github:\n        users: [alice, bob]\n",
      "",
    );
    assert.match(
      issues(noAccess),
      /repos\[1\]\.access: Invalid input: expected object/,
    );
    const emptyAccess = BASELINE.replace(
      "    access:\n      github:\n        users: [alice, bob]\n",
      "    access: {}\n",
    );
    assert.ok(
      issues(emptyAccess).includes(
        "repos[1].access.github: a fleet entry's `access.github` names who may hold a container on this host (`org` or `users`); it cannot be omitted",
      ),
    );
    const emptyGithub = BASELINE.replace(
      "      github:\n        users: [alice, bob]\n",
      "      github: {}\n",
    );
    assert.ok(
      issues(emptyGithub).includes("`access.github` needs `org` or `users`"),
    );
  });

  it("host is a ref in either form or an inline spec — nothing else", () => {
    for (const ref of [
      "./hosts/acme-hel1.yml",
      "repo:acme/hosts@v1:hosts/acme.yml",
    ])
      assert.equal(
        parse(BASELINE.replace("./hosts/acme-hel1.yml", ref)).success,
        true,
      );
    const inline = BASELINE.replace(
      "host: ./hosts/acme-hel1.yml",
      `host:\n${fs
        .readFileSync(HOST_FIXTURE, "utf8")
        .split("\n")
        .filter((l) => l && !l.startsWith("#"))
        .map((l) => `  ${l}`)
        .join("\n")}`,
    );
    const r = parse(inline);
    assert.equal(r.success, true);
    if (
      r.success &&
      r.data.host !== undefined &&
      typeof r.data.host !== "string"
    )
      assert.equal(r.data.host.id, "acme-hel1");
    assert.ok(
      issues(
        BASELINE.replace("./hosts/acme-hel1.yml", "hosts/acme-hel1.yml"),
      ).includes(
        "host: one of `./hosts/<name>.yml`, `repo:<owner>/<repo>@<ref>:<path>.yml`",
      ),
    );
    // Both arms abort (an object missing most of the spec): the message
    // names the arm the input's type selects and lists that arm's issues.
    assert.ok(
      issues(
        BASELINE.replace("./hosts/acme-hel1.yml", "{ id: bad_id }"),
      ).includes(
        "host: as an inline host spec — id: lower-case letters, digits and single hyphens; ingress: Invalid input: expected object, received undefined; machine: Invalid input: expected object, received undefined;",
      ),
    );
    // One bad field in an otherwise complete inline spec: zod forwards that
    // arm's issue with its full path.
    assert.match(
      issues(inline.replace("location: hel1", "location: Hel_1")),
      /host\.machine\.hetzner\.location: /,
    );
    assert.ok(
      issues(BASELINE.replace("./hosts/acme-hel1.yml", "42")).includes(
        "host: `host` is a host ref (`./hosts/<name>.yml`, `repo:<owner>/<repo>@<ref>:<path>.yml`) or an inline host spec",
      ),
    );
  });

  it("refuses a bad ref, a bad devcontainer path, a bad cron, an unknown key, a non-2 version", () => {
    assert.ok(
      issues(BASELINE.replace("ref: main", "ref: 'feature branch'")).includes(
        "repos[0].ref: a branch or tag name, or a 40-character commit sha",
      ),
    );
    assert.ok(
      issues(BASELINE.replace("ref: main", "ref: -bad")).includes(
        "repos[0].ref:",
      ),
    );
    assert.ok(
      issues(
        BASELINE.replace(
          ".devcontainer/api/devcontainer.json",
          "/abs/devcontainer.json",
        ),
      ).includes("repos[1].devcontainer: a repo-relative path to a .json file"),
    );
    assert.ok(
      issues(
        BASELINE.replace(
          ".devcontainer/api/devcontainer.json",
          "../up/devcontainer.json",
        ),
      ).includes("repos[1].devcontainer:"),
    );
    assert.ok(
      issues(`${BASELINE}sync:\n  schedule: daily\n`).includes(
        "sync.schedule: a five-field cron expression, e.g. `0 6 * * *`",
      ),
    );
    assert.equal(
      parse(`${BASELINE}sync:\n  schedule: "0 6 * * 1-5"\n`).success,
      true,
    );
    assert.ok(
      issues(`${BASELINE}teardown: {}\n`).includes(
        'Unrecognized key: "teardown"',
      ),
    );
    assert.ok(
      issues(BASELINE.replace("version: 1", "version: 3")).includes("version:"),
    );
    assert.ok(
      issues(BASELINE.replace("repos:\n", "repos: []\nx:\n")).includes(
        "repos:",
      ),
    );
  });

  it("checks a tailscale hostname template with no port context", () => {
    const withTs = BASELINE.replace(
      "        org: acme\n",
      "        org: acme\n      tailscale:\n        hostname: '{port:web}-{user}'\n",
    );
    assert.ok(
      issues(withTs).includes(
        "repos[0].access.tailscale.hostname: unknown placeholder(s) {port:web}",
      ),
    );
    assert.equal(
      parse(withTs.replace("{port:web}-{user}", "dev-{user}")).success,
      true,
    );
  });

  it("detectFileKind accepts fleet documents only", () => {
    assert.equal(detectFileKind({ version: 1 }), "fleet");
    assert.equal(detectFileKind({ version: "1" }), null);
    assert.equal(detectFileKind({}), null);
    assert.equal(detectFileKind(null), null);
    assert.equal(detectFileKind([]), null);
  });
});

describe("fleet/read.ts", () => {
  it("reads a valid fleet: host relative to the fleet file, branch → sha, file AT the sha, pinned sha as-is", async () => {
    const { file } = fleetDir(BASELINE);
    const gh = github();
    const r = await readFleetFile(file, {
      resolvers: {
        fetchText: gh.fetchText,
        env: { FACTORY_GITHUB_TOKEN: "ghp_t" },
      },
    });
    assert.equal(r.host.spec.id, "acme-hel1");
    assert.equal(
      r.host.source,
      path.join(path.dirname(file), "hosts", "acme-hel1.yml"),
    );
    assert.deepEqual(r.skipped, []);
    assert.deepEqual(
      r.repos.map((x) => ({ ...x, devcontainer: undefined })),
      [
        {
          kind: "container",
          url: "https://github.com/acme/web",
          slug: "acme/web",
          ref: "main",
          sha: SHA_A,
          devcontainerPath: ".devcontainer/devcontainer.json",
          devcontainerText: '{ "name": "web" }',
          devcontainer: undefined,
        },
        {
          kind: "container",
          url: "https://github.com/acme/api",
          slug: "acme/api",
          ref: SHA_C,
          sha: SHA_C,
          devcontainerPath: ".devcontainer/api/devcontainer.json",
          devcontainerText: '{ "name": "api" }',
          devcontainer: undefined,
        },
      ],
    );
    // No `pod:` → no pod, no ssh ports: the single-container shape.
    assert.equal(r.pod, undefined);
    assert.equal(
      r.repos.every((x) => x.sshPort === undefined),
      true,
    );
    // Three calls, not four: the pinned sha needs no commits lookup, and the
    // contents call is made at the SHA, never at the branch name.
    assert.deepEqual(
      gh.calls.map((c) => c.url),
      [
        "https://api.github.com/repos/acme/web/commits/main",
        `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_A}`,
        `https://api.github.com/repos/acme/api/contents/.devcontainer/api/devcontainer.json?ref=${SHA_C}`,
      ],
    );
    // The commits call asks for the bare sha; every call carries the token.
    assert.deepEqual(gh.calls[0]!.headers, {
      Accept: "application/vnd.github.sha",
      "X-GitHub-Api-Version": "2022-11-28",
      Authorization: "Bearer ghp_t",
    });
    assert.equal(
      gh.calls[1]!.headers.Accept,
      "application/vnd.github.raw+json",
    );
    assert.equal(
      gh.calls.every((c) => c.headers.Authorization === "Bearer ghp_t"),
      true,
    );
  });

  it("never sends a bearer without FACTORY_GITHUB_TOKEN", () => {
    const { headers } = commitShaRequest(
      { owner: "acme", name: "web" },
      "feat/x y",
      {},
    );
    assert.equal(headers.Authorization, undefined);
    assert.equal(
      commitShaRequest({ owner: "acme", name: "web" }, "feat/x y", {}).url,
      "https://api.github.com/repos/acme/web/commits/feat%2Fx%20y",
    );
  });

  /** An unreadable entry is carried as an INVALID read (its error by name), never a throw: `validate` refuses the fleet and `fleet sync` still converges the other repos. */
  const invalidOf = async (
    file: string,
    fetchText: FakeGithub["fetchText"],
    slug: string,
  ) => {
    const read = await readFleetFile(file, {
      resolvers: { fetchText, env: {} },
    });
    const r = read.repos.find((x) => x.slug === slug)!;
    assert.equal(r.devcontainer.status, "invalid");
    if (r.devcontainer.status !== "invalid") throw new Error("unreachable");
    return { read, errors: r.devcontainer.errors, r };
  };

  it("a repo with no dev-container file at its ref is an invalid entry naming the path, the ref and the sha", async () => {
    const { file } = fleetDir(
      BASELINE.replace(
        ".devcontainer/api/devcontainer.json",
        ".devcontainer/missing.json",
      ),
    );
    const { errors, r } = await invalidOf(file, github().fetchText, "acme/api");
    assert.ok(
      errors[0]?.includes(
        `fleet repo \`acme/api\`: no \`.devcontainer/missing.json\` at ref \`${SHA_C}\` — every fleet repo carries its dev-container file at the pinned ref`,
      ),
    );
    assert.equal(r.sha, SHA_C);
    const { file: branchFile } = fleetDir(
      BASELINE.replace("ref: main", "ref: develop"),
    );
    const gh2 = fakeGithub({
      "acme/web": { branches: { develop: SHA_B }, files: {} },
      "acme/api": {
        shas: [SHA_C],
        files: { ".devcontainer/api/devcontainer.json": "{}" },
      },
    });
    const b = await invalidOf(branchFile, gh2.fetchText, "acme/web");
    assert.ok(
      b.errors[0]?.includes(
        `fleet repo \`acme/web\`: no \`.devcontainer/devcontainer.json\` at ref \`develop\` (${SHA_B})`,
      ),
    );
    // The other entry was still read.
    assert.deepEqual(
      b.read.repos.map((x) => x.slug),
      ["acme/web", "acme/api"],
    );
  });

  it("a branch that does not exist is an invalid entry from the commits lookup, by name", async () => {
    const { file } = fleetDir(BASELINE.replace("ref: main", "ref: nope"));
    const { errors, r } = await invalidOf(file, github().fetchText, "acme/web");
    assert.ok(
      errors[0]?.includes(
        "fleet repo `acme/web`: cannot resolve ref `nope` to a commit (GET https://api.github.com/repos/acme/web/commits/nope → HTTP 404",
      ),
    );
    assert.equal(r.sha, "");
  });

  it("a commits answer that is not a sha is refused rather than used as one", async () => {
    const { file } = fleetDir(BASELINE);
    const { errors } = await invalidOf(
      file,
      async () => '{"sha":"…"}',
      "acme/web",
    );
    assert.ok(
      errors[0]?.includes(
        'resolving ref `main` returned `{"sha":"…"}`, not a commit sha',
      ),
    );
  });

  it("`enabled: false` entries are skipped — listed, never fetched", async () => {
    const { file } = fleetDir(
      BASELINE.replace(
        "    ref: main\n",
        "    ref: main\n    enabled: false\n",
      ),
    );
    const gh = github();
    const r = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    assert.deepEqual(r.skipped, ["acme/web"]);
    assert.deepEqual(
      r.repos.map((x) => x.slug),
      ["acme/api"],
    );
    assert.deepEqual(
      gh.calls.map((c) => c.url),
      [
        `https://api.github.com/repos/acme/api/contents/.devcontainer/api/devcontainer.json?ref=${SHA_C}`,
      ],
    );
  });

  it("caches per run by URL: a shared cache makes the second read free; a failure is not cached", async () => {
    const { file } = fleetDir(BASELINE);
    const gh = github();
    const cache = new Map<string, Promise<string>>();
    await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
      cache,
    });
    await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
      cache,
    });
    assert.equal(gh.calls.length, 3);
    let n = 0;
    const flaky = cachedFetch(async () => {
      n += 1;
      if (n === 1) throw new Error("boom");
      return "ok";
    }, new Map());
    await assert.rejects(flaky("u", {}), { message: /boom/ });
    assert.equal(await flaky("u", {}), "ok");
    assert.equal(await flaky("u", {}), "ok");
    assert.equal(n, 2);
  });

  it("a host with a tools server gives it to the agents of every pod (`gateway.tools`)", async () => {
    const host = yaml.parse(fs.readFileSync(HOST_FIXTURE, "utf8")) as {
      dns: { zones: string[] };
    };
    const gateway = {
      host: `gateway.${host.dns.zones[0]}`,
      imageTag: "v4.2.2",
      defaultManagers: ["alice"],
    };
    const tools = { host: `tools.${host.dns.zones[0]}` };
    const read = async (gateway: object) =>
      (
        await readFleet(
          FleetSchema.parse({
            ...(yaml.parse(BASELINE) as object),
            host: { ...host, gateway },
            pod: {},
          }),
          {
            baseDir: "/nowhere",
            label: "x",
            resolvers: { fetchText: githubValid().fetchText, env: {} },
          },
        )
      ).repos.map((r) => {
        if (r.devcontainer.status !== "resolved") return r.devcontainer.status;
        const { manifest } = r.devcontainer;
        // Every verb judges the entry once more: what the host added needs no line in the fleet file.
        assertMemberAllowed(manifest, {
          path: "/nowhere/factory.yml",
          slug: r.slug,
          url: r.url,
          ref: r.ref,
          sha: "0".repeat(40),
          devcontainerPath: "x",
          allow: r.allow,
        });
        return manifest.agents.http.map((h) => h.name);
      });
    assert.ok(!(await read(gateway)).flat().includes("team-tools"));
    const members = await read({ ...gateway, tools });
    assert.equal(members.length, 2);
    for (const m of members) assert.ok(m.includes("team-tools"));
  });

  it("the host may be inline, a `repo:` ref through the same fetch seam, or an already-loaded spec", async () => {
    const hostText = fs.readFileSync(HOST_FIXTURE, "utf8");
    const fleet = FleetSchema.parse({
      ...(yaml.parse(BASELINE) as object),
      host: yaml.parse(hostText),
    });
    const gh = github();
    const inline = await readFleet(fleet, {
      baseDir: "/nowhere",
      label: "/nowhere/factory.yml",
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    assert.equal(inline.host.spec.id, "acme-hel1");
    assert.equal(inline.host.source, "/nowhere/factory.yml (inline host)");

    const viaRepo = FleetSchema.parse({
      ...(yaml.parse(BASELINE) as object),
      host: "repo:acme/hosts@v1:hosts/acme.yml",
    });
    const calls: string[] = [];
    const r = await readFleet(viaRepo, {
      baseDir: "/nowhere",
      label: "x",
      resolvers: {
        env: {},
        fetchText: async (url, headers) => {
          calls.push(url);
          if (url.includes("/repos/acme/hosts/")) return hostText;
          return gh.fetchText(url, headers);
        },
      },
    });
    assert.equal(r.host.source, "acme/hosts@v1:hosts/acme.yml");
    assert.equal(
      calls[0],
      "https://api.github.com/repos/acme/hosts/contents/hosts/acme.yml?ref=v1",
    );

    const preloaded = await readFleet(viaRepo, {
      baseDir: "/nowhere",
      label: "x",
      resolvers: { fetchText: gh.fetchText, env: {} },
      host: { spec: inline.host.spec, source: "given" },
    });
    assert.equal(preloaded.host.source, "given");
    assert.deepEqual(
      gh.calls.filter((c) => c.url.includes("acme/hosts")),
      [],
    );
  });

  it("the devcontainer seam PARSES: a file with no container is invalid by name, and the injected parser receives text, slug, sha, path plus the entry's access, url and the fleet's host ref", async () => {
    const bare = parseDevcontainer({
      text: "{}",
      slug: "a/b",
      sha: SHA_A,
      path: "p",
    });
    assert.equal(bare.status, "invalid");
    if (bare.status === "invalid")
      assert.ok(bare.errors.join("\n").includes("the file names no container"));
    const { file } = fleetDir(BASELINE);
    const gh = github();
    const byDefault = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    // The fake repos carry a name and nothing else: invalid, with the repo named in the label.
    for (const r of byDefault.repos) {
      assert.equal(r.devcontainer.status, "invalid");
      if (r.devcontainer.status === "invalid")
        assert.ok(
          r.devcontainer.errors
            .join("\n")
            .includes("the file names no container"),
        );
    }
    const seen: unknown[] = [];
    const wired = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
      parseDevcontainer: (input) => {
        seen.push(input);
        return {
          status: "resolved",
          manifest: JSON.parse(input.text),
          warnings: [],
        };
      },
    });
    assert.deepEqual(seen, [
      {
        text: '{ "name": "web" }',
        slug: "acme/web",
        sha: SHA_A,
        path: ".devcontainer/devcontainer.json",
        access: { github: { org: "acme" }, ssh: { keySource: "github-keys" } },
        url: "https://github.com/acme/web",
        hostRef: "./hosts/acme-hel1.yml",
        imageNamespace: "ghcr.io/clankerlabs",
        files: undefined,
      },
      {
        text: '{ "name": "api" }',
        slug: "acme/api",
        sha: SHA_C,
        path: ".devcontainer/api/devcontainer.json",
        access: {
          github: { users: ["alice", "bob"] },
          ssh: { keySource: "github-keys" },
        },
        url: "https://github.com/acme/api",
        hostRef: "./hosts/acme-hel1.yml",
        imageNamespace: "ghcr.io/clankerlabs",
        files: undefined,
      },
    ]);
    assert.deepEqual(wired.repos[0]!.devcontainer, {
      status: "resolved",
      manifest: { name: "web" },
      warnings: [],
    });
  });

  it("a complete devcontainer.json in a fleet repo resolves to a manifest carrying the ENTRY's access and url and the fleet's host ref", async () => {
    const { file } = fleetDir(BASELINE);
    const gh = fakeGithub({
      "acme/web": {
        branches: { main: SHA_A },
        files: {
          ".devcontainer/devcontainer.json": JSON.stringify({
            image: "ghcr.io/acme/web:factory",
            forwardPorts: [3000],
            portsAttributes: { "3000": { label: "web" } },
            postCreateCommand: "npm ci",
            customizations: {
              orchestrator: {
                image: { base: "ghcr.io/clankerlabs/factory-base:6" },
              },
            },
          }),
        },
      },
      "acme/api": {
        shas: [SHA_C],
        files: {
          ".devcontainer/api/devcontainer.json": '{ "image": "acme/api" }',
        },
      },
    });
    const read = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    const web = read.repos.find((r) => r.slug === "acme/web")!.devcontainer;
    assert.equal(web.status, "resolved");
    if (web.status === "resolved") {
      assert.deepEqual(web.manifest.repo, {
        name: "web",
        url: "https://github.com/acme/web",
        defaultBranch: "main",
        path: "/home/developer/web",
        user: "developer",
      });
      assert.equal(web.manifest.host.ref, "./hosts/acme-hel1.yml");
      assert.deepEqual(web.manifest.access.github, { org: "acme" });
      assert.equal(web.manifest.image.ref, "ghcr.io/acme/web:factory");
      assert.deepEqual(web.manifest.ports, [
        {
          port: 3000,
          name: "web",
          public: false,
          default: true,
          pathRouted: false,
          watchdog: true,
        },
      ]);
      assert.deepEqual(web.manifest.hooks.provision, ["npm ci"]);
    }
  });
});

describe("validate accepts fleet YAML and devcontainer JSON only", () => {
  it("refuses a `version: 1` file that is not a fleet by the fleet's own keys", async () => {
    const { file } = fleetDir(
      "version: 1\nrepo:\n  name: old-app\nhost:\n  ref: ./hosts/dev-host.yml\n",
    );
    const r = await validateFile(file);
    assert.equal(r.ok, false);
    assert.ok(r.errors[0]?.includes('Unrecognized key: "repo"'));
  });

  it("rejects unsupported fleet versions", async () => {
    const { file } = fleetDir(BASELINE.replace("version: 1", "version: 3"));
    const r = await validateFile(file);
    assert.equal(r.ok, false);
    assert.ok(r.errors[0]?.includes("is not a supported configuration file"));
  });
});

describe("orchestrator validate <factory.yml>", () => {
  // `--offline` is the only way the CLI avoids the network (the seam is not
  // a flag); the online cases reach `validateFile` with the fake directly.
  const cli = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(args, {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: {},
    });
    return { code, out, err };
  };

  it("warns, offline and online, while the host's pods share its tailnet tag, and not once the host names a podTag", async () => {
    const shared = fleetDir(BASELINE, { ownTag: false });
    const sharedOffline = await cli(["validate", shared.file, "--offline"]);
    assert.equal(sharedOffline.code, 0);
    assert.ok(
      sharedOffline.err
        .join("\n")
        .includes("access.tailscale.podTag is not set"),
    );
    const online = await validateFile(shared.file, {
      resolvers: { fetchText: githubValid().fetchText, env: {} },
    });
    assert.ok(
      online.warnings
        .join("\n")
        .includes("setup tailnet-policy --host acme-hel1 --check"),
    );
    const own = fleetDir(BASELINE);
    const ownOffline = await cli(["validate", own.file, "--offline"]);
    assert.ok(!ownOffline.err.join("\n").includes("podTag"));
  });

  it("reports the fleet online: host, N repos, each resolved sha; an invalid file is the fleet's error", async () => {
    const { file } = fleetDir(BASELINE);
    // The bare files: every entry's error, by repo — the fleet is NOT ok.
    const bare = await validateFile(file, {
      resolvers: { fetchText: github().fetchText, env: {} },
    });
    assert.equal(bare.ok, false);
    assert.ok(bare.errors.join("\n").includes("the file names no container"));
    const gh = githubValid();
    const r = await validateFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    assert.equal(r.kind, "fleet");
    if (r.kind !== "fleet") throw new Error("unreachable");
    assert.equal(r.ok, true);
    // Per-repo cross-check warnings, attributed: the images have no pull
    // token (fine only if public). No one-domain warning: the default
    // templates carry `{repo}` and render a different name per repo.
    assert.equal(r.warnings.length, 2);
    assert.ok(
      r.warnings[0]!.includes(
        "acme/web: image.ref `ghcr.io/acme/web-dev:latest` has no pull token",
      ),
      r.warnings[0]!,
    );
    assert.ok(
      r.warnings[1]!.includes(
        "acme/api: image.ref `ghcr.io/acme/api-dev:latest` has no pull token",
      ),
      r.warnings[1]!,
    );
    assert.equal(r.host?.id, "acme-hel1");
    assert.deepEqual(r.repos, [
      {
        url: "https://github.com/acme/web",
        slug: "acme/web",
        ref: "main",
        sha: SHA_A,
        devcontainerPath: ".devcontainer/devcontainer.json",
        kind: "container",
        sshPort: null,
        source: "explicit",
      },
      {
        url: "https://github.com/acme/api",
        slug: "acme/api",
        ref: SHA_C,
        sha: SHA_C,
        devcontainerPath: ".devcontainer/api/devcontainer.json",
        kind: "container",
        sshPort: null,
        source: "explicit",
      },
    ]);
    // The read (with the file text) rides along for `fleet sync`; the report's own
    // rows never carry the text.
    assert.equal(r.read?.repos[0]?.devcontainerText, WEB_FILE);
    assert.ok(!JSON.stringify(r.repos).includes("image"));
  });

  it("a missing dev-container file is an error naming the path and ref, exit 1", async () => {
    const { file } = fleetDir(
      BASELINE.replace(
        ".devcontainer/api/devcontainer.json",
        ".devcontainer/nope.json",
      ),
    );
    const gh = githubValid();
    const r = await validateFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    assert.equal(r.ok, false);
    assert.equal(r.errors.length, 1);
    assert.ok(
      r.errors[0]!.includes(
        `no \`.devcontainer/nope.json\` at ref \`${SHA_C}\``,
      ),
      r.errors[0]!,
    );
  });

  it("--offline skips every fetch with a warning and still exits 0; the text report lists the entries", async () => {
    const { file } = fleetDir(
      BASELINE.replace(
        "    ref: main\n",
        "    ref: main\n    enabled: false\n",
      ),
    );
    const r = await cli(["validate", file, "--offline"]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.err, [
      "warning: 1 repo(s) not fetched (--offline): refs unresolved, dev-container files unread",
    ]);
    assert.equal(
      r.out.join("\n"),
      [
        `${file}: fleet OK (host acme-hel1 from ${path.join(path.dirname(file), "hosts", "acme-hel1.yml")}), 1 repo(s):`,
        `  acme/api@${SHA_C} (.devcontainer/api/devcontainer.json, not fetched)`,
        "  acme/web (enabled: false, skipped)",
      ].join("\n"),
    );
  });

  it("--offline with a repo: host skips the host too, with its own warning", async () => {
    const { file } = fleetDir(
      BASELINE.replace(
        "./hosts/acme-hel1.yml",
        "repo:acme/hosts@v1:hosts/acme.yml",
      ),
    );
    const r = await cli(["validate", file, "--offline"]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.err, [
      "warning: 2 repo(s) not fetched (--offline): refs unresolved, dev-container files unread",
      "warning: host `repo:acme/hosts@v1:hosts/acme.yml` needs the network; not resolved (--offline)",
    ]);
    assert.ok(r.out.join("\n").includes(`${file}: fleet OK, 2 repo(s):`));
  });

  it("--json carries kind, host, stack and the repos (the workflow's reader needs no second shape)", async () => {
    const { file } = fleetDir(BASELINE);
    const r = await cli(["validate", file, "--offline", "--json"]);
    assert.equal(r.code, 0);
    const report = JSON.parse(r.out.join(""));
    assert.deepEqual(report, {
      kind: "fleet",
      pod: false,
      ok: true,
      errors: [],
      warnings: [
        "2 repo(s) not fetched (--offline): refs unresolved, dev-container files unread",
      ],
      notes: [],
      host: "acme-hel1",
      zone: null,
      terraform: [],
      repos: [
        {
          url: "https://github.com/acme/web",
          slug: "acme/web",
          ref: "main",
          sha: "",
          devcontainerPath: ".devcontainer/devcontainer.json",
          kind: "container",
          sshPort: null,
          source: "explicit",
        },
        {
          url: "https://github.com/acme/api",
          slug: "acme/api",
          ref: SHA_C,
          sha: "",
          devcontainerPath: ".devcontainer/api/devcontainer.json",
          kind: "container",
          sshPort: null,
          source: "explicit",
        },
      ],
      skipped: [],
      stack: report.stack,
    });
    assert.deepEqual(report.stack, {
      provider: "orchestrator",
      name: "acme-hosts/acme-hel1",
      backendUrl: report.stack.backendUrl,
    });
    assert.ok(
      report.stack.backendUrl.includes("1234567890abcdef1234567890abcdef"),
      report.stack.backendUrl,
    );
  });

  it("--host <id> / <path> / <ref> override the fleet's own host, as every verb's --host does", async () => {
    const { file, dir } = fleetDir(
      BASELINE.replace(
        "./hosts/acme-hel1.yml",
        "repo:acme/hosts@v1:hosts/other.yml",
      ),
    );
    const byPath = await cli([
      "validate",
      file,
      "--offline",
      "--host",
      path.join(dir, "hosts", "acme-hel1.yml"),
    ]);
    assert.equal(byPath.code, 0);
    assert.ok(byPath.out.join("\n").includes("fleet OK (host acme-hel1 from"));
    const byRef = await cli([
      "validate",
      file,
      "--offline",
      "--host",
      "./hosts/acme-hel1.yml",
    ]);
    assert.equal(byRef.code, 0);
    assert.ok(byRef.out.join("\n").includes("fleet OK (host acme-hel1 from"));
    const badRef = await cli([
      "validate",
      file,
      "--offline",
      "--host",
      "hosts/acme-hel1.yml",
    ]);
    assert.equal(badRef.code, 1);
  });

  it("a schema refusal exits 1 with the issue lines", async () => {
    const { file } = fleetDir(
      BASELINE.replace("    access:\n      github:\n        org: acme\n", ""),
    );
    const r = await cli(["validate", file, "--offline"]);
    assert.equal(r.code, 1);
    assert.ok(
      r.err
        .join("\n")
        .includes("repos[0].access: Invalid input: expected object"),
    );
  });
});

// ── the pod ─────────────────────────────────────────

/** The baseline as a POD fleet: `pod:` present, plus a workspace entry. */
const POD = `version: 1
host: ./hosts/acme-hel1.yml
pod:
  default: acme/api
repos:
  - url: https://github.com/acme/web
    ref: main
    access:
      github:
        org: acme
  - url: acme/api
    ref: ${SHA_C}
    devcontainer: .devcontainer/api/devcontainer.json
    access:
      github:
        users: [alice, bob]
  - url: acme/docs
    ref: main
    devcontainer: false
    access:
      github:
        org: acme
`;

/** The same fleet with the memory ceiling a pod fleet is asked to name. */
const POD_LIMITED = POD.replace(
  "pod:\n  default: acme/api\n",
  "pod:\n  default: acme/api\n  limits: { memory: 4g }\n",
);

function githubPod() {
  return fakeGithub({
    "acme/web": {
      branches: { main: SHA_A, develop: SHA_B },
      files: { ".devcontainer/devcontainer.json": WEB_FILE },
    },
    "acme/api": {
      shas: [SHA_C],
      files: { ".devcontainer/api/devcontainer.json": API_FILE },
    },
    // A workspace repo: branches only — the reader must never ask for a file.
    "acme/docs": { branches: { main: SHA_B } },
  });
}

describe("schema/fleet.ts — the pod", () => {
  const parse = (text: string) => FleetSchema.safeParse(yaml.parse(text));
  const issues = (text: string) => {
    const r = parse(text);
    if (r.success) throw new Error("expected a refusal");
    return formatIssues(r.error.issues);
  };

  it("`pod.siblings` (default true) and `repos[].pod.sibling` (default true) are the sibling policy; both take `false`; nothing else is accepted there", () => {
    const on = parse(POD);
    assert.equal(on.success, true);
    if (!on.success) return;
    assert.equal(on.data.pod?.siblings, true);
    assert.deepEqual(
      on.data.repos.map((r) => r.pod?.sibling),
      [undefined, undefined, undefined],
    );
    const off = parse(
      POD.replace(
        "pod:\n  default: acme/api",
        "pod:\n  default: acme/api\n  siblings: false",
      ).replace(
        "    ref: main\n    access:\n      github:\n        org: acme\n  - url: acme/api",
        "    ref: main\n    pod: { sibling: false }\n    access:\n      github:\n        org: acme\n  - url: acme/api",
      ),
    );
    assert.equal(off.success, true);
    if (!off.success) return;
    assert.equal(off.data.pod?.siblings, false);
    assert.deepEqual(off.data.repos[0]!.pod, { sibling: false });
    assert.ok(
      issues(
        POD.replace(
          "pod:\n  default: acme/api",
          "pod:\n  default: acme/api\n  siblings: yes-please",
        ),
      ).includes("pod.siblings"),
    );
  });

  it("`pod.sudo`, `pod.tailnet` and `pod.limits` (2026-12): optional, closed value sets, nothing silently defaulted into the parsed file; typos, a memory without a unit and a process cap that would starve sshd are refused", () => {
    const at = (extra: string) =>
      POD.replace(
        "pod:\n  default: acme/api",
        `pod:\n  default: acme/api\n${extra}`,
      );
    const ok = parse(
      at(
        "  sudo: none\n  tailnet: allow\n  limits: { pids: 2048, memory: 8g, cpus: 1.5 }",
      ),
    );
    assert.equal(ok.success, true);
    if (!ok.success) return;
    assertParts(ok.data.pod, {
      sudo: "none",
      tailnet: "allow",
      limits: { pids: 2048, memory: "8g", cpus: 1.5 },
    });
    // Absent stays absent: the defaults (full, deny, 4096) live in planPod.
    const bare = parse(POD);
    assert.equal(bare.success && bare.data.pod?.sudo, undefined);
    assert.equal(bare.success && bare.data.pod?.tailnet, undefined);
    assert.equal(bare.success && bare.data.pod?.limits, undefined);
    assert.ok(issues(at("  sudo: always")).includes("pod.sudo"));
    assert.ok(issues(at("  tailnet: open")).includes("pod.tailnet"));
    assert.ok(
      issues(at("  limits: { memory: 8 }")).includes("pod.limits.memory"),
    );
    assert.ok(
      issues(at("  limits: { memory: 8gb }")).includes("pod.limits.memory"),
    );
    assert.ok(issues(at("  limits: { pids: 10 }")).includes("pod.limits.pids"));
    assert.ok(issues(at("  limits: { cpus: 0 }")).includes("pod.limits.cpus"));
    assert.ok(issues(at("  limits: { ram: 8g }")).includes("pod.limits"));
  });

  it("fills the pod defaults (dev-{user} apex, {port}-dev-{user} ports, dev-{user} device) and keeps `default`", () => {
    const r = parse(POD);
    assert.equal(r.success, true);
    if (!r.success) return;
    assert.deepEqual(r.data.pod, {
      hostnames: {
        default: "dev-{user}.{zone}",
        port: "{port}-dev-{user}.{zone}",
      },
      tailscale: { hostname: "dev-{user}" },
      default: "acme/api",
      // Siblings on by default: every member sees every checkout.
      siblings: true,
    });
    assertParts(r.data.pod, POD_DEFAULTS);
    assertParts(r.data.repos[2], {
      devcontainer: false,
      enabled: true,
      access: { github: { org: "acme" }, ssh: { keySource: "github-keys" } },
    });
    // `pod: {}` is enough — every field has a default.
    assert.equal(
      parse(POD.replace("pod:\n  default: acme/api\n", "pod: {}\n")).success,
      true,
    );
  });

  it("assigns ssh ports positionally among CONTAINER entries in file order, disabled counted, a pin winning", () => {
    const fleet = parse(POD);
    if (!fleet.success) throw new Error("unreachable");
    assert.deepEqual(
      [...assignSshPorts(fleet.data)],
      [
        ["acme/web", 2201],
        ["acme/api", 2202],
      ],
    );
    assert.deepEqual(sshPortAssignments(fleet.data), [
      { index: 0, slug: "acme/web", sshPort: 2201, explicit: false },
      { index: 1, slug: "acme/api", sshPort: 2202, explicit: false },
    ]);
    // Disabling the first entry does not move the second: a reorder-free
    // port is what `pod.sshPort` is for, and a disabled entry keeps its slot.
    const disabled = parse(
      POD.replace(
        "    ref: main\n    access:",
        "    ref: main\n    enabled: false\n    access:",
      ),
    );
    if (!disabled.success) throw new Error("unreachable");
    assert.deepEqual(
      [...assignSshPorts(disabled.data)],
      [
        ["acme/web", 2201],
        ["acme/api", 2202],
      ],
    );
    // A pin wins; the next positional slot is still counted from position.
    const pinned = parse(
      POD.replace(
        "    devcontainer: .devcontainer/api/devcontainer.json\n",
        "    devcontainer: .devcontainer/api/devcontainer.json\n    pod:\n      sshPort: 2250\n",
      ),
    );
    if (!pinned.success) throw new Error("unreachable");
    assert.deepEqual(
      [...assignSshPorts(pinned.data)],
      [
        ["acme/web", 2201],
        ["acme/api", 2250],
      ],
    );
    assertParts(sshPortAssignments(pinned.data)[1], {
      sshPort: 2250,
      explicit: true,
    });
  });

  it("refuses a duplicate ssh port (a pin on another member's positional default, or two pins) and port 22", () => {
    const pinFirst = POD.replace(
      "    devcontainer: .devcontainer/api/devcontainer.json\n",
      "    devcontainer: .devcontainer/api/devcontainer.json\n    pod:\n      sshPort: 2201\n",
    );
    assert.ok(
      issues(pinFirst).includes(
        "repos[1].pod.sshPort: ssh port 2201 is already repos[0]'s (its positional default) — every member of a pod has its own sshd port",
      ),
    );
    const twoPins = pinFirst.replace(
      "    ref: main\n    access:",
      "    ref: main\n    pod: { sshPort: 2201 }\n    access:",
    );
    assert.ok(
      issues(twoPins).includes(
        "repos[1].pod.sshPort: ssh port 2201 is already repos[0]'s — every member of a pod has its own sshd port",
      ),
    );
    const front = pinFirst.replace("sshPort: 2201", "sshPort: 22");
    assert.ok(
      issues(front).includes(
        "repos[1].pod.sshPort: port 22 is the pod's front door (it reaches the SELECTED member)",
      ),
    );
    // Positive control: a distinct pin passes.
    assert.equal(
      parse(pinFirst.replace("sshPort: 2201", "sshPort: 2300")).success,
      true,
    );
  });

  it("`devcontainer: false` and `repos[].pod` need the `pod:` block", () => {
    const noPod = POD.replace("pod:\n  default: acme/api\n", "");
    assert.ok(
      issues(noPod).includes(
        "repos[2].devcontainer: `devcontainer: false` is a workspace entry of a developer's POD — add a top-level `pod:` block (docs/fleet.md), or give the repo a dev-container file",
      ),
    );
    const member = BASELINE.replace(
      "    ref: main\n",
      "    ref: main\n    pod: { sshPort: 2210 }\n",
    );
    assert.ok(
      issues(member).includes(
        "repos[0].pod: `repos[].pod` needs a top-level `pod:` block",
      ),
    );
    // And a workspace entry still needs `access` (the clone uses the pod's credential).
    assert.match(
      issues(
        POD.replace(
          "    devcontainer: false\n    access:\n      github:\n        org: acme\n",
          "    devcontainer: false\n",
        ),
      ),
      /repos\[2\]\.access: Invalid input: expected object/,
    );
  });

  it("`pod.default` must name a container entry: a workspace or an unlisted repo is refused", () => {
    assert.ok(
      issues(POD.replace("default: acme/api", "default: acme/docs")).includes(
        "pod.default: `pod.default` names `acme/docs`, a workspace entry (`devcontainer: false`) — a workspace has no container to show; name a container entry",
      ),
    );
    assert.ok(
      issues(POD.replace("default: acme/api", "default: acme/other")).includes(
        "pod.default: `pod.default` names `acme/other`, which is not listed in `repos` — it must be one of this fleet's container entries",
      ),
    );
    // Either spelling of a listed container entry passes.
    assert.equal(
      parse(
        POD.replace(
          "default: acme/api",
          "default: https://github.com/acme/web.git",
        ),
      ).success,
      true,
    );
  });

  it("the pod templates: `{user}` required, `{repo}` refused, `.{zone}` suffix, `{port}` in the port template, a single-label device with `{user}`", () => {
    const withHostnames = (d: string, p = "{port}-dev-{user}.{zone}") =>
      POD.replace(
        "pod:\n  default: acme/api\n",
        `pod:\n  hostnames:\n    default: "${d}"\n    port: "${p}"\n`,
      );
    assert.ok(
      issues(withHostnames("{user}-{repo}.{zone}")).includes(
        "pod.hostnames.default: `pod.hostnames.default` must not contain `{repo}` — the pod's names are ONE developer's, shared by every member (the selected repo answers)",
      ),
    );
    assert.ok(
      issues(withHostnames("dev.{zone}")).includes(
        "pod.hostnames.default: `pod.hostnames.default` must contain `{user}` — every developer gets their own pod",
      ),
    );
    assert.ok(
      issues(withHostnames("dev-{user}.acme.example")).includes(
        "pod.hostnames.default: hostname templates must end in `.{zone}`",
      ),
    );
    assert.ok(
      issues(withHostnames("dev-{user}.{zone}", "dev-{user}.{zone}")).includes(
        "pod.hostnames.port: `pod.hostnames.port` must contain `{port}`",
      ),
    );
    assert.ok(
      issues(
        withHostnames("dev-{user}.{zone}", "{port}-{repo}-{user}.{zone}"),
      ).includes(
        "pod.hostnames.port: `pod.hostnames.port` must not contain `{repo}`",
      ),
    );
    assert.ok(
      issues(withHostnames("{hostname}-{user}.{zone}")).includes(
        "pod.hostnames.default: unknown placeholder(s) {hostname}",
      ),
    );
    assert.equal(
      parse(withHostnames("{user}-dev.{zone}", "{user}-{port}.{zone}")).success,
      true,
    );

    const withDevice = (h: string) =>
      POD.replace(
        "pod:\n  default: acme/api\n",
        `pod:\n  tailscale:\n    hostname: "${h}"\n`,
      );
    assert.ok(
      issues(withDevice("dev-{user}.acme")).includes(
        "pod.tailscale.hostname: a Tailscale device name is a single label",
      ),
    );
    assert.ok(
      issues(withDevice("dev-pod")).includes(
        "pod.tailscale.hostname: `pod.tailscale.hostname` must contain `{user}` — one device per developer's pod",
      ),
    );
    assert.ok(
      issues(withDevice("{user}-{repo}")).includes(
        "pod.tailscale.hostname: `pod.tailscale.hostname` must not contain `{repo}`",
      ),
    );
    assert.ok(
      issues(withDevice("{port:web}-{user}")).includes(
        "pod.tailscale.hostname: unknown placeholder(s) {port:web}",
      ),
    );
    assert.equal(parse(withDevice("{user}-pod")).success, true);
    assert.ok(
      issues(
        POD.replace("pod:\n  default: acme/api\n", "pod:\n  isolated: true\n"),
      ).includes('pod: Unrecognized key: "isolated"'),
    );
  });
});

describe("fleet/read.ts — the pod", () => {
  it("a workspace entry costs ONE GitHub call (ref → sha) and reads no file; container entries carry their ssh port; the read carries the pod", async () => {
    const { file } = fleetDir(POD);
    const gh = githubPod();
    const r = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    assert.deepEqual(r.pod, {
      hostnames: {
        default: "dev-{user}.{zone}",
        port: "{port}-dev-{user}.{zone}",
      },
      tailscale: { hostname: "dev-{user}" },
      default: "acme/api",
      // Siblings on by default: every member sees every checkout.
      siblings: true,
    });
    assert.deepEqual(
      r.repos.map((x) => ({ ...x, devcontainer: x.devcontainer.status })),
      [
        {
          kind: "container",
          url: "https://github.com/acme/web",
          slug: "acme/web",
          ref: "main",
          sha: SHA_A,
          devcontainerPath: ".devcontainer/devcontainer.json",
          devcontainerText: WEB_FILE,
          devcontainer: "resolved",
          sshPort: 2201,
          sibling: true,
        },
        {
          kind: "container",
          url: "https://github.com/acme/api",
          slug: "acme/api",
          ref: SHA_C,
          sha: SHA_C,
          devcontainerPath: ".devcontainer/api/devcontainer.json",
          devcontainerText: API_FILE,
          devcontainer: "resolved",
          sshPort: 2202,
          sibling: true,
        },
        {
          kind: "workspace",
          url: "https://github.com/acme/docs",
          slug: "acme/docs",
          ref: "main",
          sha: SHA_B,
          devcontainerPath: "",
          devcontainerText: "",
          devcontainer: "workspace",
        },
      ],
    );
    assert.deepEqual(r.repos[2]!.devcontainer, {
      status: "workspace",
      errors: [],
      warnings: [],
    });
    // Four calls: web commits + contents, api contents (pinned), docs
    // commits — and NOTHING under /contents/ for docs.
    assert.deepEqual(
      gh.calls.map((c) => c.url),
      [
        "https://api.github.com/repos/acme/web/commits/main",
        `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_A}`,
        `https://api.github.com/repos/acme/api/contents/.devcontainer/api/devcontainer.json?ref=${SHA_C}`,
        "https://api.github.com/repos/acme/docs/commits/main",
      ],
    );
  });

  it("a workspace whose ref does not resolve is an invalid WORKSPACE entry; a container entry still fails by path and ref, byte for byte", async () => {
    const { file } = fleetDir(
      POD.replace(
        "url: acme/docs\n    ref: main",
        "url: acme/docs\n    ref: gone",
      ),
    );
    const gh = githubPod();
    const r = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    const docs = r.repos.find((x) => x.slug === "acme/docs")!;
    assert.equal(docs.kind, "workspace");
    assert.equal(docs.devcontainer.status, "invalid");
    if (docs.devcontainer.status === "invalid")
      assert.ok(
        docs.devcontainer.errors[0]?.includes(
          "fleet repo `acme/docs`: cannot resolve ref `gone` to a commit",
        ),
      );
    // …and the failure ROUTES on its status, not its kind: the cross-check
    // refuses the fleet, the plan throws — a workspace with sha "" never
    // reaches a record (review wave).
    const warnings: string[] = [];
    const errors = fleetCrossCheck(r, warnings);
    assert.equal(
      errors.some((e) => e.includes("cannot resolve ref `gone`")),
      true,
    );
    assert.throws(() => planPod(r, "alice", r.host.spec, {}), {
      message:
        /planPod: fleet workspace `acme\/docs` did not resolve — fleet repo `acme\/docs`: cannot resolve ref `gone`/,
    });
    const { file: missing } = fleetDir(
      POD.replace(
        ".devcontainer/api/devcontainer.json",
        ".devcontainer/missing.json",
      ),
    );
    const r2 = await readFleetFile(missing, {
      resolvers: { fetchText: githubPod().fetchText, env: {} },
    });
    const api = r2.repos.find((x) => x.slug === "acme/api")!;
    assertParts(api, {
      kind: "container",
      sshPort: 2202,
      sha: SHA_C,
    });
    if (api.devcontainer.status !== "invalid") throw new Error("unreachable");
    assert.ok(
      api.devcontainer.errors[0]?.includes(
        `fleet repo \`acme/api\`: no \`.devcontainer/missing.json\` at ref \`${SHA_C}\` — every fleet repo carries its dev-container file at the pinned ref`,
      ),
    );
  });

  it("`only:` reads one entry — a workspace included — and its ssh port is the fleet-wide one", async () => {
    const { file } = fleetDir(POD);
    const gh = githubPod();
    const api = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
      only: ["https://github.com/acme/api"],
    });
    assert.deepEqual(
      api.repos.map((x) => [x.slug, x.sshPort]),
      [["acme/api", 2202]],
    );
    const docs = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
      only: ["acme/docs"],
    });
    assert.deepEqual(
      docs.repos.map((x) => [x.slug, x.kind, x.sshPort]),
      [["acme/docs", "workspace", undefined]],
    );
    assert.deepEqual(
      gh.calls.map((c) => c.url),
      [
        `https://api.github.com/repos/acme/api/contents/.devcontainer/api/devcontainer.json?ref=${SHA_C}`,
        "https://api.github.com/repos/acme/docs/commits/main",
      ],
    );
  });
});

describe("orchestrator validate <pod fleet>", () => {
  const cli = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(args, {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: {},
    });
    return { code, out, err };
  };

  it("a pod fleet that names no memory ceiling is warned, naming `pod.limits.memory`; naming one silences it", async () => {
    const warn = (text: string) =>
      validateFile(fleetDir(text).file, {
        resolvers: { fetchText: githubPod().fetchText, env: {} },
      });
    const bare = await warn(POD);
    assert.ok(
      bare.warnings.some((x) => x.includes("`pod.limits.memory` is not set")),
    );
    const named = await warn(POD_LIMITED);
    assert.ok(!named.warnings.join("\n").includes("pod.limits.memory"));
  });

  it("online: zero warnings for the baseline pod; rows carry kind and sshPort, a workspace's path is null", async () => {
    const { file } = fleetDir(POD_LIMITED);
    const r = await validateFile(file, {
      resolvers: { fetchText: githubPod().fetchText, env: {} },
    });
    assert.equal(r.kind, "fleet");
    if (r.kind !== "fleet") throw new Error("unreachable");
    assert.deepEqual(r.errors, []);
    // Only the per-repo "no pull token" notes the images earn on their own;
    // no "one developer holds ONE of these two" — every member is on the apex.
    assert.equal(r.warnings.length, 2);
    assert.ok(
      r.warnings[0]!.includes(
        "acme/web: image.ref `ghcr.io/acme/web-dev:latest` has no pull token",
      ),
      r.warnings[0]!,
    );
    assert.ok(
      r.warnings[1]!.includes(
        "acme/api: image.ref `ghcr.io/acme/api-dev:latest` has no pull token",
      ),
      r.warnings[1]!,
    );
    assert.equal(r.repos!.length, 3);
    assertParts(r.repos![0]!, {
      slug: "acme/web",
      kind: "container",
      sshPort: 2201,
      devcontainerPath: ".devcontainer/devcontainer.json",
    });
    assertParts(r.repos![1]!, {
      slug: "acme/api",
      kind: "container",
      sshPort: 2202,
      devcontainerPath: ".devcontainer/api/devcontainer.json",
    });
    assertParts(r.repos![2]!, {
      slug: "acme/docs",
      kind: "workspace",
      sshPort: null,
      devcontainerPath: null,
      sha: SHA_B,
    });
    assert.equal(r.read?.pod?.default, "acme/api");
  });

  it("per-entry `access.tailscale` in a pod fleet is a WARNING naming the pod's device — offline and online", async () => {
    const { file } = fleetDir(
      POD_LIMITED.replace(
        "        users: [alice, bob]\n",
        "        users: [alice, bob]\n      tailscale:\n        hostname: '{user}-api'\n",
      ),
    );
    const expected =
      "repos[1] (acme/api): `access.tailscale` is ignored in a pod fleet — the pod has ONE tailnet device, `pod.tailscale.hostname` (`dev-{user}`); remove the block";
    const online = await validateFile(file, {
      resolvers: { fetchText: githubPod().fetchText, env: {} },
    });
    assert.equal(online.ok, true);
    assert.ok(online.warnings.includes(expected));
    const offline = await cli(["validate", file, "--offline"]);
    assert.equal(offline.code, 0);
    assert.deepEqual(offline.err, [
      "warning: 3 repo(s) not fetched (--offline): refs unresolved, dev-container files unread",
      `warning: ${expected}`,
    ]);
  });

  it("--offline lists workspace entries as such and every member's ssh port; --json rows carry kind, sshPort and a null path", async () => {
    const { file } = fleetDir(POD);
    const text = await cli(["validate", file, "--offline"]);
    assert.equal(text.code, 0);
    assert.equal(
      text.out.join("\n"),
      [
        `${file}: fleet OK (host acme-hel1 from ${path.join(path.dirname(file), "hosts", "acme-hel1.yml")}), 3 repo(s):`,
        "  acme/web@main (.devcontainer/devcontainer.json, ssh :2201, not fetched)",
        `  acme/api@${SHA_C} (.devcontainer/api/devcontainer.json, ssh :2202, not fetched)`,
        "  acme/docs@main (workspace, not fetched)",
      ].join("\n"),
    );
    const json = await cli(["validate", file, "--offline", "--json"]);
    assert.equal(json.code, 0);
    const report = JSON.parse(json.out.join("")) as { repos: unknown[] };
    assert.deepEqual(report.repos, [
      {
        url: "https://github.com/acme/web",
        slug: "acme/web",
        ref: "main",
        sha: "",
        devcontainerPath: ".devcontainer/devcontainer.json",
        kind: "container",
        sshPort: 2201,
        source: "explicit",
      },
      {
        url: "https://github.com/acme/api",
        slug: "acme/api",
        ref: SHA_C,
        sha: "",
        devcontainerPath: ".devcontainer/api/devcontainer.json",
        kind: "container",
        sshPort: 2202,
        source: "explicit",
      },
      {
        url: "https://github.com/acme/docs",
        slug: "acme/docs",
        ref: "main",
        sha: "",
        devcontainerPath: null,
        kind: "workspace",
        sshPort: null,
        source: "explicit",
      },
    ]);
  });
});

describe("policy and owner (the organisation's data in the fleet file)", () => {
  const parse = (extra: string, repoExtra = "") =>
    FleetSchema.safeParse(
      yaml.parse(
        `${BASELINE.replace("repos:", `${extra}\nrepos:`)}`.replace(
          "    ref: main\n",
          `    ref: main\n${repoExtra}`,
        ),
      ),
    );

  it("accepts a policy block with every rule, and none", () => {
    assert.equal(parse("").success, true);
    const r = parse(`policy:
  allowedRegions: [hel1, WEUR]
  requiredLabels: { team: "", env: prod }
  protectedKinds: [bucket, dns]
  maxStages: 3`);
    assert.equal(r.success, true);
    assert.deepEqual(r.data?.policy, {
      allowedRegions: ["hel1", "WEUR"],
      requiredLabels: { team: "", env: "prod" },
      protectedKinds: ["bucket", "dns"],
      maxStages: 3,
    });
  });

  for (const [name, block] of [
    ["an unknown rule", "policy: { allowAnything: true }"],
    ["an empty allowedRegions", "policy: { allowedRegions: [] }"],
    ["an unknown kind", "policy: { protectedKinds: [queue] }"],
    ["maxStages 0", "policy: { maxStages: 0 }"],
    ["a label key with a space", 'policy: { requiredLabels: { "a b": x } }'],
  ] as [string, string][])
    it(`refuses ${name}`, () => {
      assert.equal(parse(block).success, false);
    });

  it("accepts an owner slug on an entry and refuses anything else", () => {
    assert.equal(parse("", "    owner: platform-team\n").success, true);
    assert.equal(parse("", "    owner: Platform Team\n").success, false);
    assert.equal(parse("", '    owner: ""\n').success, false);
  });
});

describe("integrations (the outside systems people connect in the web app)", () => {
  const TOOLS = {
    name: "tools",
    label: "Tools",
    api: "https://tools.example.com/api",
  };
  const parse = (...integrations: unknown[]) =>
    FleetSchema.safeParse({ ...yaml.parse(BASELINE), integrations });

  it("is empty unless it is written, and asks for no scope unless one is", () => {
    const none = FleetSchema.parse(yaml.parse(BASELINE));
    assert.deepEqual(none.integrations, []);
    const one = parse(TOOLS);
    assert.deepEqual(one.success && one.data.integrations, [
      { ...TOOLS, scopes: [] },
    ]);
  });

  for (const [what, over, field] of [
    ["an address over http", { api: "http://tools.example.com/api" }, "api"],
    ["a slash at the end", { api: "https://tools.example.com/api/" }, "api"],
    ["a query", { api: "https://tools.example.com/api?x=1" }, "api"],
    ["a name that is no slug", { name: "My Tools" }, "name"],
    ["no label", { label: "" }, "label"],
    ["a key it does not know", { appOnly: true }, undefined],
  ] as const)
    it(`refuses ${what}`, () => {
      const r = parse({ ...TOOLS, ...over });
      assert.equal(r.success, false);
      const paths = r.error?.issues.map((x) => x.path) ?? [];
      assert.ok(
        paths.some((x) =>
          isDeepStrictEqual(
            x,
            field ? ["integrations", 0, field] : ["integrations", 0],
          ),
        ),
      );
    });

  it("refuses the same name twice", () => {
    const r = parse(TOOLS, TOOLS);
    assert.ok(
      (r.error && formatIssues(r.error.issues))?.includes(
        "`tools` is listed twice",
      ),
    );
  });
});
