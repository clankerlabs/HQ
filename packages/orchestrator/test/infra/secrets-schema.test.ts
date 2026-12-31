import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../../src/cli.ts";
import { initRepo } from "../../src/init/init.ts";
import type { InfraIo } from "../../src/infra/driver.ts";
import { fakeSecretStore, previewed } from "../helpers/fake-infra.ts";
import { encodeSecretName } from "../../src/infra/names.ts";
import {
  GENERATORS,
  checkSecrets,
  readValuesFile,
  type SecretsSchema,
} from "../../src/infra/secrets-schema.ts";

/**
 * The declared secrets (the `secrets` block of the config): the comparison and the values file,
 * `infra secrets check|ensure` and the preflight of `infra diff|deploy`, all
 * over a fake of the store (no binary, no network). No assertion may need a
 * secret VALUE to be printed: the tests look for the generated and the given
 * values in every line the verbs wrote and fail if they find one.
 */
const ACCOUNT = "1234567890abcdef1234567890abcdef";

/** A store holding these values, and what a test reads of it. */
function fakeStore(
  initial: Record<string, string> = {},
  steps: Parameters<typeof previewed>[0] = [],
) {
  const own = { ...initial };
  const fake = fakeSecretStore(own, {
    answer: (c) => (c.args[0] === "preview" ? previewed(steps) : undefined),
  });
  return {
    store: { own, fallback: fake.fallback, sets: fake.writes },
    calls: fake.calls,
    io: fake.io,
  };
}

function repo(profile: string = "worker"): string {
  const dir = tempDir("secrets-");
  const r = initRepo({
    dir,
    name: "shop",
    zone: "acme.dev",
    account: ACCOUNT,
    ref: "a".repeat(40),
    profile,
  });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return dir;
}

function harness(dir: string, infra: InfraIo) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {
      REPLICATOR_STATE_TOKEN: "token-value",
      ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
      ORCHESTRATOR_WORKDIR: tempDir("wd-"),
    },
    infra,
  };
  const cfg = path.join(dir, "orchestrator.config.ts");
  const verb = (...argv: string[]) =>
    run(["infra", ...argv, "--config", cfg, "--stage", "staging"], io);
  return { out, err, io, verb, cfg, text: () => [...out, ...err].join("\n") };
}

const valuesFile = (dir: string, text: string, mode = 0o600) => {
  const f = path.join(dir, "values.env");
  fs.writeFileSync(f, text, { mode });
  fs.chmodSync(f, mode);
  return f;
};

describe("the declared secrets", () => {
  const schema: SecretsSchema = {
    file: "orchestrator.config.ts (secrets)",
    secrets: [
      {
        name: "a",
        description: "A",
        required: true,
        generate: "random-hex-32",
      },
      { name: "b", required: false },
      { name: "c", required: true },
    ],
  };

  it("compares with the names a stage holds", () => {
    const r = checkSecrets(schema, new Set(["a"]));
    assert.deepEqual(r.present, ["a"]);
    assert.deepEqual(
      r.missing.map((m) => m.name),
      ["c"],
    );
    assert.deepEqual(
      r.optionalMissing.map((m) => m.name),
      ["b"],
    );
  });

  it("mints each generator's values on the runner, and they differ", () => {
    for (const g of Object.values(GENERATORS)) assert.notEqual(g(), g());
    assert.match(GENERATORS["random-hex-32"](), /^[0-9a-f]{64}$/);
  });
});

describe("the values file", () => {
  const declared = new Set(["a", "b"]);

  it("reads NAME=value lines, comments and blanks aside", () => {
    const dir = tempDir("vf-");
    const f = valuesFile(dir, "# note\n\na=1\n b = x=y \n");
    assert.deepEqual(readValuesFile(f, declared), {
      values: { a: "1", b: "x=y" },
      errors: [],
    });
  });

  it("refuses a file group or world can read, before reading any of it", () => {
    const dir = tempDir("vf-");
    for (const mode of [0o640, 0o604, 0o644, 0o666]) {
      const f = valuesFile(dir, "a=TOP-SECRET-VALUE\n", mode);
      const r = readValuesFile(f, declared);
      assert.deepEqual(r.values, {});
      assert.match(r.errors.join("\n"), /readable by other users/);
      assert.ok(!r.errors.join("\n").includes("TOP-SECRET-VALUE"));
    }
  });

  it("refuses a link, a missing file, an undeclared or repeated name, an empty value — naming the line, never the value", () => {
    const dir = tempDir("vf-");
    const real = valuesFile(dir, "a=SECRET-ONE\n");
    const link = path.join(dir, "link.env");
    fs.symlinkSync(real, link);
    assert.match(readValuesFile(link, declared).errors[0]!, /not a regular/);
    assert.match(
      readValuesFile(path.join(dir, "nope"), declared).errors[0]!,
      /does not exist/,
    );
    const bad = valuesFile(
      dir,
      "zzz=SECRET-TWO\na=SECRET-THREE\na=SECRET-FOUR\nb=\nnot a line\n",
    );
    const r = readValuesFile(bad, declared);
    const text = r.errors.join("\n");
    assert.match(text, /:1: `zzz` is not declared/);
    assert.match(text, /:3: `a` appears twice/);
    assert.match(text, /:4: `b` has an empty value/);
    assert.match(text, /:5: expected NAME=value/);
    assert.doesNotMatch(text, /SECRET-/);
  });
});

