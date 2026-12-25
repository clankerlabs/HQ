import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run } from "../src/cli.js";
import { hqImages } from "../src/hq-images.js";
import { REPLICA } from "../src/replica.js";

/**
 * WHOSE IMAGES A NEWCOMER'S SERVER RUNS. The project publishes none, so a host file that named the engine's
 * own registry led to a server that was set up and then could not pull anything. The file names the HQ's own
 * GitHub repository, and an HQ that has none yet is told so before it brings a server up.
 */
const remote = (url: string | null) => () => url;

/** An HQ folder whose `origin` is `url`; none when absent. */
function hq(url?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-images-"));
  spawnSync("git", ["init", "-q", dir]);
  if (url) spawnSync("git", ["-C", dir, "remote", "add", "origin", url]);
  return dir;
}

async function init(dir: string, ...more: string[]) {
  const lines: string[] = [];
  const code = await run(
    [
      ...["init", "host", "--profile", "ssh", "--id", "dev"],
      ...["--zone", "dev.example.com", "--address", "203.0.113.7"],
      ...["--email", "ops@example.com", "--dir", path.join(dir, ".hq")],
      ...more,
    ],
    {
      env: {},
      out: (l: string) => lines.push(l),
      err: (l: string) => lines.push(l),
    } as never,
  );
  const file = path.join(dir, ".hq", "hosts", "dev.yml");
  return {
    code,
    text: lines.join("\n"),
    image: yaml.parse(fs.readFileSync(file, "utf8")).image,
  };
}

describe("the HQ's own images", () => {
  it.each([
    ["https://github.com/Acme/HQ.git"],
    ["git@github.com:Acme/HQ.git"],
    ["http://proxy@127.0.0.1:4000/git/Acme/HQ"],
  ])("are its GitHub owner's, signed by its own workflow (%s)", (url) => {
    expect(hqImages("/", remote(url))).toEqual({
      namespace: "ghcr.io/acme",
      signer: "Acme/HQ@main",
    });
  });

  it.each([
    ["no remote", null],
    ["a clone of the engine", `https://github.com/${REPLICA.engineRepository}`],
    ["another forge", "https://gitlab.com/acme/hq.git"],
  ])("are not guessed for %s", (_name, url) => {
    expect(hqImages("/", remote(url))).toBeUndefined();
  });
});

describe("init host, for a server", () => {
  it("names the HQ's own registry and signer, with the token that reads its private packages", async () => {
    const r = await init(hq("https://github.com/acme/hq.git"));
    expect(r.code).toBe(0);
    expect(r.image).toEqual({
      namespace: "ghcr.io/acme",
      signedBy: "acme/hq@main",
      pull: { tokenFrom: "secret:ghcrPullToken" },
    });
    expect(r.text).toContain(
      "https://github.com/acme/hq/actions/workflows/images.yml",
    );
  });

  it("says first that an HQ with no repository of its own has no images yet", async () => {
    const r = await init(hq());
    expect(r.code).toBe(0);
    const step = r.text.indexOf("the project publishes none");
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeLessThan(r.text.indexOf("hq host up --host dev"));
  });

  it("keeps the registry a person names", async () => {
    const r = await init(
      hq("https://github.com/acme/hq.git"),
      ...["--image-namespace", "registry.example.com/team"],
      ...["--image-signer", "acme/images@main"],
    );
    expect(r.image).toEqual({
      namespace: "registry.example.com/team",
      signedBy: "acme/images@main",
    });
  });
});
