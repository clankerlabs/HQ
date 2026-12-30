import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { readDevcontainer } from "../src/devcontainer/read.js";
import { loadHostSpec } from "../src/host/engine.js";
import {
  tryDevcontainer,
  tryDownVerb,
  tryShellVerb,
  tryVerb,
  type TryWorld,
} from "../src/try.js";
import type { VerbContext, VerbHandler } from "../src/verb-io.js";

/**
 * `try`: the files it writes are ones the engine reads, it runs the quickstart's verbs on them in order,
 * and it refuses before it writes anything. The run on real containers is the `this-machine` job of ci.yml.
 */

type Answer = { code: number; out: string; err: string };
const ok = (out = ""): Answer => ({ code: 0, out, err: "" });

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "hq-try-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function harness(
  over: { exec?: Record<string, Answer>; world?: Partial<TryWorld> } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const ran: { verb: string; flags: VerbContext["flags"]; argv: string[] }[] =
    [];
  const verb =
    (name: string): VerbHandler =>
    async (ctx) => {
      ran.push({ verb: name, flags: ctx.flags, argv: ctx.argv });
      ctx.io.out(`${name} says something`);
      return 0;
    };
  const answers: Record<string, Answer> = {
    "docker version": ok("29.0.0"),
    "docker compose": ok(),
    "docker ps": ok("something-else\n"),
    "docker image": { code: 1, out: "", err: "No such image" },
    "docker info": ok("/var/lib/docker"),
    env: ok("ref: refs/heads/trunk\tHEAD\nabc\tHEAD\n"),
    ...over.exec,
  };
  const world: TryWorld = {
    images: verb("host images"),
    build: verb("devcontainer build"),
    up: verb("host up"),
    provision: verb("container provision"),
    shell: verb("container shell"),
    purge: verb("container purge"),
    down: verb("host down"),
    exec: async (cmd, args) =>
      answers[cmd === "env" ? "env" : `${cmd} ${args[0]}`]!,
    answers: async () => false,
    freeGib: () => 100,
    now: () => 0,
    ...over.world,
  };
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: { XDG_DATA_HOME: home },
  };
  const ctx = (
    args: string[] = [],
    flags: VerbContext["flags"] = {},
    argv: string[] = args,
  ): VerbContext => ({ args, flags, argv, io });
  return { out, err, ran, world, ctx, io };
}

const dir = () => path.join(home, "hq", "try");
const spec = () => path.join(dir(), "hosts", "try.yml");
const file = (slug: string) =>
  path.join(dir(), "repos", slug, "devcontainer.json");

