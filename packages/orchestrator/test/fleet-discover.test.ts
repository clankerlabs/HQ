import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import { loadContainerInput } from "../src/container/load-input.ts";
import { expandFleet, renderDiscoveryLine } from "../src/fleet/discover.ts";
import { readFleet } from "../src/fleet/read.ts";
import {
  allocateSshPorts,
  FleetSchema,
  globMatches,
  type Fleet,
} from "../src/schema/fleet.ts";
import { formatIssues } from "../src/validate/issues.ts";
import { fakeGithub, type FakeRepo } from "./helpers/fake-github.ts";

/**
 * `discover:` — a rule that lists a GitHub organisation's repositories
 * (`GET /orgs/{org}/repos`, the one seam `fetchText`, faked here) and
 * expands to entries at read time. Nothing here touches the network.
 */
const HOST_FIXTURE = path.join(
  import.meta.dirname,
  "fixtures",
  "manifests",
  "hosts",
  "acme-hel1.yml",
);
const sha = (n: number) => n.toString(16).padStart(2, "0").repeat(20);

const fileFor = (i: number) =>
  JSON.stringify({
    image: "acme/x",
    forwardPorts: [3000 + i],
    portsAttributes: { [String(3000 + i)]: { label: `p${i}` } },
    customizations: {
      orchestrator: { ports: { [`p${i}`]: { auth: "none" } } },
    },
  });
const FILE = fileFor(0);

interface Listed {
  name: string;
  topics?: string[];
  archived?: boolean;
  default_branch?: string;
}

/** A fake organisation: the listing endpoint (paged by 100) layered over fakeGithub for the files. */
function fakeOrg(
  org: string,
  repos: Listed[],
  over: {
    status?: number;
    body?: string;
    users?: boolean;
  } = {},
) {
  const files: Record<string, FakeRepo> = {};
  repos.forEach((r, i) => {
    files[`${org}/${r.name}`] = {
      branches: {
        [r.default_branch ?? "main"]: sha(i + 1),
        develop: sha(i + 1),
      },
      files: { ".devcontainer/devcontainer.json": fileFor(i) },
    };
  });
  const gh = fakeGithub(files);
  const listCalls: string[] = [];
  return {
    calls: gh.calls,
    listCalls,
    fetchText: async (url: string, headers: Record<string, string>) => {
      const m =
        /^https:\/\/api\.github\.com\/(orgs|users)\/([^/]+)\/repos\?per_page=(\d+)&page=(\d+)&type=all$/.exec(
          url,
        );
      if (!m) return gh.fetchText(url, headers);
      listCalls.push(url);
      if (m[2] !== org || (m[1] === "users") !== (over.users ?? false))
        throw new Error(`GET ${url} → HTTP 404`);
      if (over.status) throw new Error(`GET ${url} → HTTP ${over.status}`);
      if (over.body !== undefined) return over.body;
      const per = Number(m[3]);
      const page = Number(m[4]);
      return JSON.stringify(
        repos.slice((page - 1) * per, page * per).map((r) => ({
          name: r.name,
          full_name: `${org}/${r.name}`,
          topics: r.topics ?? [],
          archived: r.archived ?? false,
          default_branch: r.default_branch ?? "main",
        })),
      );
    },
  };
}

const ACCESS = "    access:\n      github:\n        org: acme\n";

function fleetText(extra: string, repos = ""): string {
  return `version: 1\nhost: ./hosts/acme-hel1.yml\npod: {}\n${repos ? `repos:\n${repos}` : ""}${extra}`;
}

function parse(text: string): Fleet {
  return FleetSchema.parse(yaml.parse(text));
}

function twentyFive(): Listed[] {
  return Array.from({ length: 25 }, (_, i) => ({
    name: `svc-${String(i).padStart(2, "0")}`,
    // every fifth repository carries the topic
    topics: i % 5 === 0 ? ["orchestrator", "other"] : ["other"],
  }));
}

