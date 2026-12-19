/**
 * `images/bin/factory-pod-library`, EXECUTED: a pod member
 * installs the workspace's SHARED library skills from a connected service under
 * the shared root's `.claude/skills/ce-home--<slug>` (and `.agents/skills`),
 * for the harnesses of the pod: the folder each one reads. Unless a test says
 * otherwise the pod runs Claude Code (the CLI, and the chat's through its ACP
 * adapter) and no Codex or Antigravity CLI, so the one folder kept is
 * `.claude/skills`. A local HTTP server
 * stands in for that service (the manifest and the file route); the
 * member holds only a placeholder token (a canary here), `curl` is wrapped to
 * record its argv, so the test can show the bearer reaches no command line,
 * status file or output.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(
  __dirname,
  "../../../images/bin/factory-pod-library",
);
const STATE_LIB = path.resolve(__dirname, "../../../images/lib/state.sh");
const CANARY = "placeholder-token-LEAK-CANARY";

const tools = ["curl", "jq", "flock", "sha256sum", "mktemp"];
const haveTools = tools.every(
  (t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0,
);
const maybe = haveTools ? describe : describe.skip;

const sha = (b: Buffer | string) =>
  crypto.createHash("sha256").update(b).digest("hex");

interface Skill {
  slug: string;
  files: Record<string, string | Buffer>;
}

interface Served {
  /** What the manifest says; defaults to the truth about `skills`. */
  manifest?: unknown;
  skills: Skill[];
  agents: string[];
  /** Bytes the file route answers instead of the real ones, by `slug/path`. */
  override: Record<string, Buffer>;
  manifestStatus: number;
  /** The body a non-200 manifest answer carries (default: the server's JSON refusal). */
  manifestBody?: string;
  fileStatus: number;
}

let dir: string;
let ws: string;
let skills: string;
let stubs: string;
let manifestFile: string;
let server: http.Server;
let port: number;
let served: Served;
let requests: { url: string; headers: http.IncomingHttpHeaders }[];
/** The script a test runs: the real one unless `withMcpSkills` made a copy. */
let script: string;

function truth(): unknown[] {
  const items: unknown[] = served.skills.map((s) => {
    const files = Object.entries(s.files).map(([p, c]) => ({
      path: p,
      size: Buffer.byteLength(c),
      sha256: sha(c),
    }));
    return {
      kind: "skill",
      slug: s.slug,
      name: s.slug,
      description: `the ${s.slug} skill`,
      sha256: sha(files.map((f) => `${f.path}:${f.sha256}`).join("\n")),
      size: files.reduce((n, f) => n + f.size, 0),
      files,
    };
  });
  for (const a of served.agents) {
    items.push({
      kind: "agent",
      slug: a,
      name: a,
      description: "an agent",
      sha256: sha(a),
      size: 3,
      files: [{ path: "agent.md", size: 3, sha256: sha("abc") }],
    });
  }
  return items;
}

/** The harness settings of the manifest: who reads which folder. */
interface Harnesses {
  coordination?: boolean;
  chat?: { enabled?: boolean; harnesses?: string[] };
  codex?: boolean;
  antigravity?: boolean;
}
const CHAT_CLAUDE: Harnesses = {
  coordination: true,
  chat: { enabled: true, harnesses: ["claude"] },
  codex: false,
  antigravity: false,
};

