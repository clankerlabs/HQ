import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir } from "@clankerlabs/common/testing";
import {
  fleetHostNames,
  fleetOneHost,
  fleetView,
  isMultiHost,
  placementFor,
} from "../src/fleet/placement.ts";
import { parseFleetText } from "../src/fleet/read.ts";
import {
  placementTeamNames,
  resolvePlacementTeams,
  type PlacementTeams,
} from "../src/fleet/team-membership.ts";
import type { FetchLike } from "../src/providers/ingress/cloudflare-tunnel.ts";
import { formatIssues } from "../src/validate/issues.ts";
import { FleetSchema } from "../src/schema/fleet.ts";
import { validateFleetText } from "../src/validate/validate.ts";

/**
 * Several hosts under one fleet: `hosts` + `place`.
 * Placement is stated and never chosen by load: the first rule that names a
 * login wins and a rule without `users` is the default, last.
 */
const HOST_FIXTURE = path.join(
  import.meta.dirname,
  "fixtures",
  "manifests",
  "hosts",
  "acme-hel1.yml",
);

const BODY = `pod:
  default: acme/web
repos:
  - url: acme/web
    ref: main
    access:
      github:
        users: [alice, bob, carol]
`;

const MULTI = `version: 1
hosts:
  eu: ./hosts/acme-hel1.yml
  us: ./hosts/acme-hel1.yml
place:
  - host: eu
    users: [Alice, bob]
  - host: us
${BODY}`;

function issues(text: string): string {
  const raw = yaml.parse(text);
  const r = FleetSchema.safeParse(raw);
  return r.success ? "" : formatIssues(r.error.issues);
}

function fleet(text: string) {
  const p = parseFleetText(text, "factory.yml");
  if (!p.fleet) throw new Error(p.errors.join("\n"));
  return p.fleet;
}

describe("the shape of `hosts` and `place`", () => {
  it("a fleet of two hosts with a default rule is valid", () => {
    assert.equal(issues(MULTI), "");
    assert.equal(isMultiHost(fleet(MULTI)), true);
    assert.deepEqual(fleetHostNames(fleet(MULTI)), ["eu", "us"]);
  });

  it("`host` and `hosts` together, `hosts` without `place`, and `place` without `hosts` are refused", () => {
    assert.ok(
      issues(
        MULTI.replace("hosts:\n", "host: ./hosts/acme-hel1.yml\nhosts:\n"),
      ).includes("not both"),
    );
    // Neither is an HQ that has no server yet (`setup fleet` writes one).
    assert.equal(issues(MULTI.replace(/hosts:[\s\S]*?pod:/, "pod:")), "");
    assert.ok(
      issues(MULTI.replace(/place:[\s\S]*?pod:/, "pod:")).includes(
        "needs `place`",
      ),
    );
    assert.ok(
      issues(
        `version: 1\nhost: ./hosts/acme-hel1.yml\nplace:\n  - host: eu\n${BODY}`,
      ).includes("`place` needs `hosts`"),
    );
  });

  it("a rule naming an unknown host, a default that is not last, a host no rule names and a fleet without `pod:` are refused", () => {
    assert.ok(
      issues(MULTI.replace("- host: us", "- host: asia")).includes(
        "`asia` is not one of `hosts` (eu, us)",
      ),
    );
    assert.ok(
      issues(
        MULTI.replace(
          "  - host: eu\n    users: [Alice, bob]\n  - host: us\n",
          "  - host: us\n  - host: eu\n    users: [Alice, bob]\n",
        ),
      ).includes("the default for everyone not named above"),
    );
    assert.ok(
      issues(
        MULTI.replace(
          "  us: ./hosts/acme-hel1.yml\n",
          "  us: ./hosts/acme-hel1.yml\n  ap: ./hosts/acme-hel1.yml\n",
        ),
      ).includes("host `ap` is named by no `place` rule"),
    );
    assert.ok(
      issues(MULTI.replace("pod:\n  default: acme/web\n", "")).includes(
        "several hosts need a `pod:` block",
      ),
    );
  });
});