function fleetDir(text: string): string {
  const dir = tempDir("discover-");
  fs.mkdirSync(path.join(dir, "hosts"));
  fs.copyFileSync(HOST_FIXTURE, path.join(dir, "hosts", "acme-hel1.yml"));
  const file = path.join(dir, "factory.yml");
  fs.writeFileSync(file, text);
  return file;
}

const RULE = (extra = "") =>
  `discover:\n  - org: acme\n    topic: orchestrator\n${ACCESS}${extra}`;

describe("discover: the schema", () => {
  const issues = (text: string) => {
    const r = FleetSchema.safeParse(yaml.parse(text));
    if (r.success) throw new Error("expected a refusal");
    return formatIssues(r.error.issues);
  };

  it("a fleet may list nothing but a rule; defaults are plan-only, no exclusions", () => {
    const f = parse(fleetText(RULE()));
    assert.deepEqual(f.repos, []);
    assert.equal(f.discover!.length, 1);
    assertParts(f.discover![0], {
      org: "acme",
      topic: "orchestrator",
      exclude: [],
      autoJoin: "plan-only",
      enabled: true,
      devcontainer: ".devcontainer/devcontainer.json",
    });
    assert.equal(f.discover![0]!.exclude.length, 0);
  });

  it("a fleet with neither repos nor rules is refused", () => {
    assert.match(
      issues("version: 1\nhost: ./hosts/acme-hel1.yml\n"),
      /lists no repository/,
    );
  });

  it("a rule needs `access.github` like an entry, refuses unknown keys, a bad topic, a pinned ssh port", () => {
    assert.match(issues(fleetText("discover:\n  - org: acme\n")), /access/);
    assert.match(issues(fleetText(RULE("    frobnicate: 1\n"))), /frobnicate/);
    assert.match(
      issues(
        fleetText(RULE().replace("topic: orchestrator", "topic: Not A Topic")),
      ),
      /topic/,
    );
    assert.match(
      issues(fleetText(RULE("    pod:\n      sshPort: 2250\n"))),
      /cannot pin `pod.sshPort`/,
    );
    assert.match(issues(fleetText(RULE("    autoJoin: always\n"))), /autoJoin/);
  });

  it("a workspace rule (`devcontainer: false`) needs a pod, like an entry", () => {
    assert.match(
      issues(
        `version: 1\nhost: ./hosts/acme-hel1.yml\n${RULE("    devcontainer: false\n")}`,
      ),
      /POD/,
    );
  });

  it("`pod.default` may name a repository a rule supplies; a stranger is still refused", () => {
    assert.equal(
      FleetSchema.safeParse(
        yaml.parse(
          fleetText(RULE()).replace("pod: {}", "pod:\n  default: acme/svc-00"),
        ),
      ).success,
      true,
    );
    assert.match(
      issues(
        fleetText(RULE()).replace("pod: {}", "pod:\n  default: other/svc-00"),
      ),
      /not listed in `repos`/,
    );
  });

  it("globs: `*` and `?`, case-insensitive, whole-name", () => {
    assert.equal(globMatches("svc-*", "svc-00"), true);
    assert.equal(globMatches("svc-0?", "svc-07"), true);
    assert.equal(globMatches("svc-0?", "svc-100"), false);
    assert.equal(globMatches("SVC-00", "svc-00"), true);
    assert.equal(globMatches("a.b", "axb"), false);
  });
});

