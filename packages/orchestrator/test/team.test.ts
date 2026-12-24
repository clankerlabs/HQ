import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { run, type Io } from "../src/cli.js";
import { parseFleetText } from "../src/fleet/read.js";
import { editTeam, teamOf } from "../src/fleet/team.js";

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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "team-"));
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
    expect(added.errors).toEqual([]);
    expect(added.changed).toEqual(["api", "web"]);
    expect(added.text).toBe(
      FLEET.replace("[ada, ben]", "[ada, ben, cleo]").replace(
        "- ben   # on call\n",
        "- ben   # on call\n          - cleo\n",
      ),
    );
    expect(teamOf(parseFleetText(added.text, "f").fleet!).users).toEqual([
      "ada",
      "ben",
      "cleo",
    ]);
    expect(editTeam(added.text, "CLEO", "remove").text).toBe(FLEET);
  });

  it("takes off the first of a list, and changes nothing for a login that is there or is not", () => {
    const { text } = editTeam(FLEET, "ada", "remove");
    expect(text).toContain("users: [ben] # two people");
    expect(teamOf(parseFleetText(text, "f").fleet!).users).toEqual(["ben"]);
    expect(editTeam(FLEET, "Ada", "add").text).toBe(FLEET);
    expect(editTeam(FLEET, "zoe", "remove").text).toBe(FLEET);
  });

  it("never empties a list: nobody could hold a pod", () => {
    const one = FLEET.replace("[ada, ben]", "[ada]");
    const r = editTeam(one, "ada", "remove");
    expect(r.text).toBe(one);
    expect(r.errors.join()).toMatch(/ada is the only person api admits/);
  });

  it("edits a list that others point at once", () => {
    const shared = FLEET.replace(
      "users: [ada, ben]",
      "users: &team [ada, ben]",
    ).replace(BLOCK_LIST, "users: *team\n");
    const { text, changed } = editTeam(shared, "cleo", "add");
    expect(changed).toEqual(["api"]);
    expect(text).toContain("&team [ada, ben, cleo]");
  });
});

describe("the verbs", () => {
  it("bare, add shows the change and writes nothing; --write writes it; again changes nothing", async () => {
    const bare = await hq("team", "add", "cleo");
    expect(bare.code).toBe(0);
    expect(bare.text).toContain(
      "+        users: [ada, ben, cleo] # two people",
    );
    expect(bare.text).toMatch(/next: nothing was written yet/);
    expect(fs.readFileSync(file, "utf8")).toBe(FLEET);

    const wrote = await hq("team", "add", "@cleo", "--write");
    expect(wrote.text).toMatch(
      /next: commit the file and make the pod: .*--user cleo/,
    );
    const after = fs.readFileSync(file, "utf8");
    expect(after).toContain("cleo");
    const again = await hq("team", "add", "cleo", "--write");
    expect(again.text).toMatch(/cleo is on every list already/);
    expect(again.text).toMatch(/next: make the pod/);
    expect(fs.readFileSync(file, "utf8")).toBe(after);
    expect(fs.readdirSync(tmp)).toEqual(["factory.yml"]);
  });

  it("remove says what becomes of the pod, before it writes", async () => {
    const r = await hq("team", "remove", "ben");
    expect(r.text).toMatch(/stops ben's pod and keeps its data/);
    expect(fs.readFileSync(file, "utf8")).toBe(FLEET);
    await hq("team", "remove", "ben", "--write");
    expect((await hq("team", "list")).text).toBe(
      "ada\nnext: to add someone: hq team add <login>",
    );
  });

  it("names the gateway to sign in at where the host has one, and the server step where there is none", async () => {
    fs.mkdirSync(path.join(tmp, "hosts"));
    fs.writeFileSync(
      path.join(tmp, "hosts", "dev.yml"),
      "id: dev\ngateway:\n  host: hq.example.com\n",
    );
    expect((await hq("team", "add", "cleo", "--write")).text).toMatch(
      /--host dev --user cleo, then send cleo the address .* https:\/\/hq\.example\.com/,
    );
    fs.writeFileSync(file, FLEET.replace("host: ./hosts/dev.yml\n", ""));
    expect((await hq("team", "add", "cleo", "--write")).text).toMatch(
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
    expect(add.code).toBe(0);
    expect(add.text).toMatch(
      /members of the GitHub organisation acme are admitted already/,
    );
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect((await hq("team", "list")).text).toMatch(
      /invite them to the GitHub organisation acme/,
    );
  });

  it("refuses what is no login, and says what a team is where there is no HQ", async () => {
    expect((await hq("team", "add", "not a login")).code).toBe(2);
    expect((await hq("team", "add")).code).toBe(2);
    fs.rmSync(file);
    const none = await hq("team", "list");
    expect(none.code).toBe(2);
    expect(none.text).toMatch(/hq setup fleet makes one/);
  });

  it("--json is one object", async () => {
    const r = JSON.parse((await hq("team", "add", "cleo", "--json")).text);
    expect(r).toMatchObject({
      ok: true,
      status: "dry-run",
      changed: ["api", "web"],
    });
  });
});
