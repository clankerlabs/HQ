import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run } from "../src/cli.js";
import { assertMemberAllowed } from "../src/container/lifecycle.js";
import {
  cachedFetch,
  commitShaRequest,
  readFleet,
  readFleetFile,
} from "../src/fleet/read.js";
import { parseDevcontainer } from "../src/fleet/parse-devcontainer.js";
import {
  assignSshPorts,
  detectFileKind,
  FleetSchema,
  normaliseRepoUrl,
  POD_DEFAULTS,
  sshPortAssignments,
} from "../src/schema/fleet.js";
import { formatIssues } from "../src/issues.js";
import { fleetCrossCheck, validateFile } from "../src/validate.js";
import { planPod } from "../src/plan.js";
import { fakeGithub, type FakeGithub } from "./helpers/fake-github.js";

/**
 * The FLEET file: `version: 1` identifies the host-level format, the host is
 * a ref (a path or a repository reference) or inline,
 * every enabled repo's dev-container file is read at its ref through the
 * GitHub contents API (branch → sha first, then the file AT THE SHA), and
 * `access` is REQUIRED per entry because the fleet file is the host owner's
 * — a repo cannot grant itself a host.
 *
 * Every GitHub call goes through `hostref.ts`'s `fetchText` seam, faked
 * here (`helpers/fake-github.ts`); nothing in this suite touches the network.
 */