describe("discover: expansion", () => {
  const rows = (read: Awaited<ReturnType<typeof readFleet>>) =>
    read.repos.map((r) => ({
      slug: r.slug,
      ref: r.ref,
      sha: r.sha,
      kind: r.kind,
      sshPort: r.sshPort,
      path: r.devcontainerPath,
    }));
  const readOf = (text: string, org: ReturnType<typeof fakeOrg>) =>
    readFleet(parse(text), {
      baseDir: path.dirname(fleetDir(text)),
      label: "factory.yml",
      resolvers: { fetchText: org.fetchText, env: {} },
    });

  it("a faked organisation of 25 repositories expands to the tagged ones with the SAME entries and ssh ports as a hand-written twin", async () => {
    const org = fakeOrg("acme", twentyFive());
    const discovered = await readOf(
      fleetText(RULE("    autoJoin: join\n")),
      org,
    );
    const tagged = ["svc-00", "svc-05", "svc-10", "svc-15", "svc-20"];
    assert.deepEqual(
      discovered.repos.map((r) => r.slug),
      tagged.map((n) => `acme/${n}`),
    );
    assert.equal(
      discovered.repos.every((r) => r.source === "discovered"),
      true,
    );

    const twin = await readOf(
      fleetText(
        "",
        tagged
          .map(
            (n) =>
              `  - url: https://github.com/acme/${n}\n    ref: main\n${ACCESS}`,
          )
          .join(""),
      ),
      org,
    );
    assert.deepEqual(rows(discovered), rows(twin));
    assert.deepEqual(
      rows(discovered).map((r) => r.sshPort),
      [2201, 2202, 2203, 2204, 2205],
    );
    // The expanded entry IS the hand-written one (the entries differ in nothing).
    assert.deepEqual(discovered.fleet.repos, twin.fleet.repos);
    assert.equal(discovered.fleet.discover, undefined);
    // One listing call, one ref lookup + one file per entry — never a file for an untagged repo.
    assert.equal(org.listCalls.length, 1);
    assert.equal(
      org.calls.some((c) => c.url.includes("/repos/acme/svc-01/")),
      false,
    );
  });

  it("pages through a listing past 100 repositories", async () => {
    const many = Array.from({ length: 230 }, (_, i) => ({
      name: `r${String(i).padStart(3, "0")}`,
      topics: i % 2 ? ["orchestrator"] : [],
    }));
    const org = fakeOrg("acme", many);
    const x = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n"))),
      { fetchText: org.fetchText, env: {} },
    );
    assert.equal(x.discovery[0]!.listed, 115);
    assert.equal(x.fleet.repos.length, 115);
    assert.equal(org.listCalls.length, 3);
  });

  it("archived repositories are never taken; a repository's own default branch is the ref unless the rule says one", async () => {
    const org = fakeOrg("acme", [
      { name: "old", topics: ["orchestrator"], archived: true },
      { name: "trunk", topics: ["orchestrator"], default_branch: "trunk" },
    ]);
    const x = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n"))),
      { fetchText: org.fetchText, env: {} },
    );
    assert.deepEqual(
      x.fleet.repos.map((r) => [r.url, r.ref]),
      [["https://github.com/acme/trunk", "trunk"]],
    );
    const pinned = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n    ref: develop\n"))),
      { fetchText: org.fetchText, env: {} },
    );
    assert.equal(pinned.fleet.repos[0]!.ref, "develop");
  });

  it("`exclude` removes names and globs (and `owner/name`), and says so", async () => {
    const org = fakeOrg("acme", twentyFive());
    const x = await expandFleet(
      parse(
        fleetText(
          RULE("    autoJoin: join\n    exclude: [svc-05, 'acme/svc-1*']\n"),
        ),
      ),
      { fetchText: org.fetchText, env: {} },
    );
    assert.deepEqual(
      x.fleet.repos.map((r) => r.url.split("/").pop()),
      ["svc-00", "svc-20"],
    );
    assert.deepEqual(x.discovery[0]!.excluded, [
      "acme/svc-05",
      "acme/svc-10",
      "acme/svc-15",
    ]);
    assert.equal(
      renderDiscoveryLine(x.discovery[0]!),
      "discover acme topic orchestrator: 5 found, 2 joined, 3 excluded",
    );
  });

  it("an explicit entry for the same repository ALWAYS wins (its own ref, `enabled: false`, owner) and keeps its place", async () => {
    const org = fakeOrg("acme", twentyFive());
    const text = fleetText(
      RULE("    autoJoin: join\n"),
      `  - url: acme/svc-05\n    ref: develop\n    enabled: false\n    owner: platform\n${ACCESS}`,
    );
    const read = await readOf(text, org);
    assert.deepEqual(read.skipped, ["acme/svc-05"]);
    assert.deepEqual(
      read.repos.map((r) => [r.slug, r.source ?? "explicit"]),
      [
        ["acme/svc-00", "discovered"],
        ["acme/svc-10", "discovered"],
        ["acme/svc-15", "discovered"],
        ["acme/svc-20", "discovered"],
      ],
    );
    assert.deepEqual(read.discovery![0]!.overridden, ["acme/svc-05"]);
    // Explicit entries come first in the file, so a positional port is theirs.
    assert.equal(read.fleet.repos[0]!.url, "acme/svc-05");
  });

  it("`plan-only` (the default) shows what a rule found and joins NOTHING: no entry, no file read", async () => {
    const org = fakeOrg("acme", twentyFive());
    const read = await readOf(
      fleetText(RULE(), `  - url: acme/svc-01\n    ref: main\n${ACCESS}`),
      org,
    );
    assert.deepEqual(
      read.repos.map((r) => r.slug),
      ["acme/svc-01"],
    );
    const d = read.discovery![0]!;
    assert.equal(d.status, "ok");
    assert.deepEqual(d.joined, []);
    assert.deepEqual(d.pending, [
      "acme/svc-00",
      "acme/svc-05",
      "acme/svc-10",
      "acme/svc-15",
      "acme/svc-20",
    ]);
    assert.equal(
      d.found.every((f) => f.skipped === "pending"),
      true,
    );
    assert.ok(
      renderDiscoveryLine(d).includes("5 pending (autoJoin: plan-only)"),
    );
    assert.equal(
      org.calls.some((c) => /\/repos\/acme\/svc-0[05]\//.test(c.url)),
      false,
    );
  });

  it("the first rule keeps a repository two rules both list; rules keep their own access", async () => {
    const org = fakeOrg("acme", [
      { name: "a", topics: ["orchestrator", "x"] },
      { name: "b", topics: ["x"] },
    ]);
    const x = await expandFleet(
      parse(
        fleetText(
          `discover:\n  - org: acme\n    topic: orchestrator\n    autoJoin: join\n    owner: one\n${ACCESS}  - org: acme\n    topic: x\n    autoJoin: join\n    owner: two\n${ACCESS}`,
        ),
      ),
      { fetchText: org.fetchText, env: {} },
    );
    assert.deepEqual(
      x.fleet.repos.map((r) => [r.url.split("/").pop(), r.owner]),
      [
        ["a", "one"],
        ["b", "two"],
      ],
    );
    assert.deepEqual(x.discovery[1]!.overridden, ["acme/a"]);
  });

  it("a user account is listed through `/users/<login>/repos` when `/orgs/` says 404", async () => {
    const org = fakeOrg("acme", [{ name: "a", topics: ["orchestrator"] }], {
      users: true,
    });
    const x = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n"))),
      { fetchText: org.fetchText, env: {} },
    );
    assert.equal(x.fleet.repos.length, 1);
    assert.equal(org.listCalls.length, 2);
  });

  it("the expanded fleet is validated as a whole: two rules cannot overfill `pod.maxMembers`", async () => {
    const org = fakeOrg("acme", twentyFive());
    await assert.rejects(
      expandFleet(
        parse(
          fleetText(RULE("    autoJoin: join\n")).replace(
            "pod: {}",
            "pod:\n  maxMembers: 2",
          ),
        ),
        { fetchText: org.fetchText, env: {} },
      ),
      { message: /maxMembers/ },
    );
  });

  it("ssh ports stay put when a discovered repository appears in the middle (the pod's ledger)", async () => {
    const before = fakeOrg("acme", twentyFive());
    const a = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n"))),
      { fetchText: before.fetchText, env: {} },
    );
    const first = allocateSshPorts(a.fleet);
    assertParts(Object.fromEntries(first.ports), {
      "acme/svc-00": 2201,
      "acme/svc-05": 2202,
      "acme/svc-10": 2203,
    });
    // svc-07 gets the topic: it sorts between svc-05 and svc-10.
    const grown = twentyFive();
    grown[7]!.topics = ["orchestrator"];
    const after = fakeOrg("acme", grown);
    const b = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n"))),
      { fetchText: after.fetchText, env: {} },
    );
    assert.deepEqual(
      b.fleet.repos.map((r) => r.url.split("/").pop()),
      ["svc-00", "svc-05", "svc-07", "svc-10", "svc-15", "svc-20"],
    );
    // Without a ledger the middle insertion would shift everyone after it…
    assert.equal(allocateSshPorts(b.fleet).ports.get("acme/svc-10"), 2204);
    // …with the pod's ledger nobody moves and the newcomer takes a free port.
    const next = allocateSshPorts(b.fleet, first.ledger);
    assert.deepEqual(Object.fromEntries(next.ports), {
      "acme/svc-00": 2201,
      "acme/svc-05": 2202,
      "acme/svc-10": 2203,
      "acme/svc-15": 2204,
      "acme/svc-20": 2205,
      "acme/svc-07": 2206,
    });
  });
});