describe("hq try", () => {
  it("writes a host file and a dev-container file, and runs the quickstart's verbs on them", async () => {
    const h = harness();
    expect(await tryVerb(h.ctx(), h.world)).toBe(0);
    const one = { host: spec(), user: "me", repo: file("hello-world") };
    expect(h.ran.map(({ verb, flags }) => ({ verb, flags }))).toEqual([
      { verb: "host images", flags: { host: spec() } },
      { verb: "host up", flags: { host: spec() } },
      { verb: "container provision", flags: one },
    ]);
    expect(loadHostSpec(spec(), home)).toMatchObject({
      id: "try",
      transport: { provider: "local" },
      image: { namespace: "localhost/hq" },
    });
    expect(loadHostSpec(spec(), home).gateway).toBeUndefined();
    expect(fs.readFileSync(file("hello-world"), "utf8")).toContain(
      '"defaultBranch": "trunk"',
    );
    const said = h.out.join("\n");
    expect(said).toContain("http://me-hello-world.localhost ");
    expect(said).toContain("hq try down --yes");
    // What the verbs say is kept back while they succeed.
    expect(said).not.toContain("says something");
  });

  it("a repository with a dev-container file of its own is cloned, built and run as the file says; `--run` says otherwise", async () => {
    const h = harness();
    const exec: TryWorld["exec"] = async (cmd, args) => {
      const at = args.indexOf("clone");
      if (at >= 0) {
        const to = path.join(args.at(-1)!, ".devcontainer");
        fs.mkdirSync(to, { recursive: true });
        fs.writeFileSync(
          path.join(to, "devcontainer.json"),
          `{ // an editor's file
            "build": { "dockerfile": "Dockerfile" }, "forwardPorts": [8000] }`,
        );
        return ok();
      }
      return h.world.exec(cmd, args, {} as never);
    };
    const world = { ...h.world, exec };
    expect(await tryVerb(h.ctx(["acme/shop"]), world)).toBe(0);
    expect(h.ran.map((r) => r.verb)).toEqual([
      "host images",
      "devcontainer build",
      "host up",
      "container provision",
    ]);
    const text = JSON.parse(
      fs.readFileSync(h.ran.at(-1)!.flags.repo as string, "utf8"),
    );
    expect(text.forwardPorts).toEqual([8000]);
    expect(text.customizations.orchestrator.image.publish).toMatch(
      /^localhost\/hq\/dev-/,
    );
    h.ran.length = 0;
    await tryVerb(
      h.ctx(["acme/shop"], { run: "npm start", serves: "3000" }),
      world,
    );
    expect(h.ran.map((r) => r.verb)).not.toContain("devcontainer build");
  });

  it("a compose file of the repository is read from the clone", async () => {
    const h = harness();
    const exec: TryWorld["exec"] = async (cmd, args) => {
      if (args.indexOf("clone") < 0)
        return h.world.exec(cmd, args, {} as never);
      const to = path.join(args.at(-1)!, ".devcontainer");
      fs.mkdirSync(to, { recursive: true });
      fs.writeFileSync(
        path.join(to, "devcontainer.json"),
        `{ "dockerComposeFile": "compose.yml", "service": "app", "forwardPorts": [8000] }`,
      );
      fs.writeFileSync(
        path.join(to, "compose.yml"),
        "services:\n  app: { build: . }\n  db: { image: postgres }\n",
      );
      return ok();
    };
    expect(await tryVerb(h.ctx(["acme/shop"]), { ...h.world, exec })).toBe(0);
    const at = h.ran.at(-1)!.flags.repo as string;
    const written = JSON.parse(fs.readFileSync(at, "utf8"));
    const [compose] = written.dockerComposeFile;
    expect(
      fs.readFileSync(path.join(path.dirname(at), compose), "utf8"),
    ).toContain("image: postgres");
  });

  it("starts an app of any public repository, with its own port, and quotes the command", async () => {
    const h = harness();
    const flags = {
      setup: "npm ci",
      run: "MSG='hi there' npm start",
      serves: "3000",
      port: "8080",
    };
    expect(await tryVerb(h.ctx(["acme/web.app"], flags), h.world)).toBe(0);
    expect(h.out.join("\n")).toMatch(/http:\/\/me-[a-z-]+\.localhost:8080 /);
    expect(loadHostSpec(spec(), home).transport.local?.port).toBe(8080);
    const [slug] = fs.readdirSync(path.join(dir(), "repos"));
    const text = JSON.parse(fs.readFileSync(file(slug!), "utf8"));
    expect(text.postCreateCommand).toBe("npm ci");
    expect(text.forwardPorts).toEqual([3000]);
    expect(text.onCreateCommand).toBe(
      `printf '%s\\n' 'web: MSG='\\''hi there'\\'' npm start' > .hq-try.Procfile`,
    );
  });

  it("writes a file the engine reads", () => {
    const text = tryDevcontainer({
      repo: {
        url: "https://github.com/acme/web",
        slug: "acme/web",
        owner: "acme",
        name: "web",
      },
      slug: "web",
      branch: "main",
      run: "npm start",
      serves: 3000,
    });
    expect(
      readDevcontainer(text, { label: "t", hostRef: "./hosts/try.yml" }).ok,
    ).toBe(true);
  });

  it.each([
    [
      "no Docker",
      { "docker version": { code: 127, out: "", err: "ENOENT" } },
      /Docker is not installed/,
    ],
    [
      "a Docker that does not answer",
      { "docker version": { code: 1, out: "", err: "permission denied" } },
      /permission denied/,
    ],
    [
      "no compose plugin",
      { "docker compose": { code: 1, out: "", err: "" } },
      /compose plugin/,
    ],
    [
      "a proxy of the person's own",
      { "docker ps": ok("traefik\n") },
      /named `traefik`/,
    ],
    [
      "a repository that is private or absent",
      {
        env: {
          code: 128,
          out: "",
          err: "fatal: could not read Username",
        },
      },
      /needs a public repository/,
    ],
  ])("refuses %s, and writes nothing", async (_name, exec, message) => {
    const h = harness({ exec: exec as Record<string, Answer> });
    expect(await tryVerb(h.ctx(), h.world)).toBe(1);
    expect(h.err.join("\n")).toMatch(message);
    expect(h.ran).toEqual([]);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("refuses a port that is taken, and names the flag", async () => {
    const h = harness({ world: { answers: async (p) => p === 80 } });
    expect(await tryVerb(h.ctx(), h.world)).toBe(1);
    expect(h.err.join("\n")).toContain("hq try --port 8080");
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("says when the disk is small, and does not ask once the image is there", async () => {
    const small = harness({ world: { freeGib: () => 4 } });
    await tryVerb(small.ctx(), small.world);
    expect(small.err.join("\n")).toContain("4 GiB");
    const built = harness({
      exec: { "docker image": ok() },
      world: { freeGib: () => 4 },
    });
    await tryVerb(built.ctx(), built.world);
    expect(built.err).toEqual([]);
  });

  it("shows what a verb said when it fails, stops there, and goes on when run again", async () => {
    const h = harness();
    const broken: TryWorld = {
      ...h.world,
      up: async (ctx) => {
        ctx.io.out("the reason");
        throw new Error("it broke");
      },
    };
    expect(await tryVerb(h.ctx(), broken)).toBe(1);
    expect(h.err.join("\n")).toContain("the reason");
    expect(h.err.join("\n")).toContain("error: it broke");
    expect(h.ran.map((r) => r.verb)).toEqual(["host images"]);
    expect(await tryVerb(h.ctx(), h.world)).toBe(0);
  });

  it("refuses a second repository of the same name, and another port for a trial that runs", async () => {
    const h = harness();
    await tryVerb(h.ctx(["acme/web"]), h.world);
    const before = h.ran.length;
    expect(await tryVerb(h.ctx(["other/web"]), h.world)).toBe(1);
    expect(await tryVerb(h.ctx(["acme/web"], { port: "81" }), h.world)).toBe(1);
    expect(h.ran.length).toBe(before);
  });

  it("opens a shell in the one container there is, and asks which when there are two", async () => {
    const h = harness();
    expect(await tryShellVerb(h.ctx(), h.world)).toBe(1);
    await tryVerb(h.ctx(["acme/web"]), h.world);
    const argv = ["--", "git", "status"];
    expect(
      await tryShellVerb(h.ctx(["git", "status"], {}, argv), h.world),
    ).toBe(0);
    expect(h.ran.at(-1)).toEqual({
      verb: "container shell",
      flags: { host: spec(), user: "me", repo: file("web") },
      argv,
    });
    await tryVerb(h.ctx(["acme/api"]), h.world);
    await expect(tryShellVerb(h.ctx(), h.world)).rejects.toThrow("api, web");
    expect(await tryShellVerb(h.ctx(["api"]), h.world)).toBe(0);
  });

  it("removes every container, then the host, then its own folder, and only with --yes", async () => {
    const h = harness();
    await tryVerb(h.ctx(["acme/web"]), h.world);
    await tryVerb(h.ctx(["acme/api"]), h.world);
    await expect(tryDownVerb(h.ctx(), h.world)).rejects.toThrow("--yes");
    h.ran.length = 0;
    expect(await tryDownVerb(h.ctx([], { yes: true }), h.world)).toBe(0);
    expect(h.ran.map((r) => r.verb)).toEqual([
      "container purge",
      "container purge",
      "host down",
    ]);
    expect(fs.existsSync(dir())).toBe(false);
    expect(await tryDownVerb(h.ctx([], { yes: true }), h.world)).toBe(0);
  });

  it("is reached through the CLI, which refuses half of --run and --serves", async () => {
    const h = harness();
    expect(await run(["try", "acme/web", "--run", "npm start"], h.io)).toBe(2);
    expect(h.err.join("\n")).toContain("--run and --serves go together");
    expect(await run(["try", "not a repository"], h.io)).toBe(2);
    expect(await run(["try", "down", "--yes"], h.io)).toBe(0);
  });
});