const HOST_FIXTURE = path.join(
  __dirname,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-"));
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
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.repos[0]).toMatchObject({
      devcontainer: ".devcontainer/devcontainer.json",
      enabled: true,
      access: { ssh: { keySource: "github-keys" } },
    });
    expect(r.data.sync).toEqual({});
  });

  it("`gateway` is not a key any more (it flagged the retired gateway's served repository): a file carrying it is refused", () => {
    for (const value of [true, false]) {
      const doc = yaml.parse(BASELINE);
      doc.repos[0].gateway = value;
      const r = FleetSchema.safeParse(doc);
      expect(r.success).toBe(false);
      if (!r.success) expect(formatIssues(r.error.issues)).toMatch(/gateway/);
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
      expect(normaliseRepoUrl(s)).toEqual(expected);
    for (const bad of [
      "http://github.com/acme/web",
      "git@github.com:acme/web.git",
      "https://gitlab.com/acme/web",
      "web",
      "acme/web/extra",
    ])
      expect(normaliseRepoUrl(bad)).toBeNull();
    expect(
      issues(BASELINE.replace("acme/api", "git@github.com:acme/api")),
    ).toContain(
      "repos[1].url: a GitHub repository as `https://github.com/<owner>/<name>` or `<owner>/<name>`",
    );
  });

  it("refuses the same repository listed twice, whichever spelling", () => {
    expect(
      issues(
        BASELINE.replace(
          "url: acme/api",
          "url: https://github.com/acme/web.git",
        ),
      ),
    ).toContain("repos[1].url: `acme/web` is already listed at repos[0]");
  });

  it("`access` is REQUIRED per entry, and `access.github` inside it", () => {
    const noAccess = BASELINE.replace(
      "    access:\n      github:\n        users: [alice, bob]\n",
      "",
    );
    expect(issues(noAccess)).toMatch(
      /repos\[1\]\.access: Invalid input: expected object/,
    );
    const emptyAccess = BASELINE.replace(
      "    access:\n      github:\n        users: [alice, bob]\n",
      "    access: {}\n",
    );
    expect(issues(emptyAccess)).toContain(
      "repos[1].access.github: a fleet entry's `access.github` names who may hold a container on this host (`org` or `users`); it cannot be omitted",
    );
    const emptyGithub = BASELINE.replace(
      "      github:\n        users: [alice, bob]\n",
      "      github: {}\n",
    );
    expect(issues(emptyGithub)).toContain(
      "`access.github` needs `org` or `users`",
    );
  });

  it("host is a ref in either form or an inline spec — nothing else", () => {
    for (const ref of [
      "./hosts/acme-hel1.yml",
      "repo:acme/hosts@v1:hosts/acme.yml",
    ])
      expect(
        parse(BASELINE.replace("./hosts/acme-hel1.yml", ref)).success,
      ).toBe(true);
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
    expect(r.success).toBe(true);
    if (
      r.success &&
      r.data.host !== undefined &&
      typeof r.data.host !== "string"
    )
      expect(r.data.host.id).toBe("acme-hel1");
    expect(
      issues(BASELINE.replace("./hosts/acme-hel1.yml", "hosts/acme-hel1.yml")),
    ).toContain(
      "host: one of `./hosts/<name>.yml`, `repo:<owner>/<repo>@<ref>:<path>.yml`",
    );
    // Both arms abort (an object missing most of the spec): the message
    // names the arm the input's type selects and lists that arm's issues.
    expect(
      issues(BASELINE.replace("./hosts/acme-hel1.yml", "{ id: bad_id }")),
    ).toContain(
      "host: as an inline host spec — id: lower-case letters, digits and single hyphens; ingress: Invalid input: expected object, received undefined; machine: Invalid input: expected object, received undefined;",
    );
    // One bad field in an otherwise complete inline spec: zod forwards that
    // arm's issue with its full path.
    expect(issues(inline.replace("location: hel1", "location: Hel_1"))).toMatch(
      /host\.machine\.hetzner\.location: /,
    );
    expect(issues(BASELINE.replace("./hosts/acme-hel1.yml", "42"))).toContain(
      "host: `host` is a host ref (`./hosts/<name>.yml`, `repo:<owner>/<repo>@<ref>:<path>.yml`) or an inline host spec",
    );
  });

  it("refuses a bad ref, a bad devcontainer path, a bad cron, an unknown key, a non-2 version", () => {
    expect(
      issues(BASELINE.replace("ref: main", "ref: 'feature branch'")),
    ).toContain(
      "repos[0].ref: a branch or tag name, or a 40-character commit sha",
    );
    expect(issues(BASELINE.replace("ref: main", "ref: -bad"))).toContain(
      "repos[0].ref:",
    );
    expect(
      issues(
        BASELINE.replace(
          ".devcontainer/api/devcontainer.json",
          "/abs/devcontainer.json",
        ),
      ),
    ).toContain("repos[1].devcontainer: a repo-relative path to a .json file");
    expect(
      issues(
        BASELINE.replace(
          ".devcontainer/api/devcontainer.json",
          "../up/devcontainer.json",
        ),
      ),
    ).toContain("repos[1].devcontainer:");
    expect(issues(`${BASELINE}sync:\n  schedule: daily\n`)).toContain(
      "sync.schedule: a five-field cron expression, e.g. `0 6 * * *`",
    );
    expect(parse(`${BASELINE}sync:\n  schedule: "0 6 * * 1-5"\n`).success).toBe(
      true,
    );
    expect(issues(`${BASELINE}teardown: {}\n`)).toContain(
      'Unrecognized key: "teardown"',
    );
    expect(issues(BASELINE.replace("version: 1", "version: 3"))).toContain(
      "version:",
    );
    expect(issues(BASELINE.replace("repos:\n", "repos: []\nx:\n"))).toContain(
      "repos:",
    );
  });

  it("checks a tailscale hostname template with no port context", () => {
    const withTs = BASELINE.replace(
      "        org: acme\n",
      "        org: acme\n      tailscale:\n        hostname: '{port:web}-{user}'\n",
    );
    expect(issues(withTs)).toContain(
      "repos[0].access.tailscale.hostname: unknown placeholder(s) {port:web}",
    );
    expect(
      parse(withTs.replace("{port:web}-{user}", "dev-{user}")).success,
    ).toBe(true);
  });

  it("detectFileKind accepts fleet documents only", () => {
    expect(detectFileKind({ version: 1 })).toBe("fleet");
    expect(detectFileKind({ version: "1" })).toBeNull();
    expect(detectFileKind({})).toBeNull();
    expect(detectFileKind(null)).toBeNull();
    expect(detectFileKind([])).toBeNull();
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
    expect(r.host.spec.id).toBe("acme-hel1");
    expect(r.host.source).toBe(
      path.join(path.dirname(file), "hosts", "acme-hel1.yml"),
    );
    expect(r.skipped).toEqual([]);
    expect(r.repos.map((x) => ({ ...x, devcontainer: undefined }))).toEqual([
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
    ]);
    // No `pod:` → no pod, no ssh ports: the single-container shape.
    expect(r.pod).toBeUndefined();
    expect(r.repos.every((x) => x.sshPort === undefined)).toBe(true);
    // Three calls, not four: the pinned sha needs no commits lookup, and the
    // contents call is made at the SHA, never at the branch name.
    expect(gh.calls.map((c) => c.url)).toEqual([
      "https://api.github.com/repos/acme/web/commits/main",
      `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_A}`,
      `https://api.github.com/repos/acme/api/contents/.devcontainer/api/devcontainer.json?ref=${SHA_C}`,
    ]);
    // The commits call asks for the bare sha; every call carries the token.
    expect(gh.calls[0]!.headers).toEqual({
      Accept: "application/vnd.github.sha",
      "X-GitHub-Api-Version": "2022-11-28",
      Authorization: "Bearer ghp_t",
    });
    expect(gh.calls[1]!.headers.Accept).toBe("application/vnd.github.raw+json");
    expect(
      gh.calls.every((c) => c.headers.Authorization === "Bearer ghp_t"),
    ).toBe(true);
  });

  it("never sends a bearer without FACTORY_GITHUB_TOKEN", () => {
    const { headers } = commitShaRequest(
      { owner: "acme", name: "web" },
      "feat/x y",
      {},
    );
    expect(headers.Authorization).toBeUndefined();
    expect(
      commitShaRequest({ owner: "acme", name: "web" }, "feat/x y", {}).url,
    ).toBe("https://api.github.com/repos/acme/web/commits/feat%2Fx%20y");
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
    expect(r.devcontainer.status).toBe("invalid");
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
    expect(errors[0]).toContain(
      `fleet repo \`acme/api\`: no \`.devcontainer/missing.json\` at ref \`${SHA_C}\` — every fleet repo carries its dev-container file at the pinned ref`,
    );
    expect(r.sha).toBe(SHA_C);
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
    expect(b.errors[0]).toContain(
      `fleet repo \`acme/web\`: no \`.devcontainer/devcontainer.json\` at ref \`develop\` (${SHA_B})`,
    );
    // The other entry was still read.
    expect(b.read.repos.map((x) => x.slug)).toEqual(["acme/web", "acme/api"]);
  });

  it("a branch that does not exist is an invalid entry from the commits lookup, by name", async () => {
    const { file } = fleetDir(BASELINE.replace("ref: main", "ref: nope"));
    const { errors, r } = await invalidOf(file, github().fetchText, "acme/web");
    expect(errors[0]).toContain(
      "fleet repo `acme/web`: cannot resolve ref `nope` to a commit (GET https://api.github.com/repos/acme/web/commits/nope → HTTP 404",
    );
    expect(r.sha).toBe("");
  });

  it("a commits answer that is not a sha is refused rather than used as one", async () => {
    const { file } = fleetDir(BASELINE);
    const { errors } = await invalidOf(
      file,
      async () => '{"sha":"…"}',
      "acme/web",
    );
    expect(errors[0]).toContain(
      'resolving ref `main` returned `{"sha":"…"}`, not a commit sha',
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
    expect(r.skipped).toEqual(["acme/web"]);
    expect(r.repos.map((x) => x.slug)).toEqual(["acme/api"]);
    expect(gh.calls.map((c) => c.url)).toEqual([
      `https://api.github.com/repos/acme/api/contents/.devcontainer/api/devcontainer.json?ref=${SHA_C}`,
    ]);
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
    expect(gh.calls).toHaveLength(3);
    let n = 0;
    const flaky = cachedFetch(async () => {
      n += 1;
      if (n === 1) throw new Error("boom");
      return "ok";
    }, new Map());
    await expect(flaky("u", {})).rejects.toThrow("boom");
    expect(await flaky("u", {})).toBe("ok");
    expect(await flaky("u", {})).toBe("ok");
    expect(n).toBe(2);
  });

  it("a host with a tools server gives it to the agents of every pod (`gateway.tools`)", async () => {
    const host = yaml.parse(fs.readFileSync(HOST_FIXTURE, "utf8")) as {
      dns: { zones: string[] };
    };
    const gateway = {
      host: `gateway.${host.dns.zones[0]}`,
      imageTag: "v4.2.1",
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
    expect((await read(gateway)).flat()).not.toContain("team-tools");
    const members = await read({ ...gateway, tools });
    expect(members).toHaveLength(2);
    for (const m of members) expect(m).toContain("team-tools");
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
    expect(inline.host.spec.id).toBe("acme-hel1");
    expect(inline.host.source).toBe("/nowhere/factory.yml (inline host)");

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
    expect(r.host.source).toBe("acme/hosts@v1:hosts/acme.yml");
    expect(calls[0]).toBe(
      "https://api.github.com/repos/acme/hosts/contents/hosts/acme.yml?ref=v1",
    );

    const preloaded = await readFleet(viaRepo, {
      baseDir: "/nowhere",
      label: "x",
      resolvers: { fetchText: gh.fetchText, env: {} },
      host: { spec: inline.host.spec, source: "given" },
    });
    expect(preloaded.host.source).toBe("given");
    expect(gh.calls.filter((c) => c.url.includes("acme/hosts"))).toEqual([]);
  });

  it("the devcontainer seam PARSES: a file with no container is invalid by name, and the injected parser receives text, slug, sha, path plus the entry's access, url and the fleet's host ref", async () => {
    const bare = parseDevcontainer({
      text: "{}",
      slug: "a/b",
      sha: SHA_A,
      path: "p",
    });
    expect(bare.status).toBe("invalid");
    if (bare.status === "invalid")
      expect(bare.errors.join("\n")).toContain("the file names no container");
    const { file } = fleetDir(BASELINE);
    const gh = github();
    const byDefault = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    // The fake repos carry a name and nothing else: invalid, with the repo named in the label.
    for (const r of byDefault.repos) {
      expect(r.devcontainer.status).toBe("invalid");
      if (r.devcontainer.status === "invalid")
        expect(r.devcontainer.errors.join("\n")).toContain(
          "the file names no container",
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
    expect(seen).toEqual([
      {
        text: '{ "name": "web" }',
        slug: "acme/web",
        sha: SHA_A,
        path: ".devcontainer/devcontainer.json",
        access: { github: { org: "acme" }, ssh: { keySource: "github-keys" } },
        url: "https://github.com/acme/web",
        hostRef: "./hosts/acme-hel1.yml",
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
      },
    ]);
    expect(wired.repos[0]!.devcontainer).toEqual({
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
                image: { base: "ghcr.io/clankerlabs/factory-base:4" },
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
    expect(web.status).toBe("resolved");
    if (web.status === "resolved") {
      expect(web.manifest.repo).toEqual({
        name: "web",
        url: "https://github.com/acme/web",
        defaultBranch: "main",
        path: "/home/developer/web",
        user: "developer",
      });
      expect(web.manifest.host.ref).toBe("./hosts/acme-hel1.yml");
      expect(web.manifest.access.github).toEqual({ org: "acme" });
      expect(web.manifest.image.ref).toBe("ghcr.io/acme/web:factory");
      expect(web.manifest.ports).toEqual([
        {
          port: 3000,
          name: "web",
          public: false,
          default: true,
          pathRouted: false,
          watchdog: true,
        },
      ]);
      expect(web.manifest.hooks.provision).toEqual(["npm ci"]);
    }
  });
});

describe("validate accepts fleet YAML and devcontainer JSON only", () => {
  it("refuses a `version: 1` file that is not a fleet by the fleet's own keys", async () => {
    const { file } = fleetDir(
      "version: 1\nrepo:\n  name: old-app\nhost:\n  ref: ./hosts/dev-host.yml\n",
    );
    const r = await validateFile(file);
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toContain('Unrecognized key: "repo"');
  });

  it("rejects unsupported fleet versions", async () => {
    const { file } = fleetDir(BASELINE.replace("version: 1", "version: 3"));
    const r = await validateFile(file);
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toContain("is not a supported configuration file");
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
    expect(sharedOffline.code).toBe(0);
    expect(sharedOffline.err.join("\n")).toContain(
      "access.tailscale.podTag is not set",
    );
    const online = await validateFile(shared.file, {
      resolvers: { fetchText: githubValid().fetchText, env: {} },
    });
    expect(online.warnings.join("\n")).toContain(
      "setup tailnet-policy --host acme-hel1 --check",
    );
    const own = fleetDir(BASELINE);
    const ownOffline = await cli(["validate", own.file, "--offline"]);
    expect(ownOffline.err.join("\n")).not.toContain("podTag");
  });

  it("reports the fleet online: host, N repos, each resolved sha; an invalid file is the fleet's error", async () => {
    const { file } = fleetDir(BASELINE);
    // The bare files: every entry's error, by repo — the fleet is NOT ok.
    const bare = await validateFile(file, {
      resolvers: { fetchText: github().fetchText, env: {} },
    });
    expect(bare.ok).toBe(false);
    expect(bare.errors.join("\n")).toContain("the file names no container");
    const gh = githubValid();
    const r = await validateFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    expect(r.kind).toBe("fleet");
    if (r.kind !== "fleet") throw new Error("unreachable");
    expect(r.ok).toBe(true);
    // Per-repo cross-check warnings, attributed: the images have no pull
    // token (fine only if public). No one-domain warning: the default
    // templates carry `{repo}` and render a different name per repo.
    expect(r.warnings).toEqual([
      expect.stringContaining(
        "acme/web: image.ref `ghcr.io/acme/web-dev:latest` has no pull token",
      ),
      expect.stringContaining(
        "acme/api: image.ref `ghcr.io/acme/api-dev:latest` has no pull token",
      ),
    ]);
    expect(r.host?.id).toBe("acme-hel1");
    expect(r.repos).toEqual([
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
    expect(r.read?.repos[0]?.devcontainerText).toBe(WEB_FILE);
    expect(JSON.stringify(r.repos)).not.toContain("image");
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
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual([
      expect.stringContaining(
        `no \`.devcontainer/nope.json\` at ref \`${SHA_C}\``,
      ),
    ]);
  });

  it("--offline skips every fetch with a warning and still exits 0; the text report lists the entries", async () => {
    const { file } = fleetDir(
      BASELINE.replace(
        "    ref: main\n",
        "    ref: main\n    enabled: false\n",
      ),
    );
    const r = await cli(["validate", file, "--offline"]);
    expect(r.code).toBe(0);
    expect(r.err).toEqual([
      "warning: 1 repo(s) not fetched (--offline): refs unresolved, dev-container files unread",
    ]);
    expect(r.out.join("\n")).toBe(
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
    expect(r.code).toBe(0);
    expect(r.err).toEqual([
      "warning: 2 repo(s) not fetched (--offline): refs unresolved, dev-container files unread",
      "warning: host `repo:acme/hosts@v1:hosts/acme.yml` needs the network; not resolved (--offline)",
    ]);
    expect(r.out.join("\n")).toContain(`${file}: fleet OK, 2 repo(s):`);
  });

  it("--json carries kind, host, stack and the repos (the workflow's reader needs no second shape)", async () => {
    const { file } = fleetDir(BASELINE);
    const r = await cli(["validate", file, "--offline", "--json"]);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out.join(""));
    expect(report).toEqual({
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
      stack: {
        provider: "orchestrator",
        name: "acme-hosts/acme-hel1",
        backendUrl: expect.stringContaining("1234567890abcdef1234567890abcdef"),
      },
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
    });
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
    expect(byPath.code).toBe(0);
    expect(byPath.out.join("\n")).toContain("fleet OK (host acme-hel1 from");
    const byRef = await cli([
      "validate",
      file,
      "--offline",
      "--host",
      "./hosts/acme-hel1.yml",
    ]);
    expect(byRef.code).toBe(0);
    expect(byRef.out.join("\n")).toContain("fleet OK (host acme-hel1 from");
    const badRef = await cli([
      "validate",
      file,
      "--offline",
      "--host",
      "hosts/acme-hel1.yml",
    ]);
    expect(badRef.code).toBe(1);
  });

  it("a schema refusal exits 1 with the issue lines", async () => {
    const { file } = fleetDir(
      BASELINE.replace("    access:\n      github:\n        org: acme\n", ""),
    );
    const r = await cli(["validate", file, "--offline"]);
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toContain(
      "repos[0].access: Invalid input: expected object",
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
    expect(on.success).toBe(true);
    if (!on.success) return;
    expect(on.data.pod?.siblings).toBe(true);
    expect(on.data.repos.map((r) => r.pod?.sibling)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const off = parse(
      POD.replace(
        "pod:\n  default: acme/api",
        "pod:\n  default: acme/api\n  siblings: false",
      ).replace(
        "    ref: main\n    access:\n      github:\n        org: acme\n  - url: acme/api",
        "    ref: main\n    pod: { sibling: false }\n    access:\n      github:\n        org: acme\n  - url: acme/api",
      ),
    );
    expect(off.success).toBe(true);
    if (!off.success) return;
    expect(off.data.pod?.siblings).toBe(false);
    expect(off.data.repos[0]!.pod).toEqual({ sibling: false });
    expect(
      issues(
        POD.replace(
          "pod:\n  default: acme/api",
          "pod:\n  default: acme/api\n  siblings: yes-please",
        ),
      ),
    ).toContain("pod.siblings");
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
    expect(ok.success).toBe(true);
    if (!ok.success) return;
    expect(ok.data.pod).toMatchObject({
      sudo: "none",
      tailnet: "allow",
      limits: { pids: 2048, memory: "8g", cpus: 1.5 },
    });
    // Absent stays absent: the defaults (full, deny, 4096) live in planPod.
    const bare = parse(POD);
    expect(bare.success && bare.data.pod?.sudo).toBeUndefined();
    expect(bare.success && bare.data.pod?.tailnet).toBeUndefined();
    expect(bare.success && bare.data.pod?.limits).toBeUndefined();
    expect(issues(at("  sudo: always"))).toContain("pod.sudo");
    expect(issues(at("  tailnet: open"))).toContain("pod.tailnet");
    expect(issues(at("  limits: { memory: 8 }"))).toContain(
      "pod.limits.memory",
    );
    expect(issues(at("  limits: { memory: 8gb }"))).toContain(
      "pod.limits.memory",
    );
    expect(issues(at("  limits: { pids: 10 }"))).toContain("pod.limits.pids");
    expect(issues(at("  limits: { cpus: 0 }"))).toContain("pod.limits.cpus");
    expect(issues(at("  limits: { ram: 8g }"))).toContain("pod.limits");
  });

  it("fills the pod defaults (dev-{user} apex, {port}-dev-{user} ports, dev-{user} device) and keeps `default`", () => {
    const r = parse(POD);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.pod).toEqual({
      hostnames: {
        default: "dev-{user}.{zone}",
        port: "{port}-dev-{user}.{zone}",
      },
      tailscale: { hostname: "dev-{user}" },
      default: "acme/api",
      // Siblings on by default: every member sees every checkout.
      siblings: true,
    });
    expect(r.data.pod).toMatchObject(POD_DEFAULTS);
    expect(r.data.repos[2]).toMatchObject({
      devcontainer: false,
      enabled: true,
      access: { github: { org: "acme" }, ssh: { keySource: "github-keys" } },
    });
    // `pod: {}` is enough — every field has a default.
    expect(
      parse(POD.replace("pod:\n  default: acme/api\n", "pod: {}\n")).success,
    ).toBe(true);
  });

  it("assigns ssh ports positionally among CONTAINER entries in file order, disabled counted, a pin winning", () => {
    const fleet = parse(POD);
    if (!fleet.success) throw new Error("unreachable");
    expect([...assignSshPorts(fleet.data)]).toEqual([
      ["acme/web", 2201],
      ["acme/api", 2202],
    ]);
    expect(sshPortAssignments(fleet.data)).toEqual([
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
    expect([...assignSshPorts(disabled.data)]).toEqual([
      ["acme/web", 2201],
      ["acme/api", 2202],
    ]);
    // A pin wins; the next positional slot is still counted from position.
    const pinned = parse(
      POD.replace(
        "    devcontainer: .devcontainer/api/devcontainer.json\n",
        "    devcontainer: .devcontainer/api/devcontainer.json\n    pod:\n      sshPort: 2250\n",
      ),
    );
    if (!pinned.success) throw new Error("unreachable");
    expect([...assignSshPorts(pinned.data)]).toEqual([
      ["acme/web", 2201],
      ["acme/api", 2250],
    ]);
    expect(sshPortAssignments(pinned.data)[1]).toMatchObject({
      sshPort: 2250,
      explicit: true,
    });
  });

  it("refuses a duplicate ssh port (a pin on another member's positional default, or two pins) and port 22", () => {
    const pinFirst = POD.replace(
      "    devcontainer: .devcontainer/api/devcontainer.json\n",
      "    devcontainer: .devcontainer/api/devcontainer.json\n    pod:\n      sshPort: 2201\n",
    );
    expect(issues(pinFirst)).toContain(
      "repos[1].pod.sshPort: ssh port 2201 is already repos[0]'s (its positional default) — every member of a pod has its own sshd port",
    );
    const twoPins = pinFirst.replace(
      "    ref: main\n    access:",
      "    ref: main\n    pod: { sshPort: 2201 }\n    access:",
    );
    expect(issues(twoPins)).toContain(
      "repos[1].pod.sshPort: ssh port 2201 is already repos[0]'s — every member of a pod has its own sshd port",
    );
    const front = pinFirst.replace("sshPort: 2201", "sshPort: 22");
    expect(issues(front)).toContain(
      "repos[1].pod.sshPort: port 22 is the pod's front door (it reaches the SELECTED member)",
    );
    // Positive control: a distinct pin passes.
    expect(
      parse(pinFirst.replace("sshPort: 2201", "sshPort: 2300")).success,
    ).toBe(true);
  });

  it("`devcontainer: false` and `repos[].pod` need the `pod:` block", () => {
    const noPod = POD.replace("pod:\n  default: acme/api\n", "");
    expect(issues(noPod)).toContain(
      "repos[2].devcontainer: `devcontainer: false` is a workspace entry of a developer's POD — add a top-level `pod:` block (docs/fleet.md), or give the repo a dev-container file",
    );
    const member = BASELINE.replace(
      "    ref: main\n",
      "    ref: main\n    pod: { sshPort: 2210 }\n",
    );
    expect(issues(member)).toContain(
      "repos[0].pod: `repos[].pod` needs a top-level `pod:` block",
    );
    // And a workspace entry still needs `access` (the clone uses the pod's credential).
    expect(
      issues(
        POD.replace(
          "    devcontainer: false\n    access:\n      github:\n        org: acme\n",
          "    devcontainer: false\n",
        ),
      ),
    ).toMatch(/repos\[2\]\.access: Invalid input: expected object/);
  });

  it("`pod.default` must name a container entry: a workspace or an unlisted repo is refused", () => {
    expect(
      issues(POD.replace("default: acme/api", "default: acme/docs")),
    ).toContain(
      "pod.default: `pod.default` names `acme/docs`, a workspace entry (`devcontainer: false`) — a workspace has no container to show; name a container entry",
    );
    expect(
      issues(POD.replace("default: acme/api", "default: acme/other")),
    ).toContain(
      "pod.default: `pod.default` names `acme/other`, which is not listed in `repos` — it must be one of this fleet's container entries",
    );
    // Either spelling of a listed container entry passes.
    expect(
      parse(
        POD.replace(
          "default: acme/api",
          "default: https://github.com/acme/web.git",
        ),
      ).success,
    ).toBe(true);
  });

  it("the pod templates: `{user}` required, `{repo}` refused, `.{zone}` suffix, `{port}` in the port template, a single-label device with `{user}`", () => {
    const withHostnames = (d: string, p = "{port}-dev-{user}.{zone}") =>
      POD.replace(
        "pod:\n  default: acme/api\n",
        `pod:\n  hostnames:\n    default: "${d}"\n    port: "${p}"\n`,
      );
    expect(issues(withHostnames("{user}-{repo}.{zone}"))).toContain(
      "pod.hostnames.default: `pod.hostnames.default` must not contain `{repo}` — the pod's names are ONE developer's, shared by every member (the selected repo answers)",
    );
    expect(issues(withHostnames("dev.{zone}"))).toContain(
      "pod.hostnames.default: `pod.hostnames.default` must contain `{user}` — every developer gets their own pod",
    );
    expect(issues(withHostnames("dev-{user}.acme.example"))).toContain(
      "pod.hostnames.default: hostname templates must end in `.{zone}`",
    );
    expect(
      issues(withHostnames("dev-{user}.{zone}", "dev-{user}.{zone}")),
    ).toContain(
      "pod.hostnames.port: `pod.hostnames.port` must contain `{port}`",
    );
    expect(
      issues(withHostnames("dev-{user}.{zone}", "{port}-{repo}-{user}.{zone}")),
    ).toContain(
      "pod.hostnames.port: `pod.hostnames.port` must not contain `{repo}`",
    );
    expect(issues(withHostnames("{hostname}-{user}.{zone}"))).toContain(
      "pod.hostnames.default: unknown placeholder(s) {hostname}",
    );
    expect(
      parse(withHostnames("{user}-dev.{zone}", "{user}-{port}.{zone}")).success,
    ).toBe(true);

    const withDevice = (h: string) =>
      POD.replace(
        "pod:\n  default: acme/api\n",
        `pod:\n  tailscale:\n    hostname: "${h}"\n`,
      );
    expect(issues(withDevice("dev-{user}.acme"))).toContain(
      "pod.tailscale.hostname: a Tailscale device name is a single label",
    );
    expect(issues(withDevice("dev-pod"))).toContain(
      "pod.tailscale.hostname: `pod.tailscale.hostname` must contain `{user}` — one device per developer's pod",
    );
    expect(issues(withDevice("{user}-{repo}"))).toContain(
      "pod.tailscale.hostname: `pod.tailscale.hostname` must not contain `{repo}`",
    );
    expect(issues(withDevice("{port:web}-{user}"))).toContain(
      "pod.tailscale.hostname: unknown placeholder(s) {port:web}",
    );
    expect(parse(withDevice("{user}-pod")).success).toBe(true);
    expect(
      issues(
        POD.replace("pod:\n  default: acme/api\n", "pod:\n  isolated: true\n"),
      ),
    ).toContain('pod: Unrecognized key: "isolated"');
  });
});

describe("fleet/read.ts — the pod", () => {
  it("a workspace entry costs ONE GitHub call (ref → sha) and reads no file; container entries carry their ssh port; the read carries the pod", async () => {
    const { file } = fleetDir(POD);
    const gh = githubPod();
    const r = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
    });
    expect(r.pod).toEqual({
      hostnames: {
        default: "dev-{user}.{zone}",
        port: "{port}-dev-{user}.{zone}",
      },
      tailscale: { hostname: "dev-{user}" },
      default: "acme/api",
      // Siblings on by default: every member sees every checkout.
      siblings: true,
    });
    expect(
      r.repos.map((x) => ({ ...x, devcontainer: x.devcontainer.status })),
    ).toEqual([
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
    ]);
    expect(r.repos[2]!.devcontainer).toEqual({
      status: "workspace",
      errors: [],
      warnings: [],
    });
    // Four calls: web commits + contents, api contents (pinned), docs
    // commits — and NOTHING under /contents/ for docs.
    expect(gh.calls.map((c) => c.url)).toEqual([
      "https://api.github.com/repos/acme/web/commits/main",
      `https://api.github.com/repos/acme/web/contents/.devcontainer/devcontainer.json?ref=${SHA_A}`,
      `https://api.github.com/repos/acme/api/contents/.devcontainer/api/devcontainer.json?ref=${SHA_C}`,
      "https://api.github.com/repos/acme/docs/commits/main",
    ]);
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
    expect(docs.kind).toBe("workspace");
    expect(docs.devcontainer.status).toBe("invalid");
    if (docs.devcontainer.status === "invalid")
      expect(docs.devcontainer.errors[0]).toContain(
        "fleet repo `acme/docs`: cannot resolve ref `gone` to a commit",
      );
    // …and the failure ROUTES on its status, not its kind: the cross-check
    // refuses the fleet, the plan throws — a workspace with sha "" never
    // reaches a record (review wave).
    const warnings: string[] = [];
    const errors = fleetCrossCheck(r, warnings);
    expect(errors.some((e) => e.includes("cannot resolve ref `gone`"))).toBe(
      true,
    );
    expect(() => planPod(r, "alice", r.host.spec, {})).toThrow(
      "planPod: fleet workspace `acme/docs` did not resolve — fleet repo `acme/docs`: cannot resolve ref `gone`",
    );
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
    expect(api).toMatchObject({ kind: "container", sshPort: 2202, sha: SHA_C });
    if (api.devcontainer.status !== "invalid") throw new Error("unreachable");
    expect(api.devcontainer.errors[0]).toContain(
      `fleet repo \`acme/api\`: no \`.devcontainer/missing.json\` at ref \`${SHA_C}\` — every fleet repo carries its dev-container file at the pinned ref`,
    );
  });

  it("`only:` reads one entry — a workspace included — and its ssh port is the fleet-wide one", async () => {
    const { file } = fleetDir(POD);
    const gh = githubPod();
    const api = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
      only: ["https://github.com/acme/api"],
    });
    expect(api.repos.map((x) => [x.slug, x.sshPort])).toEqual([
      ["acme/api", 2202],
    ]);
    const docs = await readFleetFile(file, {
      resolvers: { fetchText: gh.fetchText, env: {} },
      only: ["acme/docs"],
    });
    expect(docs.repos.map((x) => [x.slug, x.kind, x.sshPort])).toEqual([
      ["acme/docs", "workspace", undefined],
    ]);
    expect(gh.calls.map((c) => c.url)).toEqual([
      `https://api.github.com/repos/acme/api/contents/.devcontainer/api/devcontainer.json?ref=${SHA_C}`,
      "https://api.github.com/repos/acme/docs/commits/main",
    ]);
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
    expect(bare.warnings).toContainEqual(
      expect.stringContaining("`pod.limits.memory` is not set"),
    );
    const named = await warn(POD_LIMITED);
    expect(named.warnings.join("\n")).not.toContain("pod.limits.memory");
  });

  it("online: zero warnings for the baseline pod; rows carry kind and sshPort, a workspace's path is null", async () => {
    const { file } = fleetDir(POD_LIMITED);
    const r = await validateFile(file, {
      resolvers: { fetchText: githubPod().fetchText, env: {} },
    });
    expect(r.kind).toBe("fleet");
    if (r.kind !== "fleet") throw new Error("unreachable");
    expect(r.errors).toEqual([]);
    // Only the per-repo "no pull token" notes the images earn on their own;
    // no "one developer holds ONE of these two" — every member is on the apex.
    expect(r.warnings).toEqual([
      expect.stringContaining(
        "acme/web: image.ref `ghcr.io/acme/web-dev:latest` has no pull token",
      ),
      expect.stringContaining(
        "acme/api: image.ref `ghcr.io/acme/api-dev:latest` has no pull token",
      ),
    ]);
    expect(r.repos).toEqual([
      expect.objectContaining({
        slug: "acme/web",
        kind: "container",
        sshPort: 2201,
        devcontainerPath: ".devcontainer/devcontainer.json",
      }),
      expect.objectContaining({
        slug: "acme/api",
        kind: "container",
        sshPort: 2202,
        devcontainerPath: ".devcontainer/api/devcontainer.json",
      }),
      expect.objectContaining({
        slug: "acme/docs",
        kind: "workspace",
        sshPort: null,
        devcontainerPath: null,
        sha: SHA_B,
      }),
    ]);
    expect(r.read?.pod?.default).toBe("acme/api");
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
    expect(online.ok).toBe(true);
    expect(online.warnings).toContain(expected);
    const offline = await cli(["validate", file, "--offline"]);
    expect(offline.code).toBe(0);
    expect(offline.err).toEqual([
      "warning: 3 repo(s) not fetched (--offline): refs unresolved, dev-container files unread",
      `warning: ${expected}`,
    ]);
  });

  it("--offline lists workspace entries as such and every member's ssh port; --json rows carry kind, sshPort and a null path", async () => {
    const { file } = fleetDir(POD);
    const text = await cli(["validate", file, "--offline"]);
    expect(text.code).toBe(0);
    expect(text.out.join("\n")).toBe(
      [
        `${file}: fleet OK (host acme-hel1 from ${path.join(path.dirname(file), "hosts", "acme-hel1.yml")}), 3 repo(s):`,
        "  acme/web@main (.devcontainer/devcontainer.json, ssh :2201, not fetched)",
        `  acme/api@${SHA_C} (.devcontainer/api/devcontainer.json, ssh :2202, not fetched)`,
        "  acme/docs@main (workspace, not fetched)",
      ].join("\n"),
    );
    const json = await cli(["validate", file, "--offline", "--json"]);
    expect(json.code).toBe(0);
    const report = JSON.parse(json.out.join("")) as { repos: unknown[] };
    expect(report.repos).toEqual([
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
    expect(parse("").success).toBe(true);
    const r = parse(`policy:
  allowedRegions: [hel1, WEUR]
  requiredLabels: { team: "", env: prod }
  protectedKinds: [bucket, dns]
  maxStages: 3`);
    expect(r.success).toBe(true);
    expect(r.data?.policy).toEqual({
      allowedRegions: ["hel1", "WEUR"],
      requiredLabels: { team: "", env: "prod" },
      protectedKinds: ["bucket", "dns"],
      maxStages: 3,
    });
  });

  it.each([
    ["an unknown rule", "policy: { allowAnything: true }"],
    ["an empty allowedRegions", "policy: { allowedRegions: [] }"],
    ["an unknown kind", "policy: { protectedKinds: [queue] }"],
    ["maxStages 0", "policy: { maxStages: 0 }"],
    ["a label key with a space", 'policy: { requiredLabels: { "a b": x } }'],
  ])("refuses %s", (_name, block) => {
    expect(parse(block).success).toBe(false);
  });

  it("accepts an owner slug on an entry and refuses anything else", () => {
    expect(parse("", "    owner: platform-team\n").success).toBe(true);
    expect(parse("", "    owner: Platform Team\n").success).toBe(false);
    expect(parse("", '    owner: ""\n').success).toBe(false);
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
    expect(none.integrations).toEqual([]);
    const one = parse(TOOLS);
    expect(one.success && one.data.integrations).toEqual([
      { ...TOOLS, scopes: [] },
    ]);
  });

  it.each([
    ["an address over http", { api: "http://tools.example.com/api" }, "api"],
    ["a slash at the end", { api: "https://tools.example.com/api/" }, "api"],
    ["a query", { api: "https://tools.example.com/api?x=1" }, "api"],
    ["a name that is no slug", { name: "My Tools" }, "name"],
    ["no label", { label: "" }, "label"],
    ["a key it does not know", { appOnly: true }, undefined],
  ])("refuses %s", (_what, over, field) => {
    const r = parse({ ...TOOLS, ...over });
    expect(r.success).toBe(false);
    const paths = r.error?.issues.map((x) => x.path) ?? [];
    expect(paths).toContainEqual(
      field ? ["integrations", 0, field] : ["integrations", 0],
    );
  });

  it("refuses the same name twice", () => {
    const r = parse(TOOLS, TOOLS);
    expect(r.error && formatIssues(r.error.issues)).toContain(
      "`tools` is listed twice",
    );
  });
});