describe("infra secrets check", () => {
  it("lists the required names the stage lacks, all at once, with the exact commands; exit 1", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "check"), 1);
    const t = h.text();
    assert.ok(t.includes("2 required secrets are not set for shop/staging"), t);
    assert.ok(t.includes("sessionKey"), t);
    assert.ok(t.includes("zoneId"), t);
    assert.ok(
      t.includes(
        `hq infra secrets set sessionKey --config ${h.cfg} --stage staging`,
      ),
      t,
    );
    assert.ok(
      t.includes(
        `hq infra secrets set zoneId --config ${h.cfg} --stage staging`,
      ),
      t,
    );
    assert.ok(t.includes("infra secrets ensure"), t);
    assert.deepEqual(store.sets, []);
  });

  it("is quiet and exits 0 when every required name is held (the app-wide fallback counts)", async () => {
    const dir = repo();
    const { store, io } = fakeStore({ sessionKey: "S3CRET-VALUE-1" });
    store.fallback[encodeSecretName("zoneId")] = "zone-1";
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "check"), 0);
    assert.ok(h.text().includes("every required secret is set (2 of 2"));
    assert.ok(!h.text().includes("S3CRET-VALUE-1"));
  });

  it("an empty stored value is not set", async () => {
    const dir = repo();
    const { io } = fakeStore({ sessionKey: "", zoneId: "z" });
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "check"), 1);
    assert.ok(h.text().includes("1 required secret is not set"));
  });

  it("--json prints names only", async () => {
    const dir = repo();
    const { io } = fakeStore({ zoneId: "VALUE-NOT-PRINTED" });
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "check", "--json"), 1);
    const j = JSON.parse(h.out.filter((l) => l.startsWith("{"))[0]!) as {
      ok: boolean;
      missing: string[];
      present: string[];
    };
    assertParts(j, {
      ok: false,
      missing: ["sessionKey"],
      present: ["zoneId"],
    });
    assert.equal(j.missing.length, 1);
    assert.equal(j.present.length, 1);
    assert.ok(!h.text().includes("VALUE-NOT-PRINTED"));
  });

  it("says so when the config declares no secrets block", async () => {
    const dir = repo();
    const cfg = path.join(dir, "orchestrator.config.ts");
    fs.writeFileSync(
      cfg,
      fs
        .readFileSync(cfg, "utf8")
        .replace(
          / {2}\/\/ The stored values this file reads[^\n]*\n {2}secrets: \{[\s\S]*?\n {2}\},\n/,
          "",
        ),
    );
    const { io } = fakeStore();
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "check"), 1);
    assert.ok(h.text().includes("declares no secrets"));
  });
});

