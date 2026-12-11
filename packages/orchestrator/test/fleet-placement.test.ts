import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  fleetHostNames,
  fleetOneHost,
  fleetView,
  fleetViewFor,
  isMultiHost,
  placementFor,
} from "../src/fleet/placement.js";
import { parseFleetText } from "../src/fleet/read.js";
import {
  placementTeamNames,
  resolvePlacementTeams,
  type PlacementTeams,
} from "../src/fleet/team-membership.js";
import type { FetchLike } from "../src/providers/ingress/cloudflare-tunnel.js";
import { formatIssues } from "../src/issues.js";
import { FleetSchema } from "../src/schema/fleet.js";
import { validateFleetText } from "../src/validate.js";

/**
 * Several hosts under one fleet: `hosts` + `place`.
 * Placement is stated and never chosen by load: the first rule that names a
 * login wins and a rule without `users` is the default, last.
 */
const HOST_FIXTURE = path.join(
  __dirname,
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
  const raw = (require("yaml") as typeof import("yaml")).parse(text);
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
    expect(issues(MULTI)).toBe("");
    expect(isMultiHost(fleet(MULTI))).toBe(true);
    expect(fleetHostNames(fleet(MULTI))).toEqual(["eu", "us"]);
  });

  it("`host` and `hosts` together, neither, `hosts` without `place`, and `place` without `hosts` are refused", () => {
    expect(
      issues(
        MULTI.replace("hosts:\n", "host: ./hosts/acme-hel1.yml\nhosts:\n"),
      ),
    ).toContain("not both");
    expect(issues(MULTI.replace(/hosts:[\s\S]*?pod:/, "pod:"))).toContain(
      "names no host",
    );
    expect(issues(MULTI.replace(/place:[\s\S]*?pod:/, "pod:"))).toContain(
      "needs `place`",
    );
    expect(
      issues(
        `version: 1\nhost: ./hosts/acme-hel1.yml\nplace:\n  - host: eu\n${BODY}`,
      ),
    ).toContain("`place` needs `hosts`");
  });

  it("a rule naming an unknown host, a default that is not last, a host no rule names and a fleet without `pod:` are refused", () => {
    expect(issues(MULTI.replace("- host: us", "- host: asia"))).toContain(
      "`asia` is not one of `hosts` (eu, us)",
    );
    expect(
      issues(
        MULTI.replace(
          "  - host: eu\n    users: [Alice, bob]\n  - host: us\n",
          "  - host: us\n  - host: eu\n    users: [Alice, bob]\n",
        ),
      ),
    ).toContain("the default for everyone not named above");
    expect(
      issues(
        MULTI.replace(
          "  us: ./hosts/acme-hel1.yml\n",
          "  us: ./hosts/acme-hel1.yml\n  ap: ./hosts/acme-hel1.yml\n",
        ),
      ),
    ).toContain("host `ap` is named by no `place` rule");
    expect(issues(MULTI.replace("pod:\n  default: acme/web\n", ""))).toContain(
      "several hosts need a `pod:` block",
    );
  });
});

describe("who is placed where", () => {
  it("the first rule that names a login wins, ignoring case, and the default takes everyone else", () => {
    const f = fleet(MULTI);
    expect(placementFor(f, "alice")).toBe("eu");
    expect(placementFor(f, "BOB")).toBe("eu");
    expect(placementFor(f, "carol")).toBe("us");
  });

  it("without a default rule an unnamed login is refused before anything is opened, naming the fix", () => {
    const f = fleet(
      MULTI.replace("  - host: us\n", "  - host: us\n    users: [dave]\n"),
    );
    expect(placementFor(f, "dave")).toBe("us");
    expect(() => placementFor(f, "carol")).toThrow(
      /no `place` rule names carol.*default rule/,
    );
  });

  it("a view is the fleet as one host sees it: that host, no `hosts`, no `place`", () => {
    const f = fleet(MULTI);
    const v = fleetViewFor(f, "carol");
    expect(v.host).toBe("./hosts/acme-hel1.yml");
    expect(v.hosts).toBeUndefined();
    expect(v.place).toBeUndefined();
    expect(fleetView(f, "eu").host).toBe("./hosts/acme-hel1.yml");
    expect(() => fleetView(f, "asia")).toThrow(/no host `asia`/);
    expect(fleetOneHost(f).host).toBeUndefined();
    const single = fleet(`version: 1\nhost: ./hosts/acme-hel1.yml\n${BODY}`);
    expect(fleetViewFor(single, "anyone")).toBe(single);
  });
});

