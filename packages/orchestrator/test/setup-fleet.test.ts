import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { run, type Io } from "../src/cli.js";
import { parseFleetText } from "../src/fleet/read.js";
import { VERBS } from "../src/verbs.js";

/** `setup fleet`: several repositories, an HQ and no server. And the rules the verbs keep (docs/cli.md). */

let tmp: string;
let hq: string;
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
function repo(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["remote", "add", "origin", `https://github.com/acme/${name}.git`],
  ])
    spawnSync("git", ["-C", dir, ...args], { env });
  return dir;
}
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "setup-fleet-")));
  hq = repo("hq");
  for (const n of ["api", "web", "docs"]) repo(n);
  // The mark of a copy of HQ. The command `setup fleet` runs is the one beside this engine.
  fs.mkdirSync(path.join(hq, "packages/hq/bin"), { recursive: true });
  fs.writeFileSync(path.join(hq, "packages/hq/bin/hq.mjs"), "");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function verb(...argv: string[]) {
  const out: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => out.push(s),
    env: { ...env, FACTORY_ROOT: hq },
  };
  const code = await run(argv, io);
  return { code, text: out.join("\n") };
}
const setup = (...args: string[]) =>
  verb("setup", "fleet", "--dir", path.join(hq, ".hq"), ...args);
const FILE = () => path.join(hq, ".hq", "factory.yml");
const TWO = ["--repo", "acme/api", "--repo", "acme/web", "--users", "ada"];

