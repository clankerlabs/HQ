import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, filesUnder } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import { readFleetFacts } from "../src/fleet/collisions.ts";
import { FLEET_DIR, FLEET_FILE } from "../src/fleet/fleet-file.ts";
import type { FleetList } from "../src/fleet/list.ts";
import { parseFleetText } from "../src/fleet/read.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { isWorkspaceEntry, normaliseRepoUrl } from "../src/schema/fleet.ts";
import {
  renderTeamsTailnetPolicy,
  type TailnetTeam,
} from "../src/setup/tailnet-policy.ts";
import { validateFile } from "../src/validate/validate.ts";
import { fakeGithub, type FakeRepo } from "./helpers/fake-github.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * `examples/teams/<name>/` are worked examples of host and gateway setups, shipped in the public copy so
 * an adopter can start from the one that matches their team. They must not rot, and a new one must not
 * be added half done. Every directory found under `examples/teams` is held to the same rules, so a new
 * example that has no README, a file the schemas refuse, or a name that belongs to someone fails here:
 *
 *  - it has a README, and the README says which keys are experimental when the files use one;
 *  - it holds a README, fleet files and host specs and nothing else, and every fleet file and host spec is
 *    in a `.hq/` folder (an HQ is the `.hq/` folder of a repository): the `hq-in-repo` example is a
 *    repository a team already has, so it also holds that repository's own rules file, skills and ignore
 *    file;
 *  - every fleet file (`.hq/factory.yml`, in the directory or in a subdirectory) and every host spec parses and
 *    passes the checks `hq validate` runs, offline, and again against a fake contents API (refs resolved,
 *    dev-container files read), with no warning but the ones the offline read or a public image gives;
 *  - no host spec is left unreferenced, and the hosts of one gateway agree (the same block, the same tunnel
 *    owner, a remote host naming a gateway that a host of the fleet runs);
 *  - two fleet files in one example are compared with `hq validate --against` and their tailnet policy is
 *    printed, as the README says;
 *  - a host that is the machine the engine runs on (`one-machine`) keeps to the rules of such a host, so a
 *    fleet that names no ceiling for its pods is not an example;
 *  - a host with a `pods` limit admits as many pods as its limit, by `plan host --pods`;
 *  - nothing in it is anyone's: no owner, no real domain, no address, no credential.
 *
 * Every example whose `.hq/` is at its root is also copied into a repository of its own and read with no
 * path given: the verbs find the file. The one that keeps the repository's own rules (`hq-in-repo`) is read
 * from its root and from a folder under it too: the checkouts are where `workspace.root` says,
 * `standard sync` writes inside `.hq/` only, and `standard check` passes because the repository's own rules
 * file names `.hq/AGENTS.md` and its ignore file lists the folder of the checkouts.
 */
const TEAMS = path.join(REPO_ROOT, "examples", "teams");

const WORKED = [
  "cluster",
  "hq-in-repo",
  "large-org-hosts",
  "one-machine",
  "shared-boards",
  "small-team",
  "two-teams-two-gateways",
];

const dirs = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();

const EXAMPLES = fs.existsSync(TEAMS) ? dirs(TEAMS) : [];
const rel = (f: string) =>
  path.relative(REPO_ROOT, f).split(path.sep).join("/");

/** The examples whose `.hq/` is at the example's root: each is copied out as a repository of its own. */
const REPOSITORIES = EXAMPLES.filter((name) =>
  fs.existsSync(path.join(TEAMS, name, FLEET_DIR, FLEET_FILE)),
);

/** The examples whose repository keeps rules, skills and an ignore file of its own beside `.hq/`. */
const OWN_RULES_REPOS = REPOSITORIES.filter((name) =>
  fs.existsSync(path.join(TEAMS, name, "AGENTS.md")),
);

/**
 * What such a repository holds of its own beside its `.hq/` folder: its rules files, its skills and
 * its ignore file. Matched against a path relative to the example, written with `/`.
 */
const OWN_RULES_FILES =
  /^(?:AGENTS\.md|CLAUDE\.md|\.gitignore|\.claude\/skills\/[^/]+\/.+)$/;

const haveGit = spawnSync("git", ["--version"]).status === 0;