describe("discover: a listing that cannot be read removes nothing", () => {
  const rule = parse(fleetText(RULE("    autoJoin: join\n")));
  const retain = [
    {
      slug: "acme/svc-05",
      url: "https://github.com/acme/svc-05",
      sha: sha(9),
      devcontainerPath: ".devcontainer/devcontainer.json",
      kind: "container" as const,
    },
    {
      slug: "acme/ws",
      url: "https://github.com/acme/ws",
      sha: sha(8),
      devcontainerPath: "",
      kind: "workspace" as const,
    },
    {
      slug: "other/elsewhere",
      url: "https://github.com/other/elsewhere",
      sha: sha(7),
      devcontainerPath: ".devcontainer/devcontainer.json",
      kind: "container" as const,
    },
  ];
  const failures: [string, Parameters<typeof fakeOrg>[2], RegExp][] = [
    ["a 404", { status: 404 }, /HTTP 404/],
    ["a 502", { status: 502 }, /HTTP 502/],
    ["a redirect (301)", { status: 301 }, /HTTP 301/],
    ["an empty page", { body: "[]" }, /empty/],
    ["a body that is not JSON", { body: "<html>" }, /not JSON/],
    [
      "a body that is not a list",
      { body: '{"message":"x"}' },
      /not a repository list/,
    ],
  ];
  for (const [n, over, why] of failures)
    it(`${n}: the rule is \`unreachable\`, the previous members of its organisation are carried forward pinned at their sha, nothing else is added`, async () => {
      const org = fakeOrg("acme", twentyFive(), over);
      const x = await expandFleet(rule, {
        fetchText: org.fetchText,
        env: {},
        retain,
      });
      const d = x.discovery[0]!;
      assert.equal(d.status, "unreachable");
      assert.match(d.reason!, why);
      assert.deepEqual(d.retained, ["acme/svc-05", "acme/ws"]);
      assert.deepEqual(
        x.fleet.repos.map((r) => [
          r.url.split("/").pop(),
          r.ref,
          r.devcontainer,
        ]),
        [
          ["svc-05", sha(9), ".devcontainer/devcontainer.json"],
          ["ws", sha(8), false],
        ],
      );
      assert.deepEqual([...x.retained], ["acme/svc-05", "acme/ws"]);
      assert.match(
        renderDiscoveryLine(d),
        /UNREACHABLE .* nothing removed; kept acme\/svc-05, acme\/ws/,
      );
    });

  it("readFleet marks the carried members `retained` and still reads them at their pinned sha", async () => {
    const org = fakeOrg("acme", twentyFive(), { status: 404 });
    const gh = fakeGithub({
      "acme/svc-05": {
        shas: [sha(9)],
        files: { ".devcontainer/devcontainer.json": FILE },
      },
      "acme/ws": { shas: [sha(8)], files: {} },
    });
    const read = await readFleet(rule, {
      baseDir: path.dirname(fleetDir(fleetText(RULE()))),
      label: "factory.yml",
      resolvers: {
        env: {},
        fetchText: (u, h) =>
          /\/repos\?/.test(u) ? org.fetchText(u, h) : gh.fetchText(u, h),
      },
      retain,
    });
    assert.deepEqual(
      read.repos.map((r) => [r.slug, r.kind, r.sha, r.source, r.retained]),
      [
        ["acme/svc-05", "container", sha(9), "discovered", true],
        ["acme/ws", "workspace", sha(8), "discovered", true],
      ],
    );
  });

  it("a `plan-only` rule carries nothing (it brought nothing in), and no retained member is invented without a record", async () => {
    const org = fakeOrg("acme", twentyFive(), { status: 404 });
    const planOnly = await expandFleet(parse(fleetText(RULE())), {
      fetchText: org.fetchText,
      env: {},
      retain,
    });
    assert.deepEqual(planOnly.fleet.repos, []);
    assert.equal(planOnly.discovery[0]!.status, "unreachable");
    const bare = await expandFleet(rule, {
      fetchText: org.fetchText,
      env: {},
    });
    assert.deepEqual(bare.fleet.repos, []);
  });

  it("an explicit entry is never shadowed by a carried member", async () => {
    const org = fakeOrg("acme", twentyFive(), { status: 404 });
    const x = await expandFleet(
      parse(
        fleetText(
          RULE("    autoJoin: join\n"),
          `  - url: acme/svc-05\n    ref: main\n${ACCESS}`,
        ),
      ),
      { fetchText: org.fetchText, env: {}, retain },
    );
    assert.deepEqual(
      x.fleet.repos.map((r) => r.ref),
      ["main", sha(8)],
    );
  });
});