describe("infra secrets ensure", () => {
  it("generates what can be generated, takes the rest from a 0600 values file, prints no value", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const f = valuesFile(dir, "zoneId=ZONE-VALUE-123\n");
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "ensure", "--values-file", f), 0);
    const t = h.text();
    assert.ok(t.includes("set      sessionKey (generated)"), t);
    assert.ok(t.includes("set      zoneId (values file)"), t);
    assert.ok(!t.includes("ZONE-VALUE-123"), t);
    const generated = store.sets.find((s) => s.name === "sessionKey")!;
    assert.match(generated.value, /^[0-9a-f]{64}$/);
    assert.ok(!t.includes(generated.value), t);
    assert.equal(
      store.sets.find((s) => s.name === "zoneId")!.value,
      "ZONE-VALUE-123",
    );
    // the value travels on stdin, never as an argument
  });

  it("is idempotent: a name already set is kept, never rotated", async () => {
    const dir = repo();
    const { store, io } = fakeStore({ sessionKey: "KEEP-ME" });
    const f = valuesFile(dir, "zoneId=z-1\nsessionKey=OTHER\n");
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "ensure", "--values-file", f), 0);
    assert.ok(h.text().includes("kept     sessionKey (already set)"));
    assert.equal(store.own.sessionKey, "KEEP-ME");
    const again = harness(dir, io);
    const before = store.sets.length;
    assert.equal(await again.verb("secrets", "ensure", "--values-file", f), 0);
    assert.equal(store.sets.length, before);
  });

  it("without the values file it sets what it can and exits 1 naming what is still missing, with the set command", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "ensure"), 1);
    assert.deepEqual(
      store.sets.map((s) => s.name),
      ["sessionKey"],
    );
    assert.ok(h.text().includes("1 required secret is not set"));
    assert.ok(
      h.text().includes(`hq infra secrets set zoneId --config ${h.cfg}`),
    );
  });

  it("refuses a values file others can read and sets nothing", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const f = valuesFile(dir, "zoneId=LEAKY-VALUE\n", 0o644);
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "ensure", "--values-file", f), 1);
    assert.match(h.text(), /readable by other users/);
    assert.ok(!h.text().includes("LEAKY-VALUE"));
    assert.deepEqual(store.sets, []);
  });

  it("refuses a name the schema does not declare; --values-file belongs to ensure", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const f = valuesFile(dir, "typo=1\n");
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "ensure", "--values-file", f), 1);
    assert.ok(h.text().includes("`typo` is not declared"));
    assert.deepEqual(store.sets, []);
    const c = harness(dir, io);
    assert.equal(await c.verb("secrets", "check", "--values-file", f), 2);
  });

  it("--all-stages stores as the app-wide fallback and looks only at it", async () => {
    const dir = repo();
    const { store, io } = fakeStore({ sessionKey: "stage-own" });
    const f = valuesFile(dir, "zoneId=z\n");
    const h = harness(dir, io);
    assert.equal(
      await h.verb("secrets", "ensure", "--all-stages", "--values-file", f),
      0,
    );
    assert.equal(
      store.sets.every((s) => s.stage === "_fallback"),
      true,
    );
    assert.deepEqual(store.sets.map((s) => s.name).sort(), [
      "sessionKey",
      "zoneId",
    ]);
  });

  it("leaves an optional name without a source unset", async () => {
    const dir = repo();
    const cfg = path.join(dir, "orchestrator.config.ts");
    fs.writeFileSync(
      cfg,
      fs
        .readFileSync(cfg, "utf8")
        .replace(
          / {2}secrets: \{[\s\S]*?\n {2}\},\n/,
          '  secrets: { opt: { required: false }, gen: { generate: "uuid" } },\n',
        )
        // the run() reads what the block declares, so the stage still builds
        .replace('ctx.secret("sessionKey")', 'ctx.secret("gen")')
        .replace('ctx.secret("zoneId")', 'ctx.secret("gen")'),
    );
    const { store, io } = fakeStore();
    const h = harness(dir, io);
    assert.equal(await h.verb("secrets", "ensure"), 0);
    assert.ok(h.text().includes("skipped  opt"));
    assert.equal(store.sets.length, 1);
    assert.match(store.sets[0]!.value, /^[0-9a-f-]{36}$/);
  });
});

describe("the preflight of infra diff and infra deploy", () => {
  it("fails naming every missing secret at once, with the exact set lines, before anything is planned", async () => {
    const dir = repo();
    const { io, calls } = fakeStore();
    for (const verb of ["diff", "deploy"]) {
      const h = harness(dir, io);
      assert.equal(await h.verb(verb), 1);
      assert.ok(h.text().includes("2 required secrets are not set"));
      assert.ok(
        h
          .text()
          .includes(
            `hq infra secrets set sessionKey --config ${h.cfg} --stage staging`,
          ),
      );
      assert.ok(
        h
          .text()
          .includes(
            `hq infra secrets set zoneId --config ${h.cfg} --stage staging`,
          ),
      );
    }
    assert.deepEqual(calls, []);
  });

  it("lets the diff through once the names are held", async () => {
    const dir = repo();
    const { io } = fakeStore({ sessionKey: "a", zoneId: "b" });
    const h = harness(dir, io);
    assert.equal(await h.verb("diff"), 0);
    assert.ok(h.text().includes("shop/staging: 0 step(s), policy ok"));
  });

  it("names the properties an update changes, so a reviewer can read it", async () => {
    const dir = repo();
    const urn =
      "urn:pulumi:staging::shop::cloudflare:index/workersScript:WorkersScript::marketplace-script";
    const { io } = fakeStore({ sessionKey: "a", zoneId: "b" }, [
      {
        op: "update",
        type: "cloudflare:index/workersScript:WorkersScript",
        urn,
        diffs: ["bindings", "compatibilityDate"],
      },
    ]);
    const h = harness(dir, io);
    assert.equal(await h.verb("diff"), 0);
    assert.ok(
      h
        .text()
        .includes(
          "update cloudflare:index/workersScript:WorkersScript marketplace-script (bindings, compatibilityDate)",
        ),
    );
    assert.ok(h.text().includes("shop/staging: 1 step(s), policy ok"));
  });

  it("does nothing for a repository whose secrets block is empty", async () => {
    const dir = repo("static-site");
    const { io } = fakeStore();
    assert.equal(await harness(dir, io).verb("diff"), 0);
  });
});