describe("who is placed where", () => {
  it("the first rule that names a login wins, ignoring case, and the default takes everyone else", () => {
    const f = fleet(MULTI);
    assert.equal(placementFor(f, "alice"), "eu");
    assert.equal(placementFor(f, "BOB"), "eu");
    assert.equal(placementFor(f, "carol"), "us");
  });

  it("without a default rule an unnamed login is refused before anything is opened, naming the fix", () => {
    const f = fleet(
      MULTI.replace("  - host: us\n", "  - host: us\n    users: [dave]\n"),
    );
    assert.equal(placementFor(f, "dave"), "us");
    assert.throws(() => placementFor(f, "carol"), {
      message: /no `place` rule names carol.*default rule/,
    });
  });

  it("a view is the fleet as one host sees it: that host, no `hosts`, no `place`", () => {
    const f = fleet(MULTI);
    const v = fleetView(f, placementFor(f, "carol"));
    assert.equal(v.host, "./hosts/acme-hel1.yml");
    assert.equal(v.hosts, undefined);
    assert.equal(v.place, undefined);
    assert.equal(fleetView(f, "eu").host, "./hosts/acme-hel1.yml");
    assert.throws(() => fleetView(f, "asia"), { message: /no host `asia`/ });
    assert.equal(fleetOneHost(f).host, undefined);
  });
});

describe("`validate` reads every host of a multi-host fleet", () => {
  function dir(text: string): string {
    const d = tempDir("multi-");
    fs.mkdirSync(path.join(d, "hosts"));
    fs.copyFileSync(HOST_FIXTURE, path.join(d, "hosts", "acme-hel1.yml"));
    return d;
  }

  it("offline, each host resolves and the report carries every host's spec", async () => {
    const d = dir(MULTI);
    const r = await validateFleetText(MULTI, {
      baseDir: d,
      label: "factory.yml",
      offline: true,
    });
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.hosts ?? {}), ["eu", "us"]);
  });

  it("a host that does not resolve fails the fleet and the line names the host", async () => {
    const d = dir(MULTI);
    const text = MULTI.replace(
      "us: ./hosts/acme-hel1.yml",
      "us: ./hosts/missing.yml",
    );
    const r = await validateFleetText(text, {
      baseDir: d,
      label: "factory.yml",
      offline: true,
    });
    assert.equal(r.ok, false);
    assert.match(r.errors.join("\n"), /^host us: /m);
  });
});

describe("two hosts and one wildcard zone", () => {
  const AWS = path.join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "examples",
    ".hq",
    "hosts",
    "aws.yml",
  );
  function dirWith(zoneB: string): string {
    const d = tempDir("wild-");
    fs.mkdirSync(path.join(d, "hosts"));
    const text = fs.readFileSync(AWS, "utf8");
    fs.writeFileSync(path.join(d, "hosts", "a.yml"), text);
    fs.writeFileSync(
      path.join(d, "hosts", "b.yml"),
      text
        .replace("id: acme-aws", "id: acme-aws-b")
        .replace("namePrefix: acme-aws", "namePrefix: acme-aws-b")
        .replace("zones: [dev.example.com]", `zones: [${zoneB}]`),
    );
    return d;
  }
  const FLEET = `version: 1
hosts:
  a: ./hosts/a.yml
  b: ./hosts/b.yml
place:
  - host: a
    users: [alice]
  - host: b
${BODY}`;

  it("a wildcard host that shares its zone with another host is refused, naming both", async () => {
    const r = await validateFleetText(FLEET, {
      baseDir: dirWith("dev.example.com"),
      label: "factory.yml",
      offline: true,
    });
    assert.equal(r.ok, false);
    assert.equal(r.errors.length, 1);
    assert.match(
      r.errors[0]!,
      /hosts a and b both name zone dev\.example\.com.*a zone of its own/,
    );
  });

  it("each wildcard host on a zone of its own is accepted", async () => {
    const r = await validateFleetText(FLEET, {
      baseDir: dirWith("us.example.com"),
      label: "factory.yml",
      offline: true,
    });
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
  });
});

/**
 * A `place` rule may name a GitHub team (`team: org/slug`). The membership is
 * read once, before any host is opened, and `placementFor` stays synchronous.
 */