/** A fake contents API for a fleet: every listed repository at `main`, every container entry with a small dev-container file. */
function githubFor(fleetFile: string) {
  const parsed = parseFleetText(fs.readFileSync(fleetFile, "utf8"), fleetFile);
  if (!parsed.fleet) throw new Error(parsed.errors.join("\n"));
  const repos: Record<string, FakeRepo> = {};
  let port = 3000;
  for (const r of parsed.fleet.repos) {
    const slug = normaliseRepoUrl(r.url)!.slug;
    const sha = slug.length.toString(16).padStart(40, "a");
    repos[slug] = {
      branches: { [r.ref]: sha },
      shas: [sha],
      files: isWorkspaceEntry(r)
        ? {}
        : {
            ".devcontainer/devcontainer.json": JSON.stringify({
              image: `ghcr.io/${slug.split("/")[0]}/image:factory`,
              // one port number for the whole fleet: the members of a pod share a network namespace
              forwardPorts: [port],
              portsAttributes: { [String(port++)]: { label: "web" } },
              customizations: {
                orchestrator: { repo: { url: `https://github.com/${slug}` } },
              },
            }),
          },
    };
  }
  return fakeGithub(repos);
}

/**
 * The names of the source the examples must not carry (its organisation, its domain, its maintainer's
 * login), written in pieces so this file does not carry them itself.
 */
const SOURCE_NAMES = [
  ["clanker", "labs"],
  ["clanker", "\\.", "net"],
  ["white", "hat", "gg"],
].map((pieces) => new RegExp(pieces.join(""), "i"));

