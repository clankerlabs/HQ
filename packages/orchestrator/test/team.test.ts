import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";

import { run, type Io } from "../src/cli.ts";
import { parseFleetText } from "../src/fleet/read.ts";
import { editTeam, teamOf } from "../src/fleet/team.ts";
import { tempDir, assertParts } from "@clankerlabs/common/testing";

/** `team list|add|remove`: the logins of the fleet file, and not one other byte of it. */

const FLEET = `# the fleet of acme
version: 1
host: ./hosts/dev.yml

repos:
  - url: https://github.com/acme/api   # the api
    ref: main
    access:
      github:
        users: [ada, ben] # two people
  - url: https://github.com/acme/web
    ref: main
    access:
      github:
        users:
          - ada
          - ben   # on call
pod:
  default: acme/api
`;
const BLOCK_LIST = /users:\n {10}- ada\n {10}- ben .*\n/;

let tmp: string;
let file: string;
beforeEach(() => {
  tmp = tempDir("team-");
  file = path.join(tmp, "factory.yml");
  fs.writeFileSync(file, FLEET);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function hq(...argv: string[]) {
  const out: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => out.push(s),
    env: {} as NodeJS.ProcessEnv,
  };
  const code = await run([...argv, "--fleet", file], io);
  return { code, text: out.join("\n") };
}

describe("editTeam", () => {
  it("adds a login to a list in either spelling, and taking it off again gives the same bytes", () => {
    const added = editTeam(FLEET, "cleo", "add");
    assert.deepEqual(added.errors, []);
    assert.deepEqual(added.changed, ["api", "web"]);
    assert.equal(
      added.text,
      FLEET.replace("[ada, ben]", "[ada, ben, cleo]").replace(
        "- ben   # on call\n",
        "- ben   # on call\n          - cleo\n",
      ),
    );
    assert.deepEqual(teamOf(parseFleetText(added.text, "f").fleet!).users, [
      "ada",
      "ben",
      "cleo",
    ]);
    assert.equal(editTeam(added.text, "CLEO", "remove").text, FLEET);
  });

  it("takes off the first of a list, and changes nothing for a login that is there or is not", () => {
    const { text } = editTeam(FLEET, "ada", "remove");
    assert.ok(text.includes("users: [ben] # two people"), text);
    assert.deepEqual(teamOf(parseFleetText(text, "f").fleet!).users, ["ben"]);
    assert.equal(editTeam(FLEET, "Ada", "add").text, FLEET);
    assert.equal(editTeam(FLEET, "zoe", "remove").text, FLEET);
  });

  it("never empties a list: nobody could hold a pod", () => {
    const one = FLEET.replace("[ada, ben]", "[ada]");
    const r = editTeam(one, "ada", "remove");
    assert.equal(r.text, one);
    assert.match(r.errors.join(), /ada is the only person api admits/);
  });

  it("edits a list that others point at once", () => {
    const shared = FLEET.replace(
      "users: [ada, ben]",
      "users: &team [ada, ben]",
    ).replace(BLOCK_LIST, "users: *team\n");
    const { text, changed } = editTeam(shared, "cleo", "add");
    assert.deepEqual(changed, ["api"]);
    assert.ok(text.includes("&team [ada, ben, cleo]"), text);
  });
});

describe("the verbs", () => {
  it("bare, add shows the change and writes nothing; --write writes it; again changes nothing", async () => {
    const bare = await hq("team", "add", "cleo");
    assert.equal(bare.code, 0);
    assert.ok(
      bare.text.includes("+        users: [ada, ben, cleo] # two people"),
      bare.text,
    );
    assert.match(bare.text, /next: nothing was written yet/);
    assert.equal(fs.readFileSync(file, "utf8"), FLEET);

    const wrote = await hq("team", "add", "@cleo", "--write");
    assert.match(
      wrote.text,
      /next: commit the file and make the pod: .*--user cleo/,
    );
    const after = fs.readFileSync(file, "utf8");
    assert.ok(after.includes("cleo"), after);
    const again = await hq("team", "add", "cleo", "--write");
    assert.match(again.text, /cleo is on every list already/);
    assert.match(again.text, /next: make the pod/);
    assert.equal(fs.readFileSync(file, "utf8"), after);
    assert.deepEqual(fs.readdirSync(tmp), ["factory.yml"]);
  });

  it("remove says what becomes of the pod, before it writes", async () => {
    const r = await hq("team", "remove", "ben");
    assert.match(r.text, /stops ben's pod and keeps its data/);
    assert.equal(fs.readFileSync(file, "utf8"), FLEET);
    await hq("team", "remove", "ben", "--write");
    assert.equal(
      (await hq("team", "list")).text,
      "ada\nnext: to add someone: hq team add <login>",
    );
  });

  it("names the gateway to sign in at where the host has one, and the server step where there is none", async () => {
    fs.mkdirSync(path.join(tmp, "hosts"));
    fs.writeFileSync(
      path.join(tmp, "hosts", "dev.yml"),
      "id: dev\ngateway:\n  host: hq.example.com\n",
    );
    assert.match(
      (await hq("team", "add", "cleo", "--write")).text,
      /--host dev --user cleo, then send cleo the address .* https:\/\/hq\.example\.com/,
    );
    fs.writeFileSync(file, FLEET.replace("host: ./hosts/dev.yml\n", ""));
    assert.match(
      (await hq("team", "add", "cleo", "--write")).text,
      /no server yet.*hq setup host/,
    );
  });

  it("an organisation is the team already: nothing to edit, and it says where to invite", async () => {
    fs.writeFileSync(
      file,
      FLEET.replace("users: [ada, ben]", "org: acme").replace(
        BLOCK_LIST,
        "org: acme\n",
      ),
    );
    const before = fs.readFileSync(file, "utf8");
    const add = await hq("team", "add", "cleo", "--write");
    assert.equal(add.code, 0);
    assert.match(
      add.text,
      /members of the GitHub organisation acme are admitted already/,
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.match(
      (await hq("team", "list")).text,
      /invite them to the GitHub organisation acme/,
    );
  });

  it("refuses what is no login, and says what a team is where there is no HQ", async () => {
    assert.equal((await hq("team", "add", "not a login")).code, 2);
    assert.equal((await hq("team", "add")).code, 2);
    fs.rmSync(file);
    const none = await hq("team", "list");
    assert.equal(none.code, 2);
    assert.match(none.text, /hq setup fleet makes one/);
  });

  it("--json is one object", async () => {
    const r = JSON.parse((await hq("team", "add", "cleo", "--json")).text);
    assertParts(r, {
      ok: true,
      status: "dry-run",
      changed: ["api", "web"],
    });
    assert.equal(r.changed.length, 2);
  });
});