describe("setup fleet", () => {
  it("bare, it shows the fleet file and the steps, and writes nothing", async () => {
    const r = await setup(...TWO);
    expect(r.code).toBe(0);
    expect(r.text).toContain("url: https://github.com/acme/api");
    expect(r.text).toMatch(/next: nothing was written yet/);
    expect(fs.existsSync(path.join(hq, ".hq"))).toBe(false);
  });

  it("--write makes an HQ that names no server and is valid, with one script; again, it changes nothing", async () => {
    const r = await setup(...TWO, "--write");
    expect([r.code, r.text]).toEqual([
      0,
      expect.stringContaining("sandbox script"),
    ]);
    const text = fs.readFileSync(FILE(), "utf8");
    const { fleet, errors } = parseFleetText(text, "factory.yml");
    expect(errors).toEqual([]);
    expect(fleet!.host).toBeUndefined();
    expect(text).not.toMatch(/^host/m);
    const script = path.join(hq, ".hq", "sandbox-setup.sh");
    const first = fs.readFileSync(script, "utf8");
    // Neither has a dev-container file: the next thing is to say what they need.
    expect(r.text).toMatch(
      /next: say what api, web need to run: hq setup repo/,
    );

    const valid = await verb("validate", FILE(), "--offline");
    expect([valid.code, valid.text]).toEqual([
      0,
      expect.stringContaining("names no server yet"),
    ]);

    const again = await setup("--write", "--json");
    expect(JSON.parse(again.text)).toMatchObject({
      ok: true,
      status: "unchanged",
    });
    expect(fs.readFileSync(FILE(), "utf8")).toBe(text);
    expect(fs.readFileSync(script, "utf8")).toBe(first);
  });

  it("another --repo is added to the file that is there, and the rest of it stays", async () => {
    await setup(...TWO, "--write");
    const before = fs.readFileSync(FILE(), "utf8");
    const bare = await setup("--repo", "acme/docs");
    expect(bare.text).toMatch(/^\+ +- url: https:\/\/github\.com\/acme\/docs/m);
    expect(fs.readFileSync(FILE(), "utf8")).toBe(before);
    await setup("--repo", "acme/docs", "--repo", "acme/api", "--write");
    const after = fs.readFileSync(FILE(), "utf8");
    expect(parseFleetText(after, "f").fleet!.repos).toHaveLength(3);
    const lines = after.split("\n");
    for (const l of before.split("\n")) expect(lines).toContain(l);
  });

  it("outside a copy of HQ it says how to make one, and writes nothing", async () => {
    fs.rmSync(path.join(hq, "packages"), { recursive: true });
    const r = await setup(...TWO, "--write");
    expect(r.code).toBe(1);
    expect(r.text).toMatch(
      /is not a copy of HQ[\s\S]*next: .*git clone --branch v/,
    );
    expect(fs.existsSync(path.join(hq, ".hq"))).toBe(false);
  });

  it("with nothing said it asks which repositories; a verb that needs a server names the step", async () => {
    const none = await setup();
    expect(none.code).toBe(2);
    expect(none.text).toMatch(/needs the repositories: --repo <owner\/name>/);
    await setup(...TWO, "--write");
    const status = await verb("fleet", "status", "--fleet", FILE());
    expect(status.code).not.toBe(0);
    expect(status.text).toMatch(/names no server yet: `hq setup host/);
  });
});

describe("setup host, on an HQ that had no server", () => {
  it("writes the host file and the fleet's `host:` line, and every other byte stays", async () => {
    await setup(...TWO, "--write");
    const before = fs.readFileSync(FILE(), "utf8");
    // A cloud with no credentials yet: it writes the files and stops at what a person gives.
    const r = await verb(
      "setup",
      "host",
      ...["--profile", "hetzner"],
      ...["--zone", "example.com", "--account", "ab".repeat(16)],
    );
    expect(r.text).toMatch(/host dev-host: awaiting_grants/);
    expect(fs.existsSync(path.join(hq, ".hq", "hosts", "dev-host.yml"))).toBe(
      true,
    );
    expect(fs.readFileSync(FILE(), "utf8")).toBe(
      before.replace(/^version: 1$/m, "version: 1\nhost: ./hosts/dev-host.yml"),
    );
  });
});

describe("the rules of the verbs (docs/cli.md)", () => {
  const STEPS = [
    "setup repo",
    "setup fleet",
    "setup host",
    "team add",
    "team remove",
    "team list",
  ];
  /** One word per action: another word for the same thing is refused here. */
  const OTHER_WORDS: Record<string, string> = {
    create: "add",
    delete: "remove",
    rm: "remove",
    ls: "list",
    start: "up",
    stop: "down",
    verify: "check",
  };

  it("an action has one word", () => {
    const other = Object.keys(VERBS).filter(
      (v) => v.includes(" ") && v.split(" ").at(-1)! in OTHER_WORDS,
    );
    // Older than the rule, and no verb is renamed inside a major version.
    expect(other).toEqual(["container checkpoint delete"]);
  });

  it("the verbs of the four steps take --json, and the ones that write files take --write", () => {
    for (const s of STEPS) {
      const { options, usage } = VERBS[s]!;
      expect([s, Object.keys(options)]).toEqual([
        s,
        expect.arrayContaining(["json"]),
      ]);
      expect(usage.join("\n")).toContain(s);
      if (!["setup host", "team list"].includes(s))
        expect([s, options.write]).toEqual([s, { type: "boolean" }]);
    }
    expect(VERBS["setup host"]!.options).toHaveProperty("approve");
  });
});

describe("setup fleet: where a repository keeps its dev-container file", () => {
  const put = (repository: string, rel: string) => {
    const file = path.join(tmp, repository, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      '{ "image": "mcr.microsoft.com/devcontainers/base" }\n',
    );
  };

  it("writes the place into the entry, keeps every other line, and changes nothing the second time", async () => {
    put("api", ".devcontainer.json");
    put("web", ".devcontainer/node/devcontainer.json");
    const r = await setup(...TWO, "--write");
    expect(r.text).toContain("api uses its .devcontainer.json");
    const text = fs.readFileSync(FILE(), "utf8");
    const { fleet } = parseFleetText(text, "factory.yml");
    expect(fleet!.repos.map((x) => x.devcontainer)).toEqual([
      ".devcontainer.json",
      ".devcontainer/node/devcontainer.json",
    ]);
    expect(text).toContain("# ");
    expect(r.text).toMatch(/next: commit \.hq\//);
    // The sandbox script is made from the same files.
    const script = path.join(hq, ".hq", "sandbox-setup.sh");
    expect(fs.readFileSync(script, "utf8")).not.toMatch(
      /so it is cloned and nothing else/,
    );
    await setup(...TWO, "--write");
    expect(fs.readFileSync(FILE(), "utf8")).toBe(text);
  });

  it("several named files are a person's choice: it lists them and writes none", async () => {
    put("api", ".devcontainer/go/devcontainer.json");
    put("api", ".devcontainer/node/devcontainer.json");
    const r = await setup(...TWO, "--write");
    expect(r.text).toMatch(
      /next: say which dev-container file api uses: .*go\/devcontainer\.json, .*node\/devcontainer\.json/,
    );
    expect(fs.readFileSync(FILE(), "utf8")).not.toContain("devcontainer:");
  });
});