/** The keys an experimental note names (`hosts` and `place`, `gateway.remote`), not the host it is about. */
function noteKeys(note: string): string[] {
  const head = note.split(/ of host | is experimental/)[0]!;
  return [...head.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
}

const cli = async (argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {},
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

describe("examples/teams", () => {
  it("holds the seven worked examples, and every directory in it is one", () => {
    for (const name of WORKED) assert.ok(EXAMPLES.includes(name));
    assert.deepEqual(OWN_RULES_REPOS, ["hq-in-repo"]);
    // Every example but the one with two teams holds its HQ at its root.
    assert.deepEqual(
      REPOSITORIES,
      WORKED.filter((name) => name !== "two-teams-two-gateways"),
    );
    for (const name of EXAMPLES)
      assert.equal(fs.statSync(path.join(TEAMS, name)).isDirectory(), true);
    // nothing but example directories sits beside them
    assert.deepEqual(
      fs.readdirSync(TEAMS).filter((f) => !EXAMPLES.includes(f)),
      [],
    );
  });

  for (const name of EXAMPLES)
    describe(`${name}`, () => {
      const dir = path.join(TEAMS, name);
      const all = filesUnder(dir);
      const fleets = all
        .filter((f) => path.basename(f) === "factory.yml")
        .sort();
      const hostFiles = all
        .filter((f) => /[\\/]hosts[\\/][^\\/]+\.yml$/.test(f))
        .sort();
      const readme = path.join(dir, "README.md");

      it("has its fleet files and host specs in `.hq/` folders, never beside them", () => {
        for (const f of fleets)
          assert.match(
            path.relative(dir, f).split(path.sep).join("/"),
            /(^|\/)\.hq\/factory\.yml$/,
          );
        for (const f of hostFiles)
          assert.match(
            path.relative(dir, f).split(path.sep).join("/"),
            /(^|\/)\.hq\/hosts\/[^/]+\.yml$/,
          );
      });

      it("has a README, a fleet file and host specs, and no other kind of file", () => {
        assert.equal(fs.existsSync(readme), true);
        assert.ok(fs.readFileSync(readme, "utf8").trim().length > 500);
        assert.ok(fleets.length > 0);
        assert.ok(hostFiles.length > 0);
        const known = new Set([readme, ...fleets, ...hostFiles]);
        const within = (f: string) =>
          path.relative(dir, f).split(path.sep).join("/");
        // The repository of this example also holds its own rules, skills and ignore file; no other example does.
        const keepsOwn = OWN_RULES_REPOS.includes(name);
        const own = keepsOwn
          ? all.filter((f) => OWN_RULES_FILES.test(within(f)))
          : [];
        for (const f of own) known.add(f);
        assert.deepEqual(all.filter((f) => !known.has(f)).map(rel), []);
        if (keepsOwn) {
          // The repository has rules of its own beside its `.hq/` folder.
          assert.deepEqual(fleets.map(within), [`${FLEET_DIR}/${FLEET_FILE}`]);
          for (const f of hostFiles)
            assert.equal(within(f).startsWith(`${FLEET_DIR}/hosts/`), true);
          assert.deepEqual(
            ["AGENTS.md", ".gitignore"].filter(
              (x) => !own.map(within).includes(x),
            ),
            [],
          );
          assert.equal(
            own.some((f) => within(f).endsWith("/SKILL.md")),
            true,
          );
        }
      });

      it("has host specs that parse against the host schema", () => {
        for (const f of hostFiles) {
          const parsed = HostSpecSchema.safeParse(
            yaml.parse(fs.readFileSync(f, "utf8")),
          );
          assert.deepEqual(
            { f: rel(f), ok: parsed.success },
            {
              f: rel(f),
              ok: true,
            },
          );
          // the file is named for the host it holds
          if (parsed.success)
            assert.equal(path.basename(f), `${parsed.data.id}.yml`);
        }
      });

      for (const [label, fleetFile] of fleets.map(
        (f) => [rel(f), f] as [string, string],
      ))
        describe(`${label}`, () => {
          it("validates offline, with only the warnings the offline read gives", async () => {
            const r = await validateFile(fleetFile, { offline: true });
            assert.equal(r.kind, "fleet");
            assert.deepEqual(r.errors, []);
            assert.equal(r.ok, true);
            for (const w of r.warnings)
              assert.match(w, /not fetched \(--offline\)/);
          });

          it("validates against a fake contents API: refs resolved, dev-container files read, no warning but a public image's", async () => {
            const gh = githubFor(fleetFile);
            const r = await validateFile(fleetFile, {
              resolvers: { fetchText: gh.fetchText, env: {} },
            });
            assert.deepEqual(r.errors, []);
            assert.equal(r.ok, true);
            for (const w of r.warnings)
              assert.match(w, /image\.ref .* has no pull token/);
          });

          it("the CLI exits 0 offline", async () => {
            const r = await cli(["validate", fleetFile, "--offline"]);
            assert.equal(r.code, 0);
            assert.ok(r.out.includes("fleet OK"), r.out);
          });
        });

      it("names every host spec in a fleet file, and no host spec is left over", async () => {
        const named = new Set<string>();
        for (const f of fleets) {
          const { facts } = await readFleetFacts(f);
          for (const h of facts.hosts)
            named.add(path.resolve(REPO_ROOT, h.file));
        }
        assert.deepEqual(
          [...named].sort(),
          hostFiles.map((f) => path.resolve(f)),
        );
      });

      it("keeps the hosts of one gateway alike, and each remote host on a gateway a host runs", async () => {
        for (const f of fleets) {
          const { facts } = await readFleetFacts(f);
          const specs = facts.hosts.map((h) => h.spec);
          const runs = specs.filter((s) => s.gateway && !s.gateway.remote);
          for (const s of specs.filter((x) => x.gateway?.remote))
            assert.ok(
              runs.map((x) => x.gateway!.host).includes(s.gateway!.host),
            );
          for (const a of runs)
            for (const b of runs)
              if (a.gateway!.host === b.gateway!.host)
                assert.deepEqual(
                  { a: a.id, b: b.id, gateway: a.gateway },
                  {
                    a: a.id,
                    b: b.id,
                    gateway: b.gateway,
                  },
                );
          // ids are distinct inside one fleet
          assert.equal(new Set(specs.map((s) => s.id)).size, specs.length);
          assert.equal(
            new Set(specs.map((s) => s.namePrefix)).size,
            specs.length,
          );
        }
      });

      it("admits as many pods as each host's `pods.max` allows, by `plan host --pods`", async () => {
        for (const f of fleets) {
          const { facts } = await readFleetFacts(f);
          for (const h of facts.hosts) {
            const max = h.spec.pods?.max;
            if (max === undefined) continue;
            const r = await cli([
              "plan",
              "host",
              path.resolve(REPO_ROOT, h.file),
              "--pods",
              String(max),
              "--fleet",
              f,
            ]);
            assert.deepEqual(
              { host: h.spec.id, code: r.code },
              {
                host: h.spec.id,
                code: 0,
              },
            );
            assert.ok(!r.out.includes("NOT admitted"), r.out);
            assert.ok(r.out.includes(`within \`pods.max: ${max}\``), r.out);
          }
        }
      });

      it("prints a tailnet policy for its teams, and the teams share no name", async () => {
        const teams: TailnetTeam[] = [];
        for (const f of fleets) {
          const { facts } = await readFleetFacts(f);
          teams.push({ name: rel(f), specs: facts.hosts.map((h) => h.spec) });
        }
        // A host that is a computer on its own (`access.provider: none`) puts no pod on the tailnet, so it has
        // no pod tag and no policy to print: its one device is the gateway's, named by `ingress.tailnet`.
        const podsOnTailnet = teams.every((t) =>
          t.specs.every((s) => s.access.tailscale),
        );
        if (!podsOnTailnet) {
          for (const t of teams)
            for (const s of t.specs) assert.equal(s.access.provider, "none");
          assert.throws(() => renderTeamsTailnetPolicy(teams), {
            message: /does not use Tailscale access/,
          });
          return;
        }
        const fragment = renderTeamsTailnetPolicy(teams);
        assert.ok(fragment.includes('"acls"'), fragment);
        for (const t of teams)
          for (const s of t.specs)
            assert.ok(fragment.includes(s.access.tailscale!.podTag!), fragment);
        if (fleets.length > 1) {
          const [first, ...others] = fleets;
          const r = await cli([
            "validate",
            first!,
            ...others.flatMap((o) => ["--against", o]),
          ]);
          assert.equal(r.err, "");
          assert.ok(
            r.out.includes(
              `no collisions between ${fleets.length} fleet files`,
            ),
            r.out,
          );
          assert.equal(r.code, 0);
          const policy = await cli([
            "setup",
            "tailnet-policy",
            first!,
            ...others.flatMap((o) => ["--against", o]),
          ]);
          assert.equal(policy.code, 0);
        }
      });

      it("says in its README which keys are experimental when the files use one", async () => {
        const text = fs.readFileSync(readme, "utf8");
        for (const f of fleets) {
          const r = await validateFile(f, { offline: true });
          const notes = r.kind === "fleet" ? (r.notes ?? []) : [];
          if (notes.length === 0) continue;
          assert.ok(text.toLowerCase().includes("experimental"));
          for (const n of notes)
            for (const key of noteKeys(n))
              assert.ok(text.includes(`\`${key}\``), text);
        }
      });

      it("names no one's account, domain, address or credential", () => {
        for (const f of all) {
          const text = fs.readFileSync(f, "utf8");
          const at = rel(f);
          assert.deepEqual(
            {
              at,
              hit: SOURCE_NAMES.find((re) => re.test(text)) ?? null,
            },
            { at, hit: null },
          );
          assert.deepEqual(
            { at, hit: /\b\d{1,3}(?:\.\d{1,3}){3}\b/.exec(text) },
            {
              at,
              hit: null,
            },
          );
          assert.deepEqual(
            {
              at,
              hit: /ghp_|github_pat_|-----BEGIN|AKIA[0-9A-Z]{12}|xox[bp]-/.exec(
                text,
              ),
            },
            { at, hit: null },
          );
        }
        // every name a host spec writes is under the reserved example domain, and every
        // account id is the made-up one
        // `localhost` is loopback (RFC 6761) and `tail0000.ts.net` is the made-up tailnet: nobody's either
        const underExample = (h: string) =>
          h === "example.dev" ||
          h.endsWith(".example.dev") ||
          h === "localhost" ||
          h.endsWith(".tail0000.ts.net");
        for (const f of hostFiles) {
          const spec = HostSpecSchema.parse(
            yaml.parse(fs.readFileSync(f, "utf8")),
          ) as HostSpec;
          for (const z of spec.dns.zones) assert.equal(underExample(z), true);
          if (spec.gateway) assert.equal(underExample(spec.gateway.host), true);
          if (spec.ingress.provider === "tailnet")
            assert.equal(spec.ingress.tailnet?.domain, "tail0000.ts.net");
          const ids = [
            spec.state.accountId,
            "accountId" in spec.ingress ? spec.ingress.accountId : undefined,
          ].filter((x): x is string => x !== undefined);
          for (const id of ids)
            assert.match(id, /^0123456789abcdef0123456789abcdef$/);
          const endpoint = spec.gateway?.cluster?.endpoint;
          if (endpoint)
            assert.equal(
              endpoint,
              "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
            );
        }
        // every organisation, repository owner and team is one of the placeholders
        const OWNERS = new Set(["acme", "beta", "acme-labs"]);
        const orgsOf = (text: string): string[] => {
          const found: string[] = [];
          for (const m of text.matchAll(
            /\b([a-z][a-z0-9-]*)\/[a-z][a-z0-9-]*/g,
          ))
            found.push(m[1]!);
          return found;
        };
        for (const f of fleets) {
          const parsed = parseFleetText(fs.readFileSync(f, "utf8"), f).fleet!;
          for (const r of parsed.repos)
            assert.equal(OWNERS.has(normaliseRepoUrl(r.url)!.owner), true);
          for (const r of parsed.place ?? [])
            if (r.team) assert.equal(OWNERS.has(r.team.split("/")[0]!), true);
        }
        for (const f of hostFiles) {
          const g = (
            yaml.parse(fs.readFileSync(f, "utf8")) as {
              gateway?: {
                githubOrg?: string | string[];
                boardTeams?: Record<string, string | string[]>;
              };
            }
          ).gateway;
          for (const o of [g?.githubOrg ?? []].flat())
            assert.equal(OWNERS.has(o), true);
          for (const teams of Object.values(g?.boardTeams ?? {}))
            for (const o of orgsOf([teams].flat().join(" ")))
              assert.equal(OWNERS.has(o), true);
        }
      });
    });
});

/** A copy of the example `name` as a git repository in a new temp folder. */
function copyOut(name: string): { tmp: string; home: string } {
  const tmp = fs.realpathSync(tempDir("examples-home-"));
  const home = path.join(tmp, "team-home");
  fs.cpSync(path.join(TEAMS, name), home, { recursive: true });
  spawnSync("git", ["-C", tmp, "init", "-q", "-b", "main", home], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp },
  });
  return { tmp, home };
}

