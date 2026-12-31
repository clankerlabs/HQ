// The release check itself (src/release-check): what it reads in a project, which releases it finds worth taking, and
// what it tells HQ. The other half, what HQ makes of it, is release-checks.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import type { Json } from "@clankerlabs/common/testing";
import { check } from "../src/release-check/check.ts";
import {
  affected,
  filesToRead,
  fixedIn,
  highlights,
  imagesOf,
  locked,
  projectOf,
  releasedBy,
  repositoryOf,
  usesOf,
  worthTaking,
} from "../src/release-check/rules.ts";
import { FILES, RELEASES, now, publicWorld } from "./fake-releases.ts";

const HQ = "https://hq.test/hooks/ws~h1/secret";
/** Runs a check against the made-up world; HQ makes a task of all it is told. */
async function run({
  lookAt = 12,
  leaveOut = [] as string[],
  projects = ["acme/shop", "acme/site"],
  world = publicWorld(),
} = {}) {
  const told: Json[] = [];
  const sent: { url: string; auth: string | undefined }[] = [];
  const result = await check({
    now,
    token: "stand-in",
    hq: HQ,
    lookAt,
    leaveOut,
    fetch: async (url, init) => {
      if (url !== HQ) {
        sent.push({ url, auth: init?.headers?.authorization });
        return world(url);
      }
      const body = JSON.parse(init!.body!);
      told.push(body);
      return Response.json(
        Object.keys(body).length ? { task: "m1" } : { projects },
      );
    },
  }).catch((e) => e);
  return {
    result,
    sent,
    suggestions: told.flatMap((b) => b.suggestion ?? []),
  };
}

test("it suggests what adds something or is a security fix, security first, and packages of one release together", async () => {
  const { result, suggestions } = await run();
  assert.deepEqual(result, { found: 7, suggested: 4, tasks: 4, problems: [] });
  assert.deepEqual(
    suggestions.map((s) => [s.key, s.also, s.from, s.to, s.security.length]),
    [
      ["image:traefik", [], "3.3.7", "3.8.3", 1],
      ["npm:parser", [], "1.4.0", "1.4.2", 1],
      ["npm:react", ["npm:react-dom"], "19.0.0", "19.1.0", 0],
      ["npm:@acme/kit", [], "2.1.0", "2.2.0", 0],
    ],
  );
  assert.deepEqual(suggestions[0]!.adds.slice(0, 2), [
    "docker: Add health checks to the Docker provider",
    "k8s: Support Gateway API v1.7",
  ]);
  assert.deepEqual(suggestions[2]!.adds, [
    "Activity: a new way to hide and restore the UI and internal state of its children",
  ]);
  assert.equal(
    suggestions[1]!.url,
    "https://github.com/acme/parser/releases/tag/v1.4.2",
  );
  assert.deepEqual(
    [suggestions[0]!.projects, suggestions[2]!.projects],
    [["shop"], ["shop", "site"]],
  );
});

test("only so many are looked at, images first and then what most projects need; security is watched for all", async () => {
  const keys = async (options: { lookAt: number }) =>
    (await run(options)).suggestions.map(
      (s) => `${s.key} ${s.to} ${s.adds.length}`,
    );
  assert.deepEqual(await keys({ lookAt: 0 }), [
    "image:traefik 3.6.1 0",
    "npm:parser 1.4.2 0",
  ]);
  assert.deepEqual(await keys({ lookAt: 4 }), [
    "image:traefik 3.8.3 3",
    "npm:parser 1.4.2 0",
    "npm:react 19.1.0 1",
  ]);
});

test("a name that is left out gets no features suggested, and its security fixes all the same", async () => {
  const { suggestions } = await run({
    leaveOut: ["traefik", "react", "react-dom"],
  });
  assert.deepEqual(
    suggestions.map((s) => [s.key, s.to]),
    [
      ["npm:parser", "1.4.2"],
      ["image:traefik", "3.6.1"],
      ["npm:@acme/kit", "2.2.0"],
    ],
  );
});

test("the GitHub account goes to GitHub and nowhere else", async () => {
  const { sent } = await run();
  for (const { url, auth } of sent)
    assert.equal(
      auth,
      url.startsWith("https://api.github.com/") ? "Bearer stand-in" : undefined,
      url,
    );
});

test("a project the account cannot read is named, and the others are still looked at", async () => {
  const { result } = await run({ projects: ["acme/site", "acme/gone"] });
  assert.equal(result.found, 2);
  assert.deepEqual(result.problems, [
    "acme/gone could not be read with this GitHub account",
  ]);
});

test("a check that breaks off says why, and never that there is nothing new", async () => {
  const world = publicWorld();
  const { result } = await run({
    world: (url) =>
      url.includes("/advisories")
        ? new Response("{}", { status: 403 })
        : world(url),
  });
  assert.match(result.message, /GitHub answered 403/);
});

test("versions installed, as four kinds of lockfile say them", () => {
  assert.equal(
    locked(
      "pnpm-lock.yaml",
      FILES["acme/shop"]!["pnpm-lock.yaml"]!,
      "apps/api/",
      "parser",
      "^1.0.0",
    ),
    "1.4.0",
  );
  assert.equal(
    locked(
      "pnpm-lock.yaml",
      FILES["acme/shop"]!["pnpm-lock.yaml"]!,
      "",
      "parser",
      "^1.0.0",
    ),
    null,
    "another part of the project needs it, not this one",
  );
  const npm = JSON.stringify({
    packages: {
      "node_modules/a": { version: "1.5.0" },
      "apps/x/node_modules/a": { version: "2.0.1" },
    },
  });
  assert.equal(locked("package-lock.json", npm, "", "a", "^1.0.0"), "1.5.0");
  assert.equal(
    locked("package-lock.json", npm, "apps/x/", "a", "^2.0.0"),
    "2.0.1",
  );
  assert.equal(
    locked(
      "yarn.lock",
      '"@a/b@^1.0.0", "@a/b@^1.2.0":\n  version "1.9.0"\n',
      "",
      "@a/b",
      "^1.2.0",
    ),
    "1.9.0",
  );
  assert.equal(
    locked(
      "yarn.lock",
      '"a@npm:^1.0.0":\n  version: 1.9.0\n',
      "",
      "a",
      "^1.0.0",
    ),
    "1.9.0",
  );
  assert.equal(
    locked(
      "bun.lock",
      '    "a": ["a@1.7.0", "", {}, "sha512-x"],\n',
      "",
      "a",
      "^1.0.0",
    ),
    "1.7.0",
  );
});