describe("`validate` reads every host of a multi-host fleet", () => {
  function dir(text: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "multi-"));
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
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(Object.keys(r.hosts ?? {})).toEqual(["eu", "us"]);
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
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/^host us: /m);
  });
});

describe("two hosts and one wildcard zone", () => {
  const AWS = path.join(
    __dirname,
    "..",
    "..",
    "..",
    "examples",
    ".hq",
    "hosts",
    "aws.yml",
  );
  function dirWith(zoneB: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "wild-"));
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
    expect(r.ok).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(
      /hosts a and b both name zone dev\.example\.com.*a zone of its own/,
    );
  });

  it("each wildcard host on a zone of its own is accepted", async () => {
    const r = await validateFleetText(FLEET, {
      baseDir: dirWith("us.example.com"),
      label: "factory.yml",
      offline: true,
    });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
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
    expect(issues(TEAMS)).toBe("");
    expect(placementTeamNames(fleet(TEAMS))).toEqual([
      "acme/platform",
      "acme/product",
    ]);
    expect(
      issues(
        TEAMS.replace(
          "    team: acme/platform\n",
          "    team: acme/platform\n    users: [alice]\n",
        ),
      ),
    ).toContain("`users` or `team`, not both");
    expect(issues(TEAMS.replace("acme/platform", "platform"))).toContain(
      "`org/slug`",
    );
    expect(issues(TEAMS.replace("acme/platform", "acme/"))).toContain(
      "`org/slug`",
    );
  });

  it("a team rule is not a default: a default rule before a team rule is still refused", () => {
    expect(
      issues(
        TEAMS.replace(
          "  - host: us\n    team: Acme/Product\n  - host: us\n",
          "  - host: us\n  - host: us\n    team: Acme/Product\n",
        ),
      ),
    ).toContain("the default for everyone not named above");
  });

  it("a team rule places a member, a non-member falls to the default, ignoring case", () => {
    const f = fleet(TEAMS);
    const t = teams({
      "acme/platform": ["Alice"],
      "acme/product": ["bob"],
    });
    expect(placementFor(f, "ALICE", t)).toBe("eu");
    expect(placementFor(f, "bob", t)).toBe("us");
    expect(placementFor(f, "carol", t)).toBe("us");
    expect(fleetViewFor(f, "alice", t).host).toBe("./hosts/acme-hel1.yml");
  });

  it("a login in two teams gets the first rule that matches; `users` and `team` rules are tried in file order", () => {
    const f = fleet(
      TEAMS.replace("place:\n", "place:\n  - host: us\n    users: [dora]\n"),
    );
    const t = teams({
      "acme/platform": ["erin", "dora"],
      "acme/product": ["erin"],
    });
    expect(placementFor(f, "erin", t)).toBe("eu");
    expect(placementFor(f, "dora", t)).toBe("us");
    const product = fleet(
      TEAMS.replace(
        "host: eu\n    team: acme/platform",
        "host: eu\n    team: acme/product",
      ).replace(
        "host: us\n    team: Acme/Product",
        "host: us\n    team: acme/platform",
      ),
    );
    expect(placementFor(product, "erin", t)).toBe("eu");
  });

  it("a person an earlier rule names is placed without the team being read", () => {
    const f = fleet(
      TEAMS.replace("place:\n", "place:\n  - host: us\n    users: [dora]\n"),
    );
    expect(placementFor(f, "dora")).toBe("us");
  });

  it("a team rule reached with no membership, or with a team the read left out, is refused naming the team and the App permission", () => {
    const f = fleet(TEAMS);
    expect(() => placementFor(f, "alice")).toThrow(
      /team `acme\/platform`.*not read.*"Members: read".*installed on acme/,
    );
    expect(() =>
      placementFor(f, "alice", teams({ "acme/product": [] })),
    ).toThrow(/team `acme\/platform`.*not read/);
  });

  it("without a default rule a login in no team is refused, and the refusal names teams as a fix", () => {
    const noDefault = fleet(TEAMS.replace(/ {2}- host: us\npod:/, "pod:"));
    expect(() =>
      placementFor(
        noDefault,
        "carol",
        teams({ "acme/platform": [], "acme/product": [] }),
      ),
    ).toThrow(/no `place` rule names carol.*team a rule names.*default rule/);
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
      expect([...t.keys()]).toEqual(["acme/platform", "acme/product"]);
      expect(t.get("acme/platform")!.size).toBe(150);
      expect(t.get("acme/platform")!.has("user149")).toBe(true);
      expect(t.get("acme/product")!.has("bob")).toBe(true);
      expect(gh.calls.map((c) => c.url)).toEqual([
        "https://api.github.com/orgs/acme/teams/platform/members?per_page=100&page=1",
        "https://api.github.com/orgs/acme/teams/platform/members?per_page=100&page=2",
        "https://api.github.com/orgs/acme/teams/product/members?per_page=100&page=1",
      ]);
      expect(gh.calls.every((c) => c.auth === "Bearer tok-1")).toBe(true);
      expect(tokens).toEqual(["acme", "acme"]);
    });

    it("a fleet whose rules name no team makes no call", async () => {
      const gh = fakeGithub({});
      const t = await resolvePlacementTeams(fleet(MULTI), {
        fetch: gh.fetch,
        orgToken: async () => {
          throw new Error("no token should be minted");
        },
      });
      expect(t.size).toBe(0);
      expect(gh.calls).toEqual([]);
    });

    it("a team GitHub answers 403 or 404 for is refused naming the team and the missing App permission", async () => {
      for (const code of [403, 404]) {
        const gh = fakeGithub(
          { "acme/product": ["bob"] },
          { "acme/platform": code },
        );
        await expect(
          resolvePlacementTeams(fleet(TEAMS), {
            fetch: gh.fetch,
            orgToken: async () => "tok",
          }),
        ).rejects.toThrow(
          new RegExp(
            `team \`acme/platform\` could not be read \\(GitHub answered ${code}.*"Members: read".*installed on acme`,
          ),
        );
      }
    });

    it("a network failure or a token the App cannot mint is refused naming the team", async () => {
      const down = fakeGithub({}, { "acme/platform": 0 });
      await expect(
        resolvePlacementTeams(fleet(TEAMS), {
          fetch: down.fetch,
          orgToken: async () => "tok",
        }),
      ).rejects.toThrow(
        /team `acme\/platform` could not be read \(connect ETIMEDOUT\)/,
      );
      await expect(
        resolvePlacementTeams(fleet(TEAMS), {
          fetch: fakeGithub({}).fetch,
          orgToken: async () => {
            throw new Error("GitHub /orgs/acme/installation answered 404");
          },
        }),
      ).rejects.toThrow(
        /team `acme\/platform`.*answered 404.*"Members: read"/s,
      );
    });

    it("every unreadable team is named, not only the first", async () => {
      const gh = fakeGithub({}, { "acme/platform": 404, "acme/product": 403 });
      await expect(
        resolvePlacementTeams(fleet(TEAMS), {
          fetch: gh.fetch,
          orgToken: async () => "tok",
        }),
      ).rejects.toThrow(/acme\/platform.*\n.*acme\/product/s);
    });
  });
});