describe("`place` by team", () => {
  const TEAMS = `version: 1
hosts:
  eu: ./hosts/acme-hel1.yml
  us: ./hosts/acme-hel1.yml
place:
  - host: eu
    team: acme/platform
  - host: us
    team: Acme/Product
  - host: us
${BODY}`;

  const teams = (map: Record<string, string[]>): PlacementTeams =>
    new Map(
      Object.entries(map).map(([k, v]) => [
        k,
        new Set(v.map((l) => l.toLowerCase())),
      ]),
    );

  /** A fake of GitHub's team-members list: `members` by `org/slug`, 100 a page, every request recorded. */
  function fakeGithub(
    members: Record<string, string[]>,
    status: Record<string, number> = {},
  ) {
    const calls: { url: string; auth: string | undefined }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, auth: init?.headers?.Authorization });
      const m =
        /\/orgs\/([^/]+)\/teams\/([^/]+)\/members\?per_page=(\d+)&page=(\d+)$/.exec(
          url,
        );
      if (!m) throw new Error(`unexpected request ${url}`);
      const team = `${m[1]}/${m[2]}`;
      const code = status[team] ?? 200;
      if (code === 0) throw new Error("connect ETIMEDOUT");
      const all = members[team] ?? [];
      const per = Number(m[3]);
      const page = Number(m[4]);
      const slice = all.slice((page - 1) * per, page * per);
      return {
        ok: code === 200,
        status: code,
        text: async () => JSON.stringify(slice.map((login) => ({ login }))),
      };
    };
    return { fetch, calls };
  }

  it("the schema accepts `team: org/slug`, and refuses a rule with `users` and `team`, or a team that is not org/slug", () => {
    assert.equal(issues(TEAMS), "");
    assert.deepEqual(placementTeamNames(fleet(TEAMS)), [
      "acme/platform",
      "acme/product",
    ]);
    assert.ok(
      issues(
        TEAMS.replace(
          "    team: acme/platform\n",
          "    team: acme/platform\n    users: [alice]\n",
        ),
      ).includes("`users` or `team`, not both"),
    );
    assert.ok(
      issues(TEAMS.replace("acme/platform", "platform")).includes("`org/slug`"),
    );
    assert.ok(
      issues(TEAMS.replace("acme/platform", "acme/")).includes("`org/slug`"),
    );
  });

  it("a team rule is not a default: a default rule before a team rule is still refused", () => {
    assert.ok(
      issues(
        TEAMS.replace(
          "  - host: us\n    team: Acme/Product\n  - host: us\n",
          "  - host: us\n  - host: us\n    team: Acme/Product\n",
        ),
      ).includes("the default for everyone not named above"),
    );
  });

  it("a team rule places a member, a non-member falls to the default, ignoring case", () => {
    const f = fleet(TEAMS);
    const t = teams({
      "acme/platform": ["Alice"],
      "acme/product": ["bob"],
    });
    assert.equal(placementFor(f, "ALICE", t), "eu");
    assert.equal(placementFor(f, "bob", t), "us");
    assert.equal(placementFor(f, "carol", t), "us");
  });

  it("a login in two teams gets the first rule that matches; `users` and `team` rules are tried in file order", () => {
    const f = fleet(
      TEAMS.replace("place:\n", "place:\n  - host: us\n    users: [dora]\n"),
    );
    const t = teams({
      "acme/platform": ["erin", "dora"],
      "acme/product": ["erin"],
    });
    assert.equal(placementFor(f, "erin", t), "eu");
    assert.equal(placementFor(f, "dora", t), "us");
    const product = fleet(
      TEAMS.replace(
        "host: eu\n    team: acme/platform",
        "host: eu\n    team: acme/product",
      ).replace(
        "host: us\n    team: Acme/Product",
        "host: us\n    team: acme/platform",
      ),
    );
    assert.equal(placementFor(product, "erin", t), "eu");
  });

  it("a person an earlier rule names is placed without the team being read", () => {
    const f = fleet(
      TEAMS.replace("place:\n", "place:\n  - host: us\n    users: [dora]\n"),
    );
    assert.equal(placementFor(f, "dora"), "us");
  });

  it("a team rule reached with no membership, or with a team the read left out, is refused naming the team and the App permission", () => {
    const f = fleet(TEAMS);
    assert.throws(() => placementFor(f, "alice"), {
      message:
        /team `acme\/platform`.*not read.*"Members: read".*installed on acme/,
    });
    assert.throws(
      () => placementFor(f, "alice", teams({ "acme/product": [] })),
      { message: /team `acme\/platform`.*not read/ },
    );
  });

  it("without a default rule a login in no team is refused, and the refusal names teams as a fix", () => {
    const noDefault = fleet(TEAMS.replace(/ {2}- host: us\npod:/, "pod:"));
    assert.throws(
      () =>
        placementFor(
          noDefault,
          "carol",
          teams({ "acme/platform": [], "acme/product": [] }),
        ),
      {
        message: /no `place` rule names carol.*team a rule names.*default rule/,
      },
    );
  });

  describe("reading the membership", () => {
    it("reads each team once through the installation token, every page, lowercase", async () => {
      const big = Array.from({ length: 150 }, (_, i) => `User${i}`);
      const gh = fakeGithub({ "acme/platform": big, "acme/product": ["Bob"] });
      const tokens: string[] = [];
      const t = await resolvePlacementTeams(fleet(TEAMS), {
        fetch: gh.fetch,
        orgToken: async (org) => {
          tokens.push(org);
          return "tok-1";
        },
      });
      assert.deepEqual([...t.keys()], ["acme/platform", "acme/product"]);
      assert.equal(t.get("acme/platform")!.size, 150);
      assert.equal(t.get("acme/platform")!.has("user149"), true);
      assert.equal(t.get("acme/product")!.has("bob"), true);
      assert.deepEqual(
        gh.calls.map((c) => c.url),
        [
          "https://api.github.com/orgs/acme/teams/platform/members?per_page=100&page=1",
          "https://api.github.com/orgs/acme/teams/platform/members?per_page=100&page=2",
          "https://api.github.com/orgs/acme/teams/product/members?per_page=100&page=1",
        ],
      );
      assert.equal(
        gh.calls.every((c) => c.auth === "Bearer tok-1"),
        true,
      );
      assert.deepEqual(tokens, ["acme", "acme"]);
    });

    it("a fleet whose rules name no team makes no call", async () => {
      const gh = fakeGithub({});
      const t = await resolvePlacementTeams(fleet(MULTI), {
        fetch: gh.fetch,
        orgToken: async () => {
          throw new Error("no token should be minted");
        },
      });
      assert.equal(t.size, 0);
      assert.deepEqual(gh.calls, []);
    });

    it("a team GitHub answers 403 or 404 for is refused naming the team and the missing App permission", async () => {
      for (const code of [403, 404]) {
        const gh = fakeGithub(
          { "acme/product": ["bob"] },
          { "acme/platform": code },
        );
        await assert.rejects(
          resolvePlacementTeams(fleet(TEAMS), {
            fetch: gh.fetch,
            orgToken: async () => "tok",
          }),
          {
            message: new RegExp(
              `team \`acme/platform\` could not be read \\(GitHub answered ${code}.*"Members: read".*installed on acme`,
            ),
          },
        );
      }
    });

    it("a network failure or a token the App cannot mint is refused naming the team", async () => {
      const down = fakeGithub({}, { "acme/platform": 0 });
      await assert.rejects(
        resolvePlacementTeams(fleet(TEAMS), {
          fetch: down.fetch,
          orgToken: async () => "tok",
        }),
        {
          message:
            /team `acme\/platform` could not be read \(connect ETIMEDOUT\)/,
        },
      );
      await assert.rejects(
        resolvePlacementTeams(fleet(TEAMS), {
          fetch: fakeGithub({}).fetch,
          orgToken: async () => {
            throw new Error("GitHub /orgs/acme/installation answered 404");
          },
        }),
        { message: /team `acme\/platform`.*answered 404.*"Members: read"/s },
      );
    });

    it("every unreadable team is named, not only the first", async () => {
      const gh = fakeGithub({}, { "acme/platform": 404, "acme/product": 403 });
      await assert.rejects(
        resolvePlacementTeams(fleet(TEAMS), {
          fetch: gh.fetch,
          orgToken: async () => "tok",
        }),
        { message: /acme\/platform.*\n.*acme\/product/s },
      );
    });
  });
});