function writeManifest(
  origin: string,
  connect = true,
  h: Harnesses = CHAT_CLAUDE,
): void {
  fs.writeFileSync(
    manifestFile,
    JSON.stringify({
      ...(h.coordination ? { coordination: { space: "hello" } } : {}),
      agents: {
        ...(h.codex !== undefined ? { codex: h.codex } : {}),
        ...(h.antigravity !== undefined ? { antigravity: h.antigravity } : {}),
        chat: {
          enabled: h.chat?.enabled ?? true,
          harnesses: h.chat?.harnesses ?? ["claude"],
          listen: "owner",
          worktrees: false,
        },
        http: [
          {
            name: "clanker",
            url: `${origin}/mcp`,
            bearer: "CLANKER_API_KEY",
            ...(connect ? { connect: { scopes: [] } } : {}),
          },
        ],
      },
    }),
  );
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-library-"));
  script = SCRIPT;
  ws = path.join(dir, "workspace");
  skills = path.join(ws, ".claude", "skills");
  stubs = path.join(dir, "stubs");
  manifestFile = path.join(dir, "manifest.json");
  fs.mkdirSync(ws);
  fs.mkdirSync(stubs);
  const real = spawnSync("sh", ["-c", "command -v curl"], {
    encoding: "utf8",
  }).stdout.trim();
  fs.writeFileSync(
    path.join(stubs, "curl"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${path.join(dir, "argv")}'\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  served = {
    skills: [],
    agents: [],
    override: {},
    manifestStatus: 200,
    fileStatus: 200,
  };
  requests = [];
  server = http.createServer((req, res) => {
    requests.push({ url: req.url ?? "", headers: req.headers });
    const url = req.url ?? "";
    if (url === "/api/v1/library/pod-manifest") {
      if (served.manifestStatus !== 200) {
        res
          .writeHead(served.manifestStatus)
          .end(
            served.manifestBody ??
              '{"error":{"code":"FORBIDDEN","message":"no"}}',
          );
        return;
      }
      res
        .writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        })
        .end(JSON.stringify(served.manifest ?? truth()));
      return;
    }
    const m =
      /^\/api\/v1\/library\/pod-items\/skill\/([^/]+)\/files\/(.+)$/.exec(url);
    if (m && served.fileStatus === 200) {
      const [, slug, p] = m;
      const forced = served.override[`${slug}/${p}`];
      const skill = served.skills.find((s) => s.slug === slug);
      const body = forced ?? (skill ? skill.files[p ?? ""] : undefined);
      if (body !== undefined) {
        res.writeHead(200, { etag: sha(body) }).end(body);
        return;
      }
    }
    res
      .writeHead(m && served.fileStatus !== 200 ? served.fileStatus : 404)
      .end('{"error":{"code":"NOT_FOUND","message":"gone"}}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  writeManifest(`http://127.0.0.1:${port}`);
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  spawnSync("chmod", ["-R", "u+w", dir]);
  // Retries cover a late write by a process that was just stopped (ENOTEMPTY).
  fs.rmSync(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

interface Out {
  code: number | null;
  out: string;
  err: string;
}

function run(
  args: string[] = ["--once"],
  env: Record<string, string | undefined> = {},
): Promise<Out> {
  return new Promise((resolve) => {
    const child = spawn("bash", [script, ...args], {
      env: {
        PATH: `${stubs}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: dir,
        FACTORY_MANIFEST: manifestFile,
        FACTORY_WORKSPACES_DIR: ws,
        FACTORY_STATE_LIB: STATE_LIB,
        CLANKER_API_KEY: CANARY,
        ...env,
      } as NodeJS.ProcessEnv,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

const status = (): {
  state: string;
  skills: Record<string, number>;
  agents: string[];
  error: string | null;
} =>
  JSON.parse(
    fs.readFileSync(path.join(ws, ".claude", "library.status"), "utf8"),
  );

const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
const entries = () =>
  fs.existsSync(skills) ? fs.readdirSync(skills).sort() : [];
const fileRequests = () =>
  requests.filter((r) => r.url.includes("/pod-items/"));

const REVIEW: Skill = {
  slug: "pr-review",
  files: {
    "SKILL.md": "---\nname: pr-review\n---\nReview carefully.\n",
    "scripts/check.sh": "#!/bin/sh\necho ok\n",
  },
};

maybe("factory-pod-library --once", () => {
  it("installs a shared skill read-only under ce-home--<slug> with its marker, and only skills (an agent is listed in the status file, nothing more)", async () => {
    served.skills = [REVIEW];
    served.agents = ["triage"];
    const r = await run();
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
    expect(r.out).toContain("installed ce-home--pr-review");
    const d = path.join(skills, "ce-home--pr-review");
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(fs.readFileSync(path.join(d, "SKILL.md"), "utf8")).toBe(
      REVIEW.files["SKILL.md"],
    );
    expect(fs.readFileSync(path.join(d, "scripts", "check.sh"), "utf8")).toBe(
      REVIEW.files["scripts/check.sh"],
    );
    expect(mode(path.join(d, "SKILL.md"))).toBe("444");
    expect(mode(path.join(d, "scripts", "check.sh"))).toBe("444");
    expect(mode(d)).toBe("555");
    expect(mode(path.join(d, "scripts"))).toBe("555");
    const marker = JSON.parse(
      fs.readFileSync(path.join(d, ".clanker-managed"), "utf8"),
    );
    expect(marker).toMatchObject({
      managed: true,
      workspace: "home",
      slug: "pr-review",
    });
    expect(marker.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(status()).toMatchObject({
      state: "ok",
      skills: { installed: 1, updated: 0, refused: 0 },
      agents: ["triage"],
      error: null,
    });
    // The home workspace: no workspace header, the placeholder as the bearer.
    for (const q of requests) {
      expect(q.headers.authorization).toBe(`Bearer ${CANARY}`);
      expect(q.headers["x-workspace-id"]).toBeUndefined();
    }
    // The agent's files were never asked for.
    expect(requests.some((q) => q.url.includes("agent"))).toBe(false);
  });

  it("never lets the bearer reach argv, the output or the status file", async () => {
    served.skills = [REVIEW];
    const r = await run();
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, "argv"), "utf8")).not.toContain(
      CANARY,
    );
    expect(fs.readFileSync(path.join(dir, "argv"), "utf8")).toContain(
      "--config -",
    );
    for (const text of [
      r.out,
      r.err,
      fs.readFileSync(path.join(ws, ".claude", "library.status"), "utf8"),
    ]) {
      expect(text).not.toContain(CANARY);
    }
    // Nothing installed carries it either.
    const all = spawnSync("grep", ["-r", CANARY, ws], { encoding: "utf8" });
    expect(all.status).toBe(1);
  });

  it("is idempotent: a second run changes nothing and fetches no file", async () => {
    served.skills = [REVIEW];
    await run();
    const marker = path.join(skills, "ce-home--pr-review", ".clanker-managed");
    const before = fs.readFileSync(marker, "utf8");
    const inode = fs.statSync(path.join(skills, "ce-home--pr-review")).ino;
    requests.length = 0;
    const r = await run();
    expect({ code: r.code, err: r.err, out: r.out }).toEqual({
      code: 0,
      err: "",
      out: "",
    });
    expect(fileRequests()).toHaveLength(0);
    expect(fs.readFileSync(marker, "utf8")).toBe(before);
    expect(fs.statSync(path.join(skills, "ce-home--pr-review")).ino).toBe(
      inode,
    );
    expect(status().skills).toMatchObject({ installed: 0, unchanged: 1 });
  });

  it("updates an item whose content changed (atomically, nothing of the old left, no temp directory)", async () => {
    served.skills = [REVIEW];
    await run();
    served.skills = [
      {
        slug: "pr-review",
        files: {
          "SKILL.md": "---\nname: pr-review\n---\nNew text.\n",
          "extra.md": "extra\n",
        },
      },
    ];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("updated ce-home--pr-review");
    const d = path.join(skills, "ce-home--pr-review");
    expect(fs.readFileSync(path.join(d, "SKILL.md"), "utf8")).toContain(
      "New text.",
    );
    expect(fs.existsSync(path.join(d, "scripts"))).toBe(false);
    expect(fs.readFileSync(path.join(d, "extra.md"), "utf8")).toBe("extra\n");
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(status().skills).toMatchObject({ updated: 1 });
  });

  it("removes a managed directory once the item is no longer shared, and only a managed one", async () => {
    served.skills = [REVIEW, { slug: "other", files: { "SKILL.md": "x\n" } }];
    await run();
    // A directory by a ce-home-- name without the marker is somebody's own.
    const own = path.join(skills, "ce-home--mine");
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, "SKILL.md"), "mine\n");
    fs.mkdirSync(path.join(skills, "unrelated"));
    served.skills = [REVIEW];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("removed ce-home--other");
    expect(entries()).toEqual([
      "ce-home--mine",
      "ce-home--pr-review",
      "unrelated",
    ]);
    expect(fs.readFileSync(path.join(own, "SKILL.md"), "utf8")).toBe("mine\n");
    expect(status().skills).toMatchObject({ removed: 1 });
    // Everything unshared: the last managed directory goes too.
    served.skills = [];
    await run();
    expect(entries()).toEqual(["ce-home--mine", "unrelated"]);
  });

  it("refuses a whole item when one file does not hash to the manifest, and keeps the old copy", async () => {
    served.skills = [REVIEW];
    await run();
    const d = path.join(skills, "ce-home--pr-review");
    const old = fs.readFileSync(path.join(d, "SKILL.md"), "utf8");
    // New content declared, but one file is served tampered (same size).
    const next: Skill = {
      slug: "pr-review",
      files: { "SKILL.md": "---\nname: x\n---\nAAAA\n", "b.md": "BBBB\n" },
    };
    served.skills = [next];
    served.override["pr-review/b.md"] = Buffer.from("CCCC\n");
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.err).toContain("does not hash");
    expect(fs.readFileSync(path.join(d, "SKILL.md"), "utf8")).toBe(old);
    expect(fs.existsSync(path.join(d, "b.md"))).toBe(false);
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(status().skills).toMatchObject({ refused: 1, updated: 0 });
    // A NEW item with a mismatch installs nothing at all.
    served.skills = [
      { slug: "fresh", files: { "SKILL.md": "fresh\n", "z.md": "zzz\n" } },
    ];
    served.override["fresh/z.md"] = Buffer.from("yyy\n");
    await run();
    expect(entries()).not.toContain("ce-home--fresh");
  });

  it("refuses an item whose file is larger than the manifest says or than 64 KB", async () => {
    served.skills = [
      { slug: "grows", files: { "SKILL.md": "small\n" } },
      { slug: "huge", files: { "SKILL.md": "x" } },
    ];
    // `grows` declares 6 bytes and is served 70 KB: curl's max-filesize and
    // the size check both refuse it.
    served.override["grows/SKILL.md"] = Buffer.alloc(70_000, "a");
    // `huge` DECLARES an oversize file: refused before any fetch.
    const m = truth() as { slug: string; files: { size: number }[] }[];
    m[1]!.files[0]!.size = 70_000;
    served.manifest = m;
    const r = await run();
    expect(r.code).toBe(0);
    expect(entries()).toEqual([]);
    expect(status().skills.refused).toBe(2);
    expect(requests.some((q) => q.url.includes("/huge/"))).toBe(false);
  });

  it("refuses a manifest that declares more than 2 MB or more than 100 items and removes nothing", async () => {
    served.skills = [REVIEW];
    await run();
    const big = truth() as { files: { size: number }[] }[];
    big[0]!.files[0]!.size = 65_536;
    served.manifest = [
      ...big,
      ...Array.from({ length: 40 }, (_, i) => ({
        kind: "skill",
        slug: `s${i}`,
        sha256: sha(String(i)),
        files: [{ path: "SKILL.md", size: 65_536, sha256: sha("x") }],
      })),
    ];
    const r = await run();
    expect(r.code).toBe(1);
    expect(status()).toMatchObject({ state: "error" });
    expect(entries()).toEqual(["ce-home--pr-review"]);
    served.manifest = Array.from({ length: 101 }, (_, i) => ({
      kind: "skill",
      slug: `n${i}`,
    }));
    expect((await run()).code).toBe(1);
    expect(entries()).toEqual(["ce-home--pr-review"]);
  });

  it("refuses hostile slugs and paths in the manifest, installs the valid item beside them, and writes nothing outside the skills directory", async () => {
    served.skills = [REVIEW];
    const good = (truth() as Record<string, unknown>[])[0]!;
    const evil = (slug: unknown, p: unknown) => ({
      kind: "skill",
      slug,
      sha256: sha("e"),
      files: [{ path: p, size: 1, sha256: sha("e") }],
    });
    served.manifest = [
      good,
      evil("../evil", "SKILL.md"),
      evil("a/b", "SKILL.md"),
      evil(".hidden", "SKILL.md"),
      evil("UPPER", "SKILL.md"),
      evil("x\ny", "SKILL.md"),
      evil("pathy", "../escape"),
      evil("pathy2", "/etc/passwd"),
      evil("pathy3", "a/../b"),
      evil("pathy4", ".dot"),
      evil("pathy5", "a/b/c/d/e/f/g/h.md"),
      evil("pathy6", `${"n".repeat(65)}.md`),
      evil("pathy7", "x\ny"),
      evil("pathy8", "back\\slash"),
      evil("pathy9", "sp ace"),
      evil("null", null),
      evil(5, "SKILL.md"),
    ];
    const r = await run();
    expect(r.code).toBe(0);
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(status().skills.refused).toBe(16);
    // Not a single request for anything but the manifest and the good item.
    for (const q of fileRequests()) {
      expect(q.url).toContain("/skill/pr-review/files/");
    }
    // Nothing was created outside .claude/skills/ and the status, lock and
    // credential-state files.
    expect(fs.readdirSync(ws).sort()).toEqual([".claude"]);
    expect(fs.readdirSync(path.join(ws, ".claude")).sort()).toEqual([
      ".library.checked",
      ".library.lock",
      ".library.state",
      ".library.state.lock",
      "library.status",
      "skills",
    ]);
    expect(fs.existsSync(path.join(dir, "escape"))).toBe(false);
  });

  it("leaves a directory it does not manage alone, even by the item's own name", async () => {
    fs.mkdirSync(skills, { recursive: true });
    const own = path.join(skills, "ce-home--pr-review");
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, "SKILL.md"), "hand written\n");
    served.skills = [REVIEW];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.err).toContain("not managed");
    expect(fs.readFileSync(path.join(own, "SKILL.md"), "utf8")).toBe(
      "hand written\n",
    );
    expect(fs.readdirSync(own)).toEqual(["SKILL.md"]);
    expect(fileRequests()).toHaveLength(0);
    expect(status().skills.skipped).toBe(1);
  });

  it("neither follows nor replaces a symlink in the way", async () => {
    const target = path.join(dir, "elsewhere");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "keep.txt"), "keep\n");
    fs.mkdirSync(skills, { recursive: true });
    fs.symlinkSync(target, path.join(skills, "ce-home--pr-review"));
    served.skills = [REVIEW];
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.err).toContain("symlink");
    expect(
      fs.lstatSync(path.join(skills, "ce-home--pr-review")).isSymbolicLink(),
    ).toBe(true);
    expect(fs.readdirSync(target)).toEqual(["keep.txt"]);
    // ...and a managed-looking symlink is never removed as "no longer shared".
    served.skills = [];
    await run();
    expect(
      fs.lstatSync(path.join(skills, "ce-home--pr-review")).isSymbolicLink(),
    ).toBe(true);
    expect(fs.readdirSync(target)).toEqual(["keep.txt"]);

    // The skills directory itself being a link: nothing is synced.
    fs.rmSync(path.join(skills, "ce-home--pr-review"));
    fs.rmdirSync(skills);
    fs.symlinkSync(target, skills);
    served.skills = [REVIEW];
    requests.length = 0;
    const s = await run();
    expect(s.code).toBe(1);
    expect(requests).toHaveLength(0);
    expect(fs.readdirSync(target)).toEqual(["keep.txt"]);
  });

  it("is quiet and changes nothing while unconnected: no value, or no connect-backed server", async () => {
    served.skills = [REVIEW];
    await run();
    const before = entries();
    requests.length = 0;
    // No value in the environment: not a single request.
    const none = await run(["--once"], { CLANKER_API_KEY: undefined });
    expect({ code: none.code, out: none.out, err: none.err }).toEqual({
      code: 0,
      out: "",
      err: "",
    });
    expect(requests).toHaveLength(0);
    expect(status().state).toBe("unconnected");
    // A server without `connect`, a plain-http origin that is not loopback,
    // and a token that is not token-shaped: nothing is asked.
    requests.length = 0;
    writeManifest(`http://127.0.0.1:${port}`, false);
    await run();
    writeManifest("http://clanker.example.com");
    await run();
    writeManifest(`http://127.0.0.1:${port}`);
    await run(["--once"], { CLANKER_API_KEY: 'a"b' });
    expect(requests).toHaveLength(0);
    expect(entries()).toEqual(before);
  });

  it("keeps what is installed on a server error and says so (exit 1, no secret)", async () => {
    served.skills = [REVIEW];
    await run();
    served.manifestStatus = 500;
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.err).toContain("HTTP 500");
    expect(status()).toMatchObject({ state: "error" });
    expect(entries()).toEqual(["ce-home--pr-review"]);
    // A file route that fails mid-update keeps the old copy complete too.
    served.manifestStatus = 200;
    served.skills = [{ slug: "pr-review", files: { "SKILL.md": "changed\n" } }];
    served.fileStatus = 503;
    await run();
    expect(
      fs.readFileSync(
        path.join(skills, "ce-home--pr-review", "SKILL.md"),
        "utf8",
      ),
    ).toContain("Review carefully.");
    expect(entries()).toEqual(["ce-home--pr-review"]);
  });

  it("takes one lock: a run while another holds it does nothing", async () => {
    fs.mkdirSync(path.join(ws, ".claude"), { recursive: true });
    served.skills = [REVIEW];
    const holder = spawn("flock", [
      path.join(ws, ".claude", ".library.lock"),
      "sleep",
      "2",
    ]);
    await new Promise((r) => setTimeout(r, 400));
    try {
      const r = await run();
      expect(r.code).toBe(0);
      expect(r.out).toContain("another sync holds the lock");
      expect(requests).toHaveLength(0);
      expect(entries()).toEqual([]);
    } finally {
      holder.kill();
    }
    await new Promise((r) => holder.on("close", r));
    expect((await run()).code).toBe(0);
    expect(entries()).toEqual(["ce-home--pr-review"]);
  });

  it("cleans a temp directory a dead run left, never anything else in the skills directory", async () => {
    fs.mkdirSync(path.join(skills, ".ce-new.dead", "d"), { recursive: true });
    fs.mkdirSync(path.join(skills, ".mine"));
    served.skills = [];
    await run();
    expect(fs.readdirSync(skills, { encoding: "utf8" }).sort()).toEqual([
      ".mine",
    ]);
  });
});

maybe("factory-pod-library --watch", () => {
  it("syncs on a loop, picks up a change, and drops what stops being shared", async () => {
    served.skills = [REVIEW];
    const child = spawn("bash", [SCRIPT, "--watch"], {
      env: {
        PATH: `${stubs}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: dir,
        FACTORY_MANIFEST: manifestFile,
        FACTORY_WORKSPACES_DIR: ws,
        FACTORY_STATE_LIB: STATE_LIB,
        CLANKER_API_KEY: CANARY,
        FACTORY_LIBRARY_INTERVAL: "1",
        FACTORY_LIBRARY_JITTER: "0",
      } as NodeJS.ProcessEnv,
    });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const until = async (f: () => boolean) => {
      for (let i = 0; i < 100 && !f(); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(f()).toBe(true);
    };
    try {
      await until(() => entries().includes("ce-home--pr-review"));
      served.skills = [];
      await until(() => entries().length === 0);
      expect(err).toBe("");
    } finally {
      // Wait for the loop to be gone: `afterEach` removes the directory it
      // writes into, and a loop still mid-write made that removal fail with
      // ENOTEMPTY on a loaded machine.
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>((r) => child.once("close", () => r()));
        child.kill();
        await closed;
      }
    }
  });
});

// ── who gets a copy: per harness, from the manifest ───────────────────
const agentsSkills = () => path.join(ws, ".agents", "skills");
const agentsEntries = () =>
  fs.existsSync(agentsSkills()) ? fs.readdirSync(agentsSkills()).sort() : [];
const origin = () => `http://127.0.0.1:${port}`;
/** Claude Code alone: no chat agent, no Codex, no Antigravity CLI. */
const CLAUDE_ONLY: Harnesses = {
  coordination: false,
  codex: false,
  antigravity: false,
};
/** Codex's user-scope link and the Antigravity CLI's user-scope skills.json (HOME is `dir`). */
const homeLink = () => path.join(dir, ".agents", "skills", "ce-pod-library");
const agyConfig = () => path.join(dir, ".gemini", "config", "skills.json");
const isLink = (p: string) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * A copy of the script whose list of harnesses that load MCP skills is LIST.
 * The shipped list is empty (no connected service serves `skill://` yet); the
 * copy proves what a harness on the list gets, with no knob in the script.
 */
function withMcpSkills(list: string): void {
  const text = fs.readFileSync(SCRIPT, "utf8");
  expect(text).toMatch(/^MCP_SKILL_HARNESSES=""$/m);
  script = path.join(dir, "factory-pod-library");
  fs.writeFileSync(
    script,
    text.replace(/^MCP_SKILL_HARNESSES=""$/m, `MCP_SKILL_HARNESSES="${list}"`),
    { mode: 0o755 },
  );
}

maybe("factory-pod-library: who gets a copy", () => {
  it("Claude Code alone keeps its copy in .claude/skills: no harness loads the service's skills over MCP yet", async () => {
    served.skills = [REVIEW];
    writeManifest(origin(), true, CLAUDE_ONLY);
    expect((await run(["--targets"])).out).toBe(".claude/skills\n");
    const r = await run();
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(agentsEntries()).toEqual([]);
    expect(isLink(homeLink())).toBe(false);
    expect(status()).toMatchObject({
      state: "ok",
      folders: [".claude/skills"],
      mcp: [],
    });
  });

  it("a pod whose every harness is on the MCP list copies nothing, asks the server nothing, and removes an earlier copy; somebody's own folder stays", async () => {
    served.skills = [REVIEW];
    await run();
    expect(entries()).toEqual(["ce-home--pr-review"]);
    const own = path.join(skills, "ce-home--mine");
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, "SKILL.md"), "mine\n");
    withMcpSkills("claude claude-chat");
    requests.length = 0;
    for (const h of [CLAUDE_ONLY, CHAT_CLAUDE]) {
      writeManifest(origin(), true, h);
      expect((await run(["--targets"])).out).toBe("");
      const r = await run();
      expect(r.code).toBe(0);
      expect(requests).toHaveLength(0);
      expect(entries()).toEqual(["ce-home--mine"]);
      expect(status()).toMatchObject({
        state: "mcp",
        folders: [],
        mcp: ["claude", "claude-chat"],
      });
    }
  });

  it("a folder two harnesses read keeps the copy while one of them is not on the MCP list", async () => {
    served.skills = [REVIEW];
    withMcpSkills("claude");
    writeManifest(origin(), true, CLAUDE_ONLY);
    expect((await run(["--targets"])).out).toBe("");
    // The chat's Claude Code reads the same folder as the CLI: the copy stays
    // (and the CLI would list each skill twice), which is why `claude` joins
    // the list only together with `claude-chat`
    // (tests/base-image-pins.test.ts).
    writeManifest(origin(), true, CHAT_CLAUDE);
    expect((await run(["--targets"])).out).toBe(".claude/skills\n");
    await run();
    expect(entries()).toEqual(["ce-home--pr-review"]);
  });

  it("Codex and the Antigravity CLI get the copy in .agents/skills, reached from the member's user scope; Claude Code keeps its own", async () => {
    served.skills = [REVIEW];
    const want = path.join(ws, ".agents", "skills");
    for (const [h, codex, agy] of [
      [{ coordination: false, codex: true, antigravity: false }, true, false],
      [
        {
          coordination: true,
          chat: { harnesses: ["codex"] },
          codex: false,
          antigravity: false,
        },
        true,
        false,
      ],
      [{ coordination: false, codex: false, antigravity: true }, false, true],
    ] satisfies [Harnesses, boolean, boolean][]) {
      writeManifest(origin(), true, h);
      expect((await run(["--targets"])).out).toBe(
        ".claude/skills\n.agents/skills\n",
      );
      const r = await run();
      expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
      expect(agentsEntries()).toEqual(["ce-home--pr-review"]);
      expect(entries()).toEqual(["ce-home--pr-review"]);
      expect(
        fs.readFileSync(
          path.join(agentsSkills(), "ce-home--pr-review", "SKILL.md"),
          "utf8",
        ),
      ).toBe(REVIEW.files["SKILL.md"]);
      expect(status()).toMatchObject({
        state: "ok",
        folders: [".claude/skills", ".agents/skills"],
      });
      // Codex reads $HOME/.agents/skills and follows a linked folder; the
      // Antigravity CLI reads its user-scope skills.json.
      expect(isLink(homeLink())).toBe(codex);
      if (codex) expect(fs.readlinkSync(homeLink())).toBe(want);
      expect(fs.existsSync(agyConfig())).toBe(agy);
      if (agy)
        expect(JSON.parse(fs.readFileSync(agyConfig(), "utf8"))).toEqual({
          entries: [{ path: want }],
        });
    }
  });

  it("two folders: each item is fetched once and copied to the second, checked, and unsharing removes both", async () => {
    served.skills = [REVIEW];
    writeManifest(origin(), true, { ...CHAT_CLAUDE, codex: true });
    expect((await run(["--targets"])).out).toBe(
      ".claude/skills\n.agents/skills\n",
    );
    const r = await run();
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
    expect(r.out).toContain("installed ce-home--pr-review in .claude/skills");
    expect(r.out).toContain("installed ce-home--pr-review in .agents/skills");
    expect(fileRequests()).toHaveLength(Object.keys(REVIEW.files).length);
    for (const d of [skills, agentsSkills()]) {
      const c = path.join(d, "ce-home--pr-review");
      expect(fs.readFileSync(path.join(c, "scripts", "check.sh"), "utf8")).toBe(
        REVIEW.files["scripts/check.sh"],
      );
      expect(mode(path.join(c, "SKILL.md"))).toBe("444");
      expect(mode(c)).toBe("555");
    }
    expect(status()).toMatchObject({
      folders: [".claude/skills", ".agents/skills"],
      skills: { installed: 2 },
    });
    // Codex switched off: its folder's copy and its link go, Claude's stays.
    writeManifest(origin(), true, CHAT_CLAUDE);
    const off = await run();
    expect(off.out).toContain("removed ce-home--pr-review in .agents/skills");
    expect(agentsEntries()).toEqual([]);
    expect(isLink(homeLink())).toBe(false);
    expect(entries()).toEqual(["ce-home--pr-review"]);
    // Back on, then unshared: both go.
    writeManifest(origin(), true, { ...CHAT_CLAUDE, codex: true });
    await run();
    served.skills = [];
    await run();
    expect(entries()).toEqual([]);
    expect(agentsEntries()).toEqual([]);
  });

  it("a user-scope link or skills.json of somebody else's is left alone, and only what the script made is removed", async () => {
    served.skills = [REVIEW];
    const theirs = path.join(dir, "their-skills");
    fs.mkdirSync(theirs);
    fs.mkdirSync(path.dirname(homeLink()), { recursive: true });
    fs.symlinkSync(theirs, homeLink());
    fs.mkdirSync(path.dirname(agyConfig()), { recursive: true });
    const own = '{"entries":[{"path":"~/my-skills"}]}\n';
    fs.writeFileSync(agyConfig(), own);
    writeManifest(origin(), true, {
      ...CLAUDE_ONLY,
      codex: true,
      antigravity: true,
    });
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.err).toContain("points elsewhere; left alone");
    expect(r.err).toContain('add {"path"');
    expect(fs.readlinkSync(homeLink())).toBe(theirs);
    expect(fs.readFileSync(agyConfig(), "utf8")).toBe(own);
    // Codex and Antigravity off: neither is removed, being somebody's own.
    writeManifest(origin(), true, CLAUDE_ONLY);
    await run();
    expect(fs.readlinkSync(homeLink())).toBe(theirs);
    expect(fs.readFileSync(agyConfig(), "utf8")).toBe(own);
  });

  it("a refusal clears every folder", async () => {
    served.skills = [REVIEW];
    writeManifest(origin(), true, { ...CHAT_CLAUDE, codex: true });
    await run();
    expect(agentsEntries()).toEqual(["ce-home--pr-review"]);
    served.manifestStatus = 401;
    const r = await run();
    expect(r.code).toBe(0);
    expect(entries()).toEqual([]);
    expect(agentsEntries()).toEqual([]);
    expect(status().state).toBe("unconnected");
  });

  it("--targets names no folder for a pod without a connect-backed server", async () => {
    writeManifest(origin(), false, { ...CHAT_CLAUDE, codex: true });
    const t = await run(["--targets"]);
    expect({ code: t.code, out: t.out }).toEqual({ code: 0, out: "" });
  });

  it("a symlink in place of .agents is never written or cleared, and .claude/skills is still kept: installed, then removed when unshared", async () => {
    served.skills = [REVIEW];
    const elsewhere = path.join(dir, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "skills"), { recursive: true });
    // A managed-looking folder behind the link: never cleared from here.
    const behind = path.join(elsewhere, "skills", "ce-home--pr-review");
    fs.mkdirSync(behind);
    fs.writeFileSync(
      path.join(behind, ".clanker-managed"),
      JSON.stringify({ managed: true, workspace: "home" }),
    );
    fs.symlinkSync(elsewhere, path.join(ws, ".agents"));
    const snapshot = () =>
      fs.readdirSync(elsewhere, { recursive: true }).map(String).sort();
    const before = snapshot();
    // Codex off: .agents is no folder of this pod's; the pass is not refused.
    writeManifest(origin(), true, CHAT_CLAUDE);
    const r = await run();
    expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(snapshot()).toEqual(before);
    served.skills = [];
    const gone = await run();
    expect(gone.code).toBe(0);
    expect(entries()).toEqual([]);
    expect(snapshot()).toEqual(before);
    // Codex on: the linked folder is left out with a warning, .claude/skills
    // is kept, and no user-scope link points through it.
    served.skills = [REVIEW];
    writeManifest(origin(), true, { ...CHAT_CLAUDE, codex: true });
    const on = await run();
    expect(on.code).toBe(0);
    expect(on.err).toContain("symlink");
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(snapshot()).toEqual(before);
    expect(isLink(homeLink())).toBe(false);
    expect(status()).toMatchObject({
      state: "ok",
      folders: [".claude/skills"],
    });
  });
});

// ── Codex itself: the copy reaches a Codex started inside a repository ─────
const codexBin = spawnSync("sh", ["-c", "command -v codex"], {
  encoding: "utf8",
}).stdout.trim();
const maybeCodex = haveTools && codexBin ? describe : describe.skip;

/** The skills Codex's app server lists for CWD, as `name path` lines (system skills left out). */
function codexSkills(cwd: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(codexBin, ["app-server"], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: dir,
        CODEX_HOME: path.join(dir, ".codex"),
      } as NodeJS.ProcessEnv,
    });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("codex app-server answered no skills/list"));
    }, 30_000);
    child.stdout.on("data", (d) => {
      buf += d;
      for (const line of buf.split("\n")) {
        let msg: {
          id?: number;
          result?: {
            data: { skills: { name: string; path: string; scope: string }[] }[];
          };
        };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== 2) continue;
        clearTimeout(timer);
        child.kill();
        resolve(
          (msg.result?.data ?? [])
            .flatMap((e) => e.skills)
            .filter((k) => k.scope !== "system")
            .map((k) => `${k.name} ${k.path}`),
        );
        return;
      }
    });
    const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "pod-library-test", version: "0" } },
    });
    send({ jsonrpc: "2.0", method: "initialized" });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "skills/list",
      params: { cwds: [cwd], forceReload: true },
    });
  });
}

