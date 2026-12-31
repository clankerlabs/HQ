import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import { applyStrict, renderDoctor } from "../src/doctor/doctor.ts";
import { initRepo } from "../src/init/init.ts";
import { repoDoctor } from "../src/doctor/repo-doctor.ts";
import { edit } from "./helpers/files.ts";

/**
 * `orchestrator doctor --dir` and the declared secrets: what the environments
 * read with a literal `ctx.secret("X")` against `.orchestrator/secrets.schema.json`
 * (read and not declared, read with ctx.secret but declared optional, declared
 * and read nowhere), and `--strict`, which makes a warning a failure.
 */
const SHA = "a".repeat(40);
const ACCOUNT = "1234567890abcdef1234567890abcdef";

function scaffold(profile = "worker"): string {
  const dir = tempDir("rds-");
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

const warnings = async (dir: string) =>
  (await repoDoctor({ dir, env: {} })).findings.filter((f) => f.level !== "ok");

describe("doctor: the declared secrets", () => {
  it("a scaffold agrees: one ok line, no warning", async () => {
    for (const profile of ["static-site", "worker", "site-and-worker"]) {
      const dir = scaffold(profile);
      const r = await repoDoctor({ dir, env: {} });
      assert.deepEqual(
        r.findings.filter((f) => f.level !== "ok"),
        [],
      );
      assert.equal(r.findings.filter((f) => f.area === "secrets").length, 1);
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
    assert.equal(w.length, 1);
    assertParts(w[0], { area: "secrets", level: "warn" });
    assert.ok(w[0]!.message.includes("`apiToken`"));
    assert.deepEqual(w[0]!.files, [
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
    assert.match(
      w.map((f) => f.message).join("\n"),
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
    assert.equal(w.length, 1);
    assert.ok(w[0]!.message.includes("declares `stale`"));
    fs.mkdirSync(path.join(dir, "scripts"));
    fs.writeFileSync(
      path.join(dir, "scripts", "deploy.sh"),
      "orchestrator infra secrets get stale --out /tmp/x --config c --stage s\n",
    );
    w = await warnings(dir);
    assert.deepEqual(w, []);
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
    assert.deepEqual(await warnings(dir), []);
  });

  it("ignores a name in a comment, and a secret read with the optional form is fine", async () => {
    const dir = scaffold();
    edit(dir, "orchestrator.config.ts", (t) =>
      t.replace(
        "run(ctx) {",
        '// ctx.secret("commented")\n  run(ctx) {\n    ctx.optionalSecret("zoneId");',
      ),
    );
    assert.deepEqual(await warnings(dir), []);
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
    assert.equal(w.length, 1);
    assert.ok(w[0]!.message.includes("sessionKey, zoneId"));
    assert.ok(w[0]!.message.includes("no `secrets` block"));
    const bare = tempDir("rds-");
    initRepo({
      dir: bare,
      name: "shop",
      account: ACCOUNT,
      zone: "acme.dev",
      ref: SHA,
    });
    assert.deepEqual(
      (await repoDoctor({ dir: bare, env: {} })).findings.filter(
        (f) => f.area === "secrets",
      ),
      [],
    );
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
    assert.equal(applyStrict(clean, true).ok, true);
    const warn = {
      findings: [
        { area: "repo" as const, level: "warn" as const, message: "w" },
      ],
      ok: true,
    };
    assert.equal(applyStrict(warn, false), warn);
    const strict = applyStrict(warn, true);
    assert.equal(strict.ok, false);
    assert.ok(renderDoctor(strict).includes("--strict, 1 warning(s)"));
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
    assert.equal(await run(["doctor", "--dir", dir], h.i), 0);
    h = io();
    assert.equal(await run(["doctor", "--dir", dir, "--strict"], h.i), 1);
    assert.ok(h.out.join("\n").includes("--strict"));
    const clean = scaffold();
    h = io();
    assert.equal(await run(["doctor", "--dir", clean, "--strict"], h.i), 0);
    h = io();
    assert.equal(
      await run(["doctor", "--dir", clean, "--strict", "--json"], h.i),
      0,
    );
    assertParts(JSON.parse(h.out.join("\n")), {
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
      assert.equal(await run(argv, h.i), 1);
    }
  });
});
