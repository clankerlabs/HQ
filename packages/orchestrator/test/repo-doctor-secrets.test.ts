import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { applyStrict, renderDoctor } from "../src/doctor.js";
import { initRepo } from "../src/init.js";
import { repoDoctor } from "../src/repo-doctor.js";

/**
 * `orchestrator doctor --dir` and the declared secrets: what the environments
 * read with a literal `ctx.secret("X")` against `.orchestrator/secrets.schema.json`
 * (read and not declared, read with ctx.secret but declared optional, declared
 * and read nowhere), and `--strict`, which makes a warning a failure.
 */
const SHA = "a".repeat(40);
const ACCOUNT = "1234567890abcdef1234567890abcdef";

function scaffold(profile = "worker"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rds-"));
  const r = initRepo({
    dir,
    name: "shop",
    zone: "acme.dev",
    account: ACCOUNT,
    ref: SHA,
    profile,
  });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return dir;
}

const edit = (dir: string, rel: string, f: (t: string) => string) =>
  fs.writeFileSync(
    path.join(dir, rel),
    f(fs.readFileSync(path.join(dir, rel), "utf8")),
  );

const warnings = async (dir: string) =>
  (await repoDoctor({ dir, env: {} })).findings.filter((f) => f.level !== "ok");

describe("doctor: the declared secrets", () => {
  it("a scaffold agrees: one ok line, no warning", async () => {
    for (const profile of ["static-site", "worker", "site-and-worker"]) {
      const dir = scaffold(profile);
      const r = await repoDoctor({ dir, env: {} });
      expect(r.findings.filter((f) => f.level !== "ok")).toEqual([]);
      expect(r.findings.filter((f) => f.area === "secrets")).toHaveLength(1);
    }
  });

  it("warns on a secret the config reads and the block does not declare, naming the config", async () => {
    const dir = scaffold();
    edit(dir, "orchestrator.config.ts", (t) =>
      t.replace(
        "vars: { APP_ENV: ctx.stage },",
        'vars: { APP_ENV: ctx.stage, TOKEN: ctx.secret("apiToken") },',
      ),
    );
    const w = await warnings(dir);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ area: "secrets", level: "warn" });
    expect(w[0]!.message).toContain("`apiToken`");
    expect(w[0]!.files).toEqual([
      "orchestrator.config.ts",
      "orchestrator.config.ts",
    ]);
  });

  it("warns when ctx.secret reads what the block marks required: false", async () => {
    const dir = scaffold();
    edit(dir, "orchestrator.config.ts", (t) =>
      t
        .replace(
          '      generate: "random-hex-32",\n',
          '      generate: "random-hex-32",\n',
        )
        .replace("    zoneId: {", "    zoneId: {\n      required: false,"),
    );
    const w = await warnings(dir);
    expect(w.map((f) => f.message).join("\n")).toMatch(
      /reads `zoneId` with ctx.secret.*required: false/,
    );
  });

  it("warns on a declared secret nothing reads, unless a workflow or script fetches it", async () => {
    const dir = scaffold();
    edit(dir, "orchestrator.config.ts", (t) =>
      t.replace(
        "  secrets: {",
        "  secrets: {\n    stale: { required: false },",
      ),
    );
    let w = await warnings(dir);
    expect(w).toHaveLength(1);
    expect(w[0]!.message).toContain("declares `stale`");
    fs.mkdirSync(path.join(dir, "scripts"));
    fs.writeFileSync(
      path.join(dir, "scripts", "deploy.sh"),
      "orchestrator infra secrets get stale --out /tmp/x --config c --stage s\n",
    );
    w = await warnings(dir);
    expect(w).toEqual([]);
  });

  it("does not judge unused names when the config reads a name it computes", async () => {
    const dir = scaffold();
    edit(dir, "orchestrator.config.ts", (t) =>
      t
        .replace(
          "run(ctx) {",
          'run(ctx) {\n    const pick = (n: string) => ctx.secret(n);\n    pick("x");',
        )
        .replace(
          "  secrets: {",
          "  secrets: {\n    extra: { required: false },",
        ),
    );
    expect(await warnings(dir)).toEqual([]);
  });

  it("ignores a name in a comment, and a secret read with the optional form is fine", async () => {
    const dir = scaffold();
    edit(dir, "orchestrator.config.ts", (t) =>
      t.replace(
        "run(ctx) {",
        '// ctx.secret("commented")\n  run(ctx) {\n    ctx.optionalSecret("zoneId");',
      ),
    );
    expect(await warnings(dir)).toEqual([]);
  });

  it("warns once when secrets are read and the config has no block; says nothing when none are", async () => {
    const dir = scaffold();
    edit(dir, "orchestrator.config.ts", (t) =>
      t.replace(
        / {2}\/\/ The stored values this file reads[^\n]*\n {2}secrets: \{[\s\S]*?\n {2}\},\n/,
        "",
      ),
    );
    const w = await warnings(dir);
    expect(w).toHaveLength(1);
    expect(w[0]!.message).toContain("sessionKey, zoneId");
    expect(w[0]!.message).toContain("no `secrets` block");
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "rds-"));
    initRepo({
      dir: bare,
      name: "shop",
      account: ACCOUNT,
      zone: "acme.dev",
      ref: SHA,
    });
    expect(
      (await repoDoctor({ dir: bare, env: {} })).findings.filter(
        (f) => f.area === "secrets",
      ),
    ).toEqual([]);
  });
});

describe("doctor --strict", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    const i: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env: {} };
    return { i, out, err };
  };

  it("applyStrict turns a warning into a failure, and leaves a clean report alone", () => {
    const clean = { findings: [], ok: true };
    expect(applyStrict(clean, true).ok).toBe(true);
    const warn = {
      findings: [
        { area: "repo" as const, level: "warn" as const, message: "w" },
      ],
      ok: true,
    };
    expect(applyStrict(warn, false)).toBe(warn);
    const strict = applyStrict(warn, true);
    expect(strict.ok).toBe(false);
    expect(renderDoctor(strict)).toContain("--strict, 1 warning(s)");
  });

  it("over the CLI: exit 0 with a warning, exit 1 under --strict, 0 again when clean", async () => {
    const dir = scaffold();
    edit(dir, "orchestrator.config.ts", (t) =>
      t.replace(
        / {2}\/\/ The stored values this file reads[^\n]*\n {2}secrets: \{[\s\S]*?\n {2}\},\n/,
        "",
      ),
    );
    let h = io();
    expect(await run(["doctor", "--dir", dir], h.i)).toBe(0);
    h = io();
    expect(await run(["doctor", "--dir", dir, "--strict"], h.i)).toBe(1);
    expect(h.out.join("\n")).toContain("--strict");
    const clean = scaffold();
    h = io();
    expect(await run(["doctor", "--dir", clean, "--strict"], h.i)).toBe(0);
    h = io();
    expect(
      await run(["doctor", "--dir", clean, "--strict", "--json"], h.i),
    ).toBe(0);
    expect(JSON.parse(h.out.join("\n"))).toMatchObject({
      ok: true,
      strict: { warnings: 0 },
    });
  });

  it("skew is exit 1 with or without --strict", async () => {
    const dir = scaffold();
    fs.writeFileSync(
      path.join(dir, "orchestrator.config.ts"),
      "export default {",
    );
    for (const argv of [
      ["doctor", "--dir", dir],
      ["doctor", "--dir", dir, "--strict"],
    ]) {
      const h = io();
      expect(await run(argv, h.i)).toBe(1);
    }
  });
});