/** A skill Codex accepts: its SKILL.md names a description too. */
const DESCRIBED: Skill = {
  slug: "pr-review",
  files: {
    "SKILL.md":
      "---\nname: pr-review\ndescription: Review a pull request.\n---\nReview carefully.\n",
  },
};

maybeCodex("factory-pod-library and Codex", () => {
  it("Codex started inside a repository of the pod lists the copy, and not after it is unshared", async () => {
    fs.mkdirSync(path.join(dir, ".codex"));
    const repo = path.join(ws, "app");
    fs.mkdirSync(repo);
    expect(
      spawnSync("git", ["init", "-q", repo], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      }).status,
    ).toBe(0);
    served.skills = [DESCRIBED];
    writeManifest(origin(), true, { ...CLAUDE_ONLY, codex: true });
    expect((await run()).code).toBe(0);
    const copy = path.join(
      fs.realpathSync(agentsSkills()),
      "ce-home--pr-review",
      "SKILL.md",
    );
    expect(await codexSkills(repo)).toEqual([`pr-review ${copy}`]);
    // Started at the shared root it finds the same copy once.
    expect(await codexSkills(ws)).toEqual([`pr-review ${copy}`]);
    served.skills = [];
    expect((await run()).code).toBe(0);
    expect(await codexSkills(repo)).toEqual([]);
  }, 120_000);
});