test("without a lockfile a range names its lowest version, and is not said to run", () => {
  assert.deepEqual(
    usesOf(
      new Map([
        [
          "package.json",
          JSON.stringify({
            dependencies: {
              a: "^1.2.3",
              b: "2.0.0",
              c: "*",
              d: "1.0.0-beta.1",
              e: "acme/e",
              f: "npm:g@1.0.0",
            },
          }),
        ],
      ]),
    ),
    [
      { key: "npm:a", version: "1.2.3", runs: false },
      { key: "npm:b", version: "2.0.0", runs: true },
    ],
  );
});

test("images: names as they are pulled, versions only where one is fixed", () => {
  const text =
    'FROM --platform=$BUILDPLATFORM docker.io/library/redis:7.4.1-alpine3.20 AS x\nFROM ghcr.io/acme/tool:v1.2\nFROM node:22\nFROM x:latest\n  image: "grafana/grafana:11.4.0"\nimage: ${A}:1.2.3\n';
  assert.deepEqual(
    imagesOf(text).map((u) => `${u.key} ${u.version}`),
    [
      "image:redis 7.4.1",
      "image:ghcr.io/acme/tool 1.2.0",
      "image:grafana/grafana 11.4.0",
    ],
  );
  assert.equal(projectOf("redis"), "redis/redis");
  assert.equal(projectOf("ghcr.io/acme/tool"), "acme/tool");
  assert.equal(projectOf("postgres"), null);
  assert.equal(projectOf("constructor"), null);
});

test("which files are read: near the top first, and no more than asked", () => {
  assert.deepEqual(
    filesToRead(
      [
        "a/b/package.json",
        "node_modules/x/package.json",
        "package.json",
        "pnpm-lock.yaml",
        "a/pnpm-lock.yaml",
        "a/api.Dockerfile",
        "README.md",
      ],
      2,
    ),
    ["package.json", "a/api.Dockerfile", "pnpm-lock.yaml"],
  );
});

test("the project a package comes from, however it is written", () => {
  for (const r of [
    "acme/kit",
    "github:acme/kit",
    { url: "git+https://github.com/acme/kit.git" },
    { url: "git://github.com/acme/kit.git" },
    { url: "git+ssh://git@github.com/acme/kit.git" },
    { url: "https://github.com/acme/kit/tree/main/packages/a" },
  ])
    assert.equal(repositoryOf(r), "acme/kit", JSON.stringify(r));
  for (const r of [
    null,
    undefined,
    "",
    { url: "https://gitlab.com/acme/kit.git" },
    3,
  ])
    assert.equal(repositoryOf(r), null, JSON.stringify(r));
});

test("a release counts for the package its tag names, once it has settled, and not for a fix alone", () => {
  assert.deepEqual(releasedBy("@acme/kit@2.0.0", "@acme/kit"), [2, 0, 0]);
  assert.equal(releasedBy("@acme/other@2.0.0", "@acme/kit"), null);
  assert.equal(releasedBy("v2.0.0-rc.1", "x"), null);
  const list = (RELEASES["facebook/react"] as Json[]).map((r) => ({
    tag: r.tag_name,
    name: "",
    body: "",
    url: "",
    at: Date.parse(r.published_at),
  }));
  assert.equal(worthTaking(list, "react", "19.0.0", now)!.version, "19.1.0");
  assert.equal(worthTaking(list, "react", "19.1.0", now), null);
  assert.equal(
    worthTaking(
      [{ tag: "v1.0.9", name: "", body: "", url: "", at: 0 }],
      "x",
      "1.0.1",
      now,
    ),
    null,
  );
});

test("ranges of advisories, and the version that is out of them", () => {
  assert.ok(affected(">= 3.0.0, < 3.6.1", "3.3.7"));
  assert.ok(!affected(">= 3.0.0, < 3.6.1", "3.6.1"));
  assert.ok(affected("<= 2.1", "2.1.0"));
  assert.ok(!affected("", "1.0.0"));
  assert.ok(!affected("all of them", "1.0.0"));
  assert.equal(fixedIn(["2.11.3", "3.6.1"], "3.3.7"), "3.6.1");
  assert.equal(fixedIn(["2.0.0"], "1.0.0"), "2.0.0");
  assert.equal(fixedIn([""], "1.0.0"), null);
});

test("what a release says is cut to a few plain lines", () => {
  const lines = highlights([
    "<!-- hidden\n- Added a secret -->\n## Added\n- [Streaming](https://x.test) for `tools` #12\n- chore: tidy\n- Bump a from 1 to 2\n## Dependencies\n- updated something here\n",
  ]);
  assert.deepEqual(lines, ["Streaming for tools"]);
  assert.equal(
    highlights([
      Array.from({ length: 30 }, (_, i) => `- Add thing number ${i}`).join(
        "\n",
      ),
    ]).length,
    6,
  );
  assert.ok(highlights([`- Add ${"x".repeat(500)}`])[0]!.length <= 180);
});