describe("discover: validate and plan print the expansion", () => {
  const cli = async (argv: string[], fetchText: never) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(argv, {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: {},
      containerDeps: {
        fetch: async (
          url: string,
          init?: { headers?: Record<string, string> },
        ) => {
          try {
            const text = await (
              fetchText as (
                u: string,
                h: Record<string, string>,
              ) => Promise<string>
            )(url, init?.headers ?? {});
            return {
              status: 200,
              text: async () => text,
              json: async () => JSON.parse(text),
            };
          } catch (e) {
            const m = /HTTP (\d+)/.exec((e as Error).message);
            return {
              status: Number(m?.[1] ?? 404),
              text: async () => "",
              json: async () => ({}),
            };
          }
        },
      } as never,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("validate lists discovered entries, pending ones and the rule's line; `--json` rows carry `source`", async () => {
    const org = fakeOrg("acme", twentyFive());
    const file = fleetDir(
      fleetText(RULE(), `  - url: acme/svc-01\n    ref: main\n${ACCESS}`),
    );
    const r = await cli(["validate", file], org.fetchText as never);
    assert.equal(r.code, 0);
    assert.ok(
      r.out.includes("discover acme topic orchestrator: 5 found, 5 pending"),
      r.out,
    );
    assert.ok(r.out.includes("acme/svc-05@main (pending: not joined)"), r.out);
    const j = await cli(["validate", file, "--json"], org.fetchText as never);
    const report = JSON.parse(j.out) as {
      repos: { slug: string; source: string }[];
      discovery: { pending: string[] }[];
    };
    assert.equal(report.repos.length, 1);
    assertParts(report.repos[0]!, {
      slug: "acme/svc-01",
      source: "explicit",
    });
    assert.equal(report.discovery[0]!.pending.length, 5);

    const joined = fleetDir(fleetText(RULE("    autoJoin: join\n")));
    const k = await cli(["validate", joined, "--json"], org.fetchText as never);
    const rep = JSON.parse(k.out) as {
      repos: { slug: string; source: string }[];
    };
    assert.deepEqual(
      rep.repos.map((x) => x.source),
      Array(5).fill("discovered"),
    );
    const text = await cli(["validate", joined], org.fetchText as never);
    assert.ok(text.out.includes("acme/svc-00@main"), text.out);
    assert.ok(text.out.includes(", discovered)"), text.out);
  });

  it("an unreachable listing is a WARNING (validate still passes) naming the rule", async () => {
    const org = fakeOrg("acme", twentyFive(), { status: 404 });
    const file = fleetDir(
      fleetText(
        RULE("    autoJoin: join\n"),
        `  - url: acme/svc-01\n    ref: main\n${ACCESS}`,
      ),
    );
    const r = await cli(["validate", file], org.fetchText as never);
    assert.equal(r.code, 0);
    assert.ok(
      r.err.includes("warning: discover acme topic orchestrator: UNREACHABLE"),
      r.err,
    );
  });

  it("offline, a rule is not expanded and the run says so", async () => {
    const file = fleetDir(
      fleetText(
        RULE("    autoJoin: join\n"),
        `  - url: acme/svc-01\n    ref: main\n${ACCESS}`,
      ),
    );
    const r = await cli(["validate", file, "--offline"], (() => {
      throw new Error("no network offline");
    }) as never);
    assert.equal(r.code, 0);
    assert.ok(
      r.err.includes("1 discover rule(s) not expanded (--offline)"),
      r.err,
    );
  });
});

describe("discover: the container verbs", () => {
  const load = (
    text: string,
    org: ReturnType<typeof fakeOrg>,
    entry?: string,
  ) =>
    loadContainerInput({
      manifestPath: fleetDir(text),
      user: "alice",
      entry,
      env: {},
      root: process.cwd(),
      resolvers: { env: {}, fetchText: org.fetchText },
    });

  it("a joined discovered repository is a pod member and a valid `--entry`", async () => {
    const org = fakeOrg("acme", twentyFive());
    const r = await load(
      fleetText(RULE("    autoJoin: join\n")),
      org,
      "acme/svc-05",
    );
    assert.equal(r.ok, true);
    if (r.ok && "pod" in r.input)
      assert.deepEqual(
        r.input.members.map((m) => m.plan.slug),
        [
          "acme/svc-00",
          "acme/svc-05",
          "acme/svc-10",
          "acme/svc-15",
          "acme/svc-20",
        ],
      );
  });

  it("a plan-only repository is not an entry: the run lists no such entry", async () => {
    const org = fakeOrg("acme", twentyFive());
    const r = await load(
      fleetText(RULE(), `  - url: acme/svc-01\n    ref: main\n${ACCESS}`),
      org,
      "acme/svc-05",
    );
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.errors.join(), /lists no entry for acme\/svc-05/);
  });

  it("a `join` rule whose listing is unreachable stops a developer's verb (it cannot confirm what to keep)", async () => {
    const org = fakeOrg("acme", twentyFive(), { status: 502 });
    const r = await load(
      fleetText(
        RULE("    autoJoin: join\n"),
        `  - url: acme/svc-01\n    ref: main\n${ACCESS}`,
      ),
      org,
    );
    assert.equal(r.ok, false);
    if (!r.ok)
      assert.match(r.errors.join(), /UNREACHABLE.*stops rather than drop/s);
  });
});