describe("factory-pod-library usage", () => {
  it("is a usage error without a mode", async () => {
    const r = await run([]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "usage: factory-pod-library --once | --watch | --targets",
    );
  });
});

// ── revocation fails closed ───────────────────────────────────────────
const HOUR = 3600;
const claude = () => path.join(ws, ".claude");
const credState = () => {
  try {
    return fs
      .readFileSync(path.join(claude(), ".library.state"), "utf8")
      .trim();
  } catch {
    return "";
  }
};
const backdateSince = (seconds: number) =>
  fs.writeFileSync(
    path.join(claude(), ".library.since"),
    `${Math.floor(Date.now() / 1000) - seconds}\n`,
  );

maybe("factory-pod-library: revocation fails closed", () => {
  async function installed(): Promise<void> {
    served.skills = [REVIEW];
    expect((await run()).code).toBe(0);
    expect(entries()).toEqual(["ce-home--pr-review"]);
  }

  it("a manifest is CONNECTED, and status shows when the server last answered", async () => {
    await installed();
    expect(credState()).toBe("CONNECTED");
    const st = status() as unknown as { checked_at: string | null };
    expect(st.checked_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });

  it("a refusal (401 or 403 with the server's body, the proxy has no connection for the key) removes the shared skills NOW", async () => {
    for (const code of [403, 401]) {
      await installed();
      served.manifestStatus = code;
      const r = await run();
      expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
      expect(entries()).toEqual([]);
      expect(credState()).toBe("REVOKED");
      expect(status().state).toBe("unconnected");
      served.manifestStatus = 200;
      expect((await run()).code).toBe(0);
      expect(credState()).toBe("CONNECTED");
      // Installed skills are read-only on purpose (0444 files in 0555
      // directories): a non-root user cannot delete them until they are
      // writable again.
      spawnSync("chmod", ["-R", "u+w", skills]);
      fs.rmSync(path.join(skills), { recursive: true, force: true });
    }
  });

  it("a refusal removes only what the sync manages", async () => {
    await installed();
    fs.mkdirSync(path.join(skills, "mine"));
    served.manifestStatus = 403;
    await run();
    expect(entries()).toEqual(["mine"]);
  });

  it("a 401/403 that is not the server's (an HTML edge page) is unknown: what is installed stays", async () => {
    await installed();
    served.manifestStatus = 403;
    served.manifestBody = "<html><body>Attention Required</body></html>";
    const r = await run();
    expect(r.code).toBe(1);
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(credState()).toBe("UNKNOWN");
  });

  it("an outage keeps the skills for 24 hours from when it began, then removes them", async () => {
    await installed();
    served.manifestStatus = 503;
    expect((await run()).code).toBe(1);
    expect(credState()).toBe("UNKNOWN");
    expect(entries()).toEqual(["ce-home--pr-review"]);
    backdateSince(23 * HOUR);
    await run();
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(credState()).toBe("UNKNOWN");
    backdateSince(25 * HOUR);
    const r = await run();
    expect(entries()).toEqual([]);
    expect(credState()).toBe("NONE");
    expect(r.err).toContain("24 hours");
    // checked_at still names when the server really last answered.
    expect((status() as unknown as { checked_at: string }).checked_at).toMatch(
      /^\d{4}-/,
    );
  });

  it("an unreachable server (nothing listening) ages the same way", async () => {
    await installed();
    await new Promise<void>((r) => server.close(() => r()));
    server.closeAllConnections();
    expect((await run()).code).toBe(1);
    expect(credState()).toBe("UNKNOWN");
    expect(entries()).toEqual(["ce-home--pr-review"]);
    backdateSince(25 * HOUR);
    await run();
    expect(entries()).toEqual([]);
  });

  it("an answer that is no manifest at all is an outage, not a revocation", async () => {
    await installed();
    served.manifest = { not: "a list" };
    expect((await run()).code).toBe(1);
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(credState()).toBe("UNKNOWN");
  });

  it("skills an earlier image installed (no recorded state) are adopted as UNKNOWN: kept for at most 24 hours", async () => {
    await installed();
    fs.rmSync(path.join(claude(), ".library.state"));
    fs.rmSync(path.join(claude(), ".library.since"), { force: true });
    served.manifestStatus = 503;
    await run();
    expect(credState()).toBe("UNKNOWN");
    expect(entries()).toEqual(["ce-home--pr-review"]);
    backdateSince(25 * HOUR);
    await run();
    expect(entries()).toEqual([]);
  });

  it("the server coming back after the clearing installs again", async () => {
    await installed();
    served.manifestStatus = 503;
    await run();
    backdateSince(25 * HOUR);
    await run();
    expect(entries()).toEqual([]);
    served.manifestStatus = 200;
    await run();
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(credState()).toBe("CONNECTED");
  });

  it("no value in the environment asks nothing and judges nothing", async () => {
    await installed();
    requests.length = 0;
    await run(["--once"], { CLANKER_API_KEY: undefined });
    expect(requests).toHaveLength(0);
    expect(entries()).toEqual(["ce-home--pr-review"]);
    expect(credState()).toBe("CONNECTED");
  });
});

// ── the machine, as a table ─────────────────────────────────────────────────
const STATES = ["NONE", "CONNECTED", "UNKNOWN", "REVOKED"] as const;
const EVENTS = ["ok", "refused", "unreachable", "expire"] as const;
const ILLEGAL = "illegal";
const TABLE: Record<string, Record<string, string>> = {
  NONE: {
    ok: "CONNECTED",
    refused: "REVOKED",
    unreachable: "NONE",
    expire: ILLEGAL,
  },
  CONNECTED: {
    ok: "CONNECTED",
    refused: "REVOKED",
    unreachable: "UNKNOWN",
    expire: ILLEGAL,
  },
  UNKNOWN: {
    ok: "CONNECTED",
    refused: "REVOKED",
    unreachable: "UNKNOWN",
    expire: "NONE",
  },
  REVOKED: {
    ok: "CONNECTED",
    refused: "REVOKED",
    unreachable: "REVOKED",
    expire: ILLEGAL,
  },
};

maybe(
  "library credential machine: every (state, event) pair is decided",
  () => {
    for (const st of STATES) {
      for (const ev of EVENTS) {
        it(`${st} + ${ev} -> ${TABLE[st]![ev]}`, () => {
          const r = spawnSync(
            "bash",
            ["-c", `. '${SCRIPT}'\nlibrary_transition ${st} ${ev}`],
            {
              env: { ...process.env, FACTORY_ENTRYPOINT_SOURCED: "1" },
              encoding: "utf8",
            },
          );
          if (TABLE[st]![ev] === ILLEGAL) {
            expect(r.status).toBe(1);
            expect(r.stdout).toBe("");
          } else {
            expect({ status: r.status, out: r.stdout.trim() }).toEqual({
              status: 0,
              out: TABLE[st]![ev],
            });
          }
        });
      }
    }

    it("the script's header documents every state and event", () => {
      const head = fs.readFileSync(SCRIPT, "utf8").slice(0, 9000);
      for (const w of [...STATES, ...EVENTS]) expect(head).toContain(w);
    });

    it("every state has a way out (liveness)", () => {
      for (const st of STATES) {
        const exits = EVENTS.filter(
          (ev) => TABLE[st]![ev] !== ILLEGAL && TABLE[st]![ev] !== st,
        );
        expect(exits.length).toBeGreaterThan(0);
      }
    });
  },
);

maybe("factory-pod-library: where the state library lives", () => {
  it("run from a checkout (no image copy of state.sh) it records the state and a repeat run is quiet", async () => {
    served.skills = [REVIEW];
    const first = await run(["--once"], { FACTORY_STATE_LIB: "" });
    expect({ code: first.code, err: first.err }).toEqual({ code: 0, err: "" });
    expect(credState()).toBe("CONNECTED");
    const second = await run(["--once"], { FACTORY_STATE_LIB: "" });
    expect(second).toEqual({ code: 0, out: "", err: "" });
  });
});
