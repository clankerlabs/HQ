import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { run, type Io } from "../src/cli.ts";
import { parseFleetText } from "../src/fleet/read.ts";
import { VERBS } from "../src/commands/table.ts";
import { tempDir, assertParts } from "@clankerlabs/common/testing";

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
  tmp = fs.realpathSync(tempDir("setup-fleet-"));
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
    assert.equal(r.code, 0);
    assert.ok(r.text.includes("url: https://github.com/acme/api"), r.text);
    assert.match(r.text, /next: nothing was written yet/);
    assert.equal(fs.existsSync(path.join(hq, ".hq")), false);
  });

  it("--write makes an HQ that names no server and is valid, with one script; again, it changes nothing", async () => {
    const r = await setup(...TWO, "--write");
    assert.equal(r.code, 0);
    assert.ok(r.text.includes("sandbox script"), r.text);
    const text = fs.readFileSync(FILE(), "utf8");
    const { fleet, errors } = parseFleetText(text, "factory.yml");
    assert.deepEqual(errors, []);
    assert.equal(fleet!.host, undefined);
    assert.doesNotMatch(text, /^host/m);
    const script = path.join(hq, ".hq", "sandbox-setup.sh");
    const first = fs.readFileSync(script, "utf8");
    // Neither has a dev-container file: the next thing is to say what they need.
    assert.match(r.text, /next: say what api, web need to run: hq setup repo/);

    const valid = await verb("validate", FILE(), "--offline");
    assert.equal(valid.code, 0);
    assert.ok(valid.text.includes("names no server yet"), valid.text);

    const again = await setup("--write", "--json");
    assertParts(JSON.parse(again.text), {
      ok: true,
      status: "unchanged",
    });
    assert.equal(fs.readFileSync(FILE(), "utf8"), text);
    assert.equal(fs.readFileSync(script, "utf8"), first);
  });

  it("another --repo is added to the file that is there, and the rest of it stays", async () => {
    await setup(...TWO, "--write");
    const before = fs.readFileSync(FILE(), "utf8");
    const bare = await setup("--repo", "acme/docs");
    assert.match(bare.text, /^\+ +- url: https:\/\/github\.com\/acme\/docs/m);
    assert.equal(fs.readFileSync(FILE(), "utf8"), before);
    await setup("--repo", "acme/docs", "--repo", "acme/api", "--write");
    const after = fs.readFileSync(FILE(), "utf8");
    assert.equal(parseFleetText(after, "f").fleet!.repos.length, 3);
    const lines = after.split("\n");
    for (const l of before.split("\n")) assert.ok(lines.includes(l));
  });

  it("outside a copy of HQ it says how to make one, and writes nothing", async () => {
    fs.rmSync(path.join(hq, "packages"), { recursive: true });
    const r = await setup(...TWO, "--write");
    assert.equal(r.code, 1);
    assert.match(
      r.text,
      /is not a copy of HQ[\s\S]*next: .*git clone --branch v/,
    );
    assert.equal(fs.existsSync(path.join(hq, ".hq")), false);
  });

  it("with nothing said it asks which repositories; a verb that needs a server names the step", async () => {
    const none = await setup();
    assert.equal(none.code, 2);
    assert.match(none.text, /needs the repositories: --repo <owner\/name>/);
    await setup(...TWO, "--write");
    const status = await verb("fleet", "status", "--fleet", FILE());
    assert.notEqual(status.code, 0);
    assert.match(status.text, /names no server yet: `hq setup host/);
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
    assert.match(r.text, /host dev-host: awaiting_grants/);
    assert.equal(
      fs.existsSync(path.join(hq, ".hq", "hosts", "dev-host.yml")),
      true,
    );
    assert.equal(
      fs.readFileSync(FILE(), "utf8"),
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
    assert.deepEqual(other, ["container checkpoint delete"]);
  });

  it("the verbs of the four steps take --json, and the ones that write files take --write", () => {
    for (const s of STEPS) {
      const { options, usage } = VERBS[s]!;
      assert.ok(Object.keys(options).includes("json"));
      assert.ok(usage.join("\n").includes(s));
      if (!["setup host", "team list"].includes(s))
        assert.deepEqual([s, options.write], [s, { type: "boolean" }]);
    }
    assert.ok("approve" in VERBS["setup host"]!.options);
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
    assert.ok(r.text.includes("api uses its .devcontainer.json"), r.text);
    const text = fs.readFileSync(FILE(), "utf8");
    const { fleet } = parseFleetText(text, "factory.yml");
    assert.deepEqual(
      fleet!.repos.map((x) => x.devcontainer),
      [".devcontainer.json", ".devcontainer/node/devcontainer.json"],
    );
    assert.ok(text.includes("# "), text);
    assert.match(r.text, /next: commit \.hq\//);
    // The sandbox script is made from the same files.
    const script = path.join(hq, ".hq", "sandbox-setup.sh");
    assert.doesNotMatch(
      fs.readFileSync(script, "utf8"),
      /so it is cloned and nothing else/,
    );
    await setup(...TWO, "--write");
    assert.equal(fs.readFileSync(FILE(), "utf8"), text);
  });

  it("several named files are a person's choice: it lists them and writes none", async () => {
    put("api", ".devcontainer/go/devcontainer.json");
    put("api", ".devcontainer/node/devcontainer.json");
    const r = await setup(...TWO, "--write");
    assert.match(
      r.text,
      /next: say which dev-container file api uses: .*go\/devcontainer\.json, .*node\/devcontainer\.json/,
    );
    assert.ok(!fs.readFileSync(FILE(), "utf8").includes("devcontainer:"));
  });
});