/**
 * An example whose `.hq/` is at its root is a repository of its own once it is copied out: the verbs
 * are run in the copy the way a team runs them, with no path to the fleet file.
 */
for (const name of REPOSITORIES)
  (haveGit ? describe : describe.skip)(
    `examples/teams/${name} read with no path from a repository of its own`,
    () => {
      let tmp: string;
      let home: string;
      const here = process.cwd();
      beforeEach(() => {
        ({ tmp, home } = copyOut(name));
      });
      afterEach(() => {
        process.chdir(here);
        fs.rmSync(tmp, { recursive: true, force: true });
      });

      it("`validate` with no path finds `.hq/factory.yml` from the root of the repository", async () => {
        process.chdir(home);
        const r = await cli(["validate", "--offline"]);
        assert.equal(r.code, 0);
        // Found beside where it runs, the file is named as a path under that folder.
        assert.ok(
          r.out.includes(`${path.join(FLEET_DIR, FLEET_FILE)}: fleet OK`),
          r.out,
        );
        assert.ok(r.out.includes(path.join(home, FLEET_DIR, "hosts")), r.out);
      });
    },
  );

/**
 * The example whose repository keeps its own rules: the verbs are run in the copy the way a team
 * runs them, from the folder they stand in.
 */
for (const name of OWN_RULES_REPOS)
  (haveGit ? describe : describe.skip)(
    `examples/teams/${name} as a repository that keeps its own rules`,
    () => {
      const here = process.cwd();
      let tmp: string;
      let home: string;

      const git = (...args: string[]) => {
        const r = spawnSync("git", ["-C", home, ...args], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: tmp,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
        });
        if (r.status !== 0)
          throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
        return r.stdout;
      };

      /** The files of the copy, relative to it, without git's own folder. */
      const tree = () =>
        filesUnder(home)
          .map((f) => path.relative(home, f).split(path.sep).join("/"))
          .filter((f) => !f.startsWith(".git/"))
          .sort();

      /** The CLI run from a folder of the copy, the way a person runs it. */
      const from = async (folder: string, argv: string[]) => {
        process.chdir(path.join(home, folder));
        try {
          return await cli(argv);
        } finally {
          process.chdir(here);
        }
      };

      beforeEach(() => {
        ({ tmp, home } = copyOut(name));
        git("remote", "add", "origin", "https://github.com/acme/team-home.git");
      });
      afterEach(() => {
        process.chdir(here);
        fs.rmSync(tmp, { recursive: true, force: true });
      });

      /** A folder under the root that the example has: the one its own skill is in. */
      const SUBFOLDER = ".claude/skills";
      const fleetFile = () => path.join(home, FLEET_DIR, FLEET_FILE);

      for (const folder of [".", SUBFOLDER])
        it(`\`validate\` with no path finds \`.hq/factory.yml\` from ${folder}`, async () => {
          assert.equal(fs.existsSync(path.join(home, folder)), true);
          const r = await from(folder, ["validate", "--offline"]);
          // Nothing but the note the offline read gives.
          assert.match(
            r.err,
            /^warning: \d+ repo\(s\) not fetched \(--offline\)[^\n]*$/,
          );
          assert.equal(r.code, 0);
          // Found beside where it runs the file is named as typed from there, found above it by its whole path.
          assert.ok(
            r.out.includes(
              `${folder === "." ? path.join(FLEET_DIR, FLEET_FILE) : fleetFile()}: fleet OK`,
            ),
            r.out,
          );
          assert.ok(
            r.out.includes(path.join(home, FLEET_DIR, "hosts", "acme-dev.yml")),
            r.out,
          );
        });

      for (const folder of [".", SUBFOLDER])
        it(`\`fleet list\` from ${folder} puts the checkouts where \`workspace.root\` says, inside the repository`, async () => {
          const r = await from(folder, ["fleet", "list", "--json"]);
          assert.equal(r.code, 0);
          const list = JSON.parse(r.out) as FleetList;
          assert.equal(list.hq.root, path.join(home, FLEET_DIR));
          assert.equal(list.layout.source, "fleet-file");
          assert.equal(list.layout.rootValue, "../repos");
          assert.equal(list.layout.root, path.join(home, "repos"));
          assert.deepEqual(
            list.repos.map((x) => [x.name, x.path]),
            [
              ["api", "../repos/api"],
              ["web", "../repos/web"],
            ],
          );
          // The folder of the checkouts is one git ignores, so a clone never lands in the repository's history.
          assert.equal(git("check-ignore", "repos/api").trim(), "repos/api");
        });

      it("`standard sync --write --dir .hq` writes inside `.hq/` only, and `standard check` then passes", async () => {
        const before = tree();
        const own = before.filter((f) => !f.startsWith(`${FLEET_DIR}/`));
        const bytes = (f: string) =>
          fs.readFileSync(path.join(home, f), "utf8");
        const ownBytes = own.map(bytes);

        // Before the engine's files are there the check says so, and names the command.
        const first = await from(".", [
          "standard",
          "check",
          "--dir",
          FLEET_DIR,
        ]);
        assert.equal(first.code, 1);
        assert.ok(first.out.includes("standard sync --write"), first.out);

        const sync = await from(".", [
          "standard",
          "sync",
          "--write",
          "--dir",
          FLEET_DIR,
        ]);
        assert.equal(sync.code, 0);
        const added = tree().filter((f) => !before.includes(f));
        assert.ok(added.length > 0);
        for (const f of added)
          assert.equal(f.startsWith(`${FLEET_DIR}/`), true);
        assert.ok(added.includes(`${FLEET_DIR}/AGENTS.md`));
        assert.ok(added.includes(`${FLEET_DIR}/.agents/worker.md`));
        // `pointer`: no rules file, settings file or skills link of the engine's at the root or in `.hq/`.
        assert.deepEqual(
          added.filter((f) => /CLAUDE\.md|\.claude\/|\.gemini\//.test(f)),
          [],
        );
        // The repository's own files are byte for byte what they were.
        assert.deepEqual(own.map(bytes), ownBytes);

        const check = await from(".", [
          "standard",
          "check",
          "--dir",
          FLEET_DIR,
          "--strict",
        ]);
        assert.ok(check.out.includes("0 to fix"), check.out);
        assert.equal(check.code, 0);
      });

      it("the check fails without the line that names `.hq/AGENTS.md`, and without the ignore entry (break and fix)", async () => {
        await from(".", ["standard", "sync", "--write", "--dir", FLEET_DIR]);
        const check = () =>
          from(".", ["standard", "check", "--dir", FLEET_DIR, "--strict"]);
        assert.equal((await check()).code, 0);

        const rules = path.join(home, "AGENTS.md");
        const text = fs.readFileSync(rules, "utf8");
        assert.ok(text.includes(`${FLEET_DIR}/AGENTS.md`), text);
        fs.writeFileSync(rules, text.replaceAll(`${FLEET_DIR}/AGENTS.md`, ""));
        const noPointer = await check();
        assert.equal(noPointer.code, 1);
        assert.ok(
          noPointer.out.includes(
            `AGENTS.md does not point at \`${FLEET_DIR}/AGENTS.md\``,
          ),
          noPointer.out,
        );
        fs.writeFileSync(rules, text);
        assert.equal((await check()).code, 0);

        const ignore = path.join(home, ".gitignore");
        const ignored = fs.readFileSync(ignore, "utf8");
        fs.writeFileSync(ignore, "");
        const notIgnored = await check();
        assert.equal(notIgnored.code, 1);
        assert.ok(
          notIgnored.out.includes("add `repos/` to .gitignore"),
          notIgnored.out,
        );
        fs.writeFileSync(ignore, ignored);
        assert.equal((await check()).code, 0);
      });
    },
  );
