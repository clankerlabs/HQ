import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run } from "../src/cli.js";
import { loadContainerInput } from "../src/container/input.js";
import { expandFleet, renderDiscoveryLine } from "../src/fleet/discover.js";
import { readFleet } from "../src/fleet/read.js";
import {
  allocateSshPorts,
  FleetSchema,
  globMatches,
  type Fleet,
} from "../src/schema/fleet.js";
import { formatIssues } from "../src/issues.js";
import { fakeGithub, type FakeRepo } from "./helpers/fake-github.js";

/**
 * `discover:` — a rule that lists a GitHub organisation's repositories
 * (`GET /orgs/{org}/repos`, the one seam `fetchText`, faked here) and
 * expands to entries at read time. Nothing here touches the network.
 */
const HOST_FIXTURE = path.join(
  __dirname,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "discover-"));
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
    expect(f.repos).toEqual([]);
    expect(f.discover).toHaveLength(1);
    expect(f.discover![0]).toMatchObject({
      org: "acme",
      topic: "orchestrator",
      exclude: [],
      autoJoin: "plan-only",
      enabled: true,
      devcontainer: ".devcontainer/devcontainer.json",
    });
  });

  it("a fleet with neither repos nor rules is refused", () => {
    expect(issues("version: 1\nhost: ./hosts/acme-hel1.yml\n")).toMatch(
      /lists no repository/,
    );
  });

  it("a rule needs `access.github` like an entry, refuses unknown keys, a bad topic, a pinned ssh port", () => {
    expect(issues(fleetText("discover:\n  - org: acme\n"))).toMatch(/access/);
    expect(issues(fleetText(RULE("    frobnicate: 1\n")))).toMatch(
      /frobnicate/,
    );
    expect(
      issues(
        fleetText(RULE().replace("topic: orchestrator", "topic: Not A Topic")),
      ),
    ).toMatch(/topic/);
    expect(issues(fleetText(RULE("    pod:\n      sshPort: 2250\n")))).toMatch(
      /cannot pin `pod.sshPort`/,
    );
    expect(issues(fleetText(RULE("    autoJoin: always\n")))).toMatch(
      /autoJoin/,
    );
  });

  it("a workspace rule (`devcontainer: false`) needs a pod, like an entry", () => {
    expect(
      issues(
        `version: 1\nhost: ./hosts/acme-hel1.yml\n${RULE("    devcontainer: false\n")}`,
      ),
    ).toMatch(/POD/);
  });

  it("`pod.default` may name a repository a rule supplies; a stranger is still refused", () => {
    expect(
      FleetSchema.safeParse(
        yaml.parse(
          fleetText(RULE()).replace("pod: {}", "pod:\n  default: acme/svc-00"),
        ),
      ).success,
    ).toBe(true);
    expect(
      issues(
        fleetText(RULE()).replace("pod: {}", "pod:\n  default: other/svc-00"),
      ),
    ).toMatch(/not listed in `repos`/);
  });

  it("globs: `*` and `?`, case-insensitive, whole-name", () => {
    expect(globMatches("svc-*", "svc-00")).toBe(true);
    expect(globMatches("svc-0?", "svc-07")).toBe(true);
    expect(globMatches("svc-0?", "svc-100")).toBe(false);
    expect(globMatches("SVC-00", "svc-00")).toBe(true);
    expect(globMatches("a.b", "axb")).toBe(false);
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
    expect(discovered.repos.map((r) => r.slug)).toEqual(
      tagged.map((n) => `acme/${n}`),
    );
    expect(discovered.repos.every((r) => r.source === "discovered")).toBe(true);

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
    expect(rows(discovered)).toEqual(rows(twin));
    expect(rows(discovered).map((r) => r.sshPort)).toEqual([
      2201, 2202, 2203, 2204, 2205,
    ]);
    // The expanded entry IS the hand-written one (the entries differ in nothing).
    expect(discovered.fleet.repos).toEqual(twin.fleet.repos);
    expect(discovered.fleet.discover).toBeUndefined();
    // One listing call, one ref lookup + one file per entry — never a file for an untagged repo.
    expect(org.listCalls).toHaveLength(1);
    expect(org.calls.some((c) => c.url.includes("/repos/acme/svc-01/"))).toBe(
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
    expect(x.discovery[0]!.listed).toBe(115);
    expect(x.fleet.repos).toHaveLength(115);
    expect(org.listCalls).toHaveLength(3);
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
    expect(x.fleet.repos.map((r) => [r.url, r.ref])).toEqual([
      ["https://github.com/acme/trunk", "trunk"],
    ]);
    const pinned = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n    ref: develop\n"))),
      { fetchText: org.fetchText, env: {} },
    );
    expect(pinned.fleet.repos[0]!.ref).toBe("develop");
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
    expect(x.fleet.repos.map((r) => r.url.split("/").pop())).toEqual([
      "svc-00",
      "svc-20",
    ]);
    expect(x.discovery[0]!.excluded).toEqual([
      "acme/svc-05",
      "acme/svc-10",
      "acme/svc-15",
    ]);
    expect(renderDiscoveryLine(x.discovery[0]!)).toBe(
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
    expect(read.skipped).toEqual(["acme/svc-05"]);
    expect(read.repos.map((r) => [r.slug, r.source ?? "explicit"])).toEqual([
      ["acme/svc-00", "discovered"],
      ["acme/svc-10", "discovered"],
      ["acme/svc-15", "discovered"],
      ["acme/svc-20", "discovered"],
    ]);
    expect(read.discovery![0]!.overridden).toEqual(["acme/svc-05"]);
    // Explicit entries come first in the file, so a positional port is theirs.
    expect(read.fleet.repos[0]!.url).toBe("acme/svc-05");
  });

  it("`plan-only` (the default) shows what a rule found and joins NOTHING: no entry, no file read", async () => {
    const org = fakeOrg("acme", twentyFive());
    const read = await readOf(
      fleetText(RULE(), `  - url: acme/svc-01\n    ref: main\n${ACCESS}`),
      org,
    );
    expect(read.repos.map((r) => r.slug)).toEqual(["acme/svc-01"]);
    const d = read.discovery![0]!;
    expect(d.status).toBe("ok");
    expect(d.joined).toEqual([]);
    expect(d.pending).toEqual([
      "acme/svc-00",
      "acme/svc-05",
      "acme/svc-10",
      "acme/svc-15",
      "acme/svc-20",
    ]);
    expect(d.found.every((f) => f.skipped === "pending")).toBe(true);
    expect(renderDiscoveryLine(d)).toContain("5 pending (autoJoin: plan-only)");
    expect(
      org.calls.some((c) => /\/repos\/acme\/svc-0[05]\//.test(c.url)),
    ).toBe(false);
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
    expect(x.fleet.repos.map((r) => [r.url.split("/").pop(), r.owner])).toEqual(
      [
        ["a", "one"],
        ["b", "two"],
      ],
    );
    expect(x.discovery[1]!.overridden).toEqual(["acme/a"]);
  });

  it("a user account is listed through `/users/<login>/repos` when `/orgs/` says 404", async () => {
    const org = fakeOrg("acme", [{ name: "a", topics: ["orchestrator"] }], {
      users: true,
    });
    const x = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n"))),
      { fetchText: org.fetchText, env: {} },
    );
    expect(x.fleet.repos).toHaveLength(1);
    expect(org.listCalls).toHaveLength(2);
  });

  it("the expanded fleet is validated as a whole: two rules cannot overfill `pod.maxMembers`", async () => {
    const org = fakeOrg("acme", twentyFive());
    await expect(
      expandFleet(
        parse(
          fleetText(RULE("    autoJoin: join\n")).replace(
            "pod: {}",
            "pod:\n  maxMembers: 2",
          ),
        ),
        { fetchText: org.fetchText, env: {} },
      ),
    ).rejects.toThrow(/maxMembers/);
  });

  it("ssh ports stay put when a discovered repository appears in the middle (the pod's ledger)", async () => {
    const before = fakeOrg("acme", twentyFive());
    const a = await expandFleet(
      parse(fleetText(RULE("    autoJoin: join\n"))),
      { fetchText: before.fetchText, env: {} },
    );
    const first = allocateSshPorts(a.fleet);
    expect(Object.fromEntries(first.ports)).toMatchObject({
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
    expect(b.fleet.repos.map((r) => r.url.split("/").pop())).toEqual([
      "svc-00",
      "svc-05",
      "svc-07",
      "svc-10",
      "svc-15",
      "svc-20",
    ]);
    // Without a ledger the middle insertion would shift everyone after it…
    expect(allocateSshPorts(b.fleet).ports.get("acme/svc-10")).toBe(2204);
    // …with the pod's ledger nobody moves and the newcomer takes a free port.
    const next = allocateSshPorts(b.fleet, first.ledger);
    expect(Object.fromEntries(next.ports)).toEqual({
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
  it.each(failures)(
    "%s: the rule is `unreachable`, the previous members of its organisation are carried forward pinned at their sha, nothing else is added",
    async (_n, over, why) => {
      const org = fakeOrg("acme", twentyFive(), over);
      const x = await expandFleet(rule, {
        fetchText: org.fetchText,
        env: {},
        retain,
      });
      const d = x.discovery[0]!;
      expect(d.status).toBe("unreachable");
      expect(d.reason).toMatch(why);
      expect(d.retained).toEqual(["acme/svc-05", "acme/ws"]);
      expect(
        x.fleet.repos.map((r) => [
          r.url.split("/").pop(),
          r.ref,
          r.devcontainer,
        ]),
      ).toEqual([
        ["svc-05", sha(9), ".devcontainer/devcontainer.json"],
        ["ws", sha(8), false],
      ]);
      expect([...x.retained]).toEqual(["acme/svc-05", "acme/ws"]);
      expect(renderDiscoveryLine(d)).toMatch(
        /UNREACHABLE .* nothing removed; kept acme\/svc-05, acme\/ws/,
      );
    },
  );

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
    expect(
      read.repos.map((r) => [r.slug, r.kind, r.sha, r.source, r.retained]),
    ).toEqual([
      ["acme/svc-05", "container", sha(9), "discovered", true],
      ["acme/ws", "workspace", sha(8), "discovered", true],
    ]);
  });

  it("a `plan-only` rule carries nothing (it brought nothing in), and no retained member is invented without a record", async () => {
    const org = fakeOrg("acme", twentyFive(), { status: 404 });
    const planOnly = await expandFleet(parse(fleetText(RULE())), {
      fetchText: org.fetchText,
      env: {},
      retain,
    });
    expect(planOnly.fleet.repos).toEqual([]);
    expect(planOnly.discovery[0]!.status).toBe("unreachable");
    const bare = await expandFleet(rule, {
      fetchText: org.fetchText,
      env: {},
    });
    expect(bare.fleet.repos).toEqual([]);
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
    expect(x.fleet.repos.map((r) => r.ref)).toEqual(["main", sha(8)]);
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
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "discover acme topic orchestrator: 5 found, 5 pending",
    );
    expect(r.out).toContain("acme/svc-05@main (pending: not joined)");
    const j = await cli(["validate", file, "--json"], org.fetchText as never);
    const report = JSON.parse(j.out) as {
      repos: { slug: string; source: string }[];
      discovery: { pending: string[] }[];
    };
    expect(report.repos).toEqual([
      expect.objectContaining({ slug: "acme/svc-01", source: "explicit" }),
    ]);
    expect(report.discovery[0]!.pending).toHaveLength(5);

    const joined = fleetDir(fleetText(RULE("    autoJoin: join\n")));
    const k = await cli(["validate", joined, "--json"], org.fetchText as never);
    const rep = JSON.parse(k.out) as {
      repos: { slug: string; source: string }[];
    };
    expect(rep.repos.map((x) => x.source)).toEqual(Array(5).fill("discovered"));
    const text = await cli(["validate", joined], org.fetchText as never);
    expect(text.out).toContain("acme/svc-00@main");
    expect(text.out).toContain(", discovered)");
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
    expect(r.code).toBe(0);
    expect(r.err).toContain(
      "warning: discover acme topic orchestrator: UNREACHABLE",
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
    expect(r.code).toBe(0);
    expect(r.err).toContain("1 discover rule(s) not expanded (--offline)");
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
    expect(r.ok).toBe(true);
    if (r.ok && "pod" in r.input)
      expect(r.input.members.map((m) => m.plan.slug)).toEqual([
        "acme/svc-00",
        "acme/svc-05",
        "acme/svc-10",
        "acme/svc-15",
        "acme/svc-20",
      ]);
  });

  it("a plan-only repository is not an entry: the run lists no such entry", async () => {
    const org = fakeOrg("acme", twentyFive());
    const r = await load(
      fleetText(RULE(), `  - url: acme/svc-01\n    ref: main\n${ACCESS}`),
      org,
      "acme/svc-05",
    );
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.errors.join()).toMatch(/lists no entry for acme\/svc-05/);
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
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.errors.join()).toMatch(/UNREACHABLE.*stops rather than drop/s);
  });
});
