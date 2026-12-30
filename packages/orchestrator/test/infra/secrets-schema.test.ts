import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../../src/cli.js";
import { initRepo } from "../../src/init.js";
import type { InfraIo } from "../../src/infra/driver.js";
import { fakeSecretStore, previewed } from "../helpers/fake-infra.js";
import { encodeSecretName } from "../../src/infra/names.js";
import {
  GENERATORS,
  checkSecrets,
  readValuesFile,
  type SecretsSchema,
} from "../../src/infra/secrets-schema.js";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-"));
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
      ORCHESTRATOR_WORKDIR: fs.mkdtempSync(path.join(os.tmpdir(), "wd-")),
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
    expect(r.present).toEqual(["a"]);
    expect(r.missing.map((m) => m.name)).toEqual(["c"]);
    expect(r.optionalMissing.map((m) => m.name)).toEqual(["b"]);
  });

  it("mints each generator's values on the runner, and they differ", () => {
    for (const g of Object.values(GENERATORS)) expect(g()).not.toBe(g());
    expect(GENERATORS["random-hex-32"]()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the values file", () => {
  const declared = new Set(["a", "b"]);

  it("reads NAME=value lines, comments and blanks aside", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-"));
    const f = valuesFile(dir, "# note\n\na=1\n b = x=y \n");
    expect(readValuesFile(f, declared)).toEqual({
      values: { a: "1", b: "x=y" },
      errors: [],
    });
  });

  it("refuses a file group or world can read, before reading any of it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-"));
    for (const mode of [0o640, 0o604, 0o644, 0o666]) {
      const f = valuesFile(dir, "a=TOP-SECRET-VALUE\n", mode);
      const r = readValuesFile(f, declared);
      expect(r.values).toEqual({});
      expect(r.errors.join("\n")).toMatch(/readable by other users/);
      expect(r.errors.join("\n")).not.toContain("TOP-SECRET-VALUE");
    }
  });

  it("refuses a link, a missing file, an undeclared or repeated name, an empty value — naming the line, never the value", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-"));
    const real = valuesFile(dir, "a=SECRET-ONE\n");
    const link = path.join(dir, "link.env");
    fs.symlinkSync(real, link);
    expect(readValuesFile(link, declared).errors[0]).toMatch(/not a regular/);
    expect(readValuesFile(path.join(dir, "nope"), declared).errors[0]).toMatch(
      /does not exist/,
    );
    const bad = valuesFile(
      dir,
      "zzz=SECRET-TWO\na=SECRET-THREE\na=SECRET-FOUR\nb=\nnot a line\n",
    );
    const r = readValuesFile(bad, declared);
    const text = r.errors.join("\n");
    expect(text).toMatch(/:1: `zzz` is not declared/);
    expect(text).toMatch(/:3: `a` appears twice/);
    expect(text).toMatch(/:4: `b` has an empty value/);
    expect(text).toMatch(/:5: expected NAME=value/);
    expect(text).not.toMatch(/SECRET-/);
  });
});

describe("infra secrets check", () => {
  it("lists the required names the stage lacks, all at once, with the exact commands; exit 1", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const h = harness(dir, io);
    expect(await h.verb("secrets", "check")).toBe(1);
    const t = h.text();
    expect(t).toContain("2 required secrets are not set for shop/staging");
    expect(t).toContain("sessionKey");
    expect(t).toContain("zoneId");
    expect(t).toContain(
      `hq infra secrets set sessionKey --config ${h.cfg} --stage staging`,
    );
    expect(t).toContain(
      `hq infra secrets set zoneId --config ${h.cfg} --stage staging`,
    );
    expect(t).toContain("infra secrets ensure");
    expect(store.sets).toEqual([]);
  });

  it("is quiet and exits 0 when every required name is held (the app-wide fallback counts)", async () => {
    const dir = repo();
    const { store, io } = fakeStore({ sessionKey: "S3CRET-VALUE-1" });
    store.fallback[encodeSecretName("zoneId")] = "zone-1";
    const h = harness(dir, io);
    expect(await h.verb("secrets", "check")).toBe(0);
    expect(h.text()).toContain("every required secret is set (2 of 2");
    expect(h.text()).not.toContain("S3CRET-VALUE-1");
  });

  it("an empty stored value is not set", async () => {
    const dir = repo();
    const { io } = fakeStore({ sessionKey: "", zoneId: "z" });
    const h = harness(dir, io);
    expect(await h.verb("secrets", "check")).toBe(1);
    expect(h.text()).toContain("1 required secret is not set");
  });

  it("--json prints names only", async () => {
    const dir = repo();
    const { io } = fakeStore({ zoneId: "VALUE-NOT-PRINTED" });
    const h = harness(dir, io);
    expect(await h.verb("secrets", "check", "--json")).toBe(1);
    const j = JSON.parse(h.out.filter((l) => l.startsWith("{"))[0]!) as {
      ok: boolean;
      missing: string[];
      present: string[];
    };
    expect(j).toMatchObject({
      ok: false,
      missing: ["sessionKey"],
      present: ["zoneId"],
    });
    expect(h.text()).not.toContain("VALUE-NOT-PRINTED");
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
    expect(await h.verb("secrets", "check")).toBe(1);
    expect(h.text()).toContain("declares no secrets");
  });
});

describe("infra secrets ensure", () => {
  it("generates what can be generated, takes the rest from a 0600 values file, prints no value", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const f = valuesFile(dir, "zoneId=ZONE-VALUE-123\n");
    const h = harness(dir, io);
    expect(await h.verb("secrets", "ensure", "--values-file", f)).toBe(0);
    const t = h.text();
    expect(t).toContain("set      sessionKey (generated)");
    expect(t).toContain("set      zoneId (values file)");
    expect(t).not.toContain("ZONE-VALUE-123");
    const generated = store.sets.find((s) => s.name === "sessionKey")!;
    expect(generated.value).toMatch(/^[0-9a-f]{64}$/);
    expect(t).not.toContain(generated.value);
    expect(store.sets.find((s) => s.name === "zoneId")!.value).toBe(
      "ZONE-VALUE-123",
    );
    // the value travels on stdin, never as an argument
  });

  it("is idempotent: a name already set is kept, never rotated", async () => {
    const dir = repo();
    const { store, io } = fakeStore({ sessionKey: "KEEP-ME" });
    const f = valuesFile(dir, "zoneId=z-1\nsessionKey=OTHER\n");
    const h = harness(dir, io);
    expect(await h.verb("secrets", "ensure", "--values-file", f)).toBe(0);
    expect(h.text()).toContain("kept     sessionKey (already set)");
    expect(store.own.sessionKey).toBe("KEEP-ME");
    const again = harness(dir, io);
    const before = store.sets.length;
    expect(await again.verb("secrets", "ensure", "--values-file", f)).toBe(0);
    expect(store.sets.length).toBe(before);
  });

  it("without the values file it sets what it can and exits 1 naming what is still missing, with the set command", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const h = harness(dir, io);
    expect(await h.verb("secrets", "ensure")).toBe(1);
    expect(store.sets.map((s) => s.name)).toEqual(["sessionKey"]);
    expect(h.text()).toContain("1 required secret is not set");
    expect(h.text()).toContain(`hq infra secrets set zoneId --config ${h.cfg}`);
  });

  it("refuses a values file others can read and sets nothing", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const f = valuesFile(dir, "zoneId=LEAKY-VALUE\n", 0o644);
    const h = harness(dir, io);
    expect(await h.verb("secrets", "ensure", "--values-file", f)).toBe(1);
    expect(h.text()).toMatch(/readable by other users/);
    expect(h.text()).not.toContain("LEAKY-VALUE");
    expect(store.sets).toEqual([]);
  });

  it("refuses a name the schema does not declare; --values-file belongs to ensure", async () => {
    const dir = repo();
    const { store, io } = fakeStore();
    const f = valuesFile(dir, "typo=1\n");
    const h = harness(dir, io);
    expect(await h.verb("secrets", "ensure", "--values-file", f)).toBe(1);
    expect(h.text()).toContain("`typo` is not declared");
    expect(store.sets).toEqual([]);
    const c = harness(dir, io);
    expect(await c.verb("secrets", "check", "--values-file", f)).toBe(2);
  });

  it("--all-stages stores as the app-wide fallback and looks only at it", async () => {
    const dir = repo();
    const { store, io } = fakeStore({ sessionKey: "stage-own" });
    const f = valuesFile(dir, "zoneId=z\n");
    const h = harness(dir, io);
    expect(
      await h.verb("secrets", "ensure", "--all-stages", "--values-file", f),
    ).toBe(0);
    expect(store.sets.every((s) => s.stage === "_fallback")).toBe(true);
    expect(store.sets.map((s) => s.name).sort()).toEqual([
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
    expect(await h.verb("secrets", "ensure")).toBe(0);
    expect(h.text()).toContain("skipped  opt");
    expect(store.sets).toHaveLength(1);
    expect(store.sets[0]!.value).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("the preflight of infra diff and infra deploy", () => {
  it("fails naming every missing secret at once, with the exact set lines, before anything is planned", async () => {
    const dir = repo();
    const { io, calls } = fakeStore();
    for (const verb of ["diff", "deploy"]) {
      const h = harness(dir, io);
      expect(await h.verb(verb)).toBe(1);
      expect(h.text()).toContain("2 required secrets are not set");
      expect(h.text()).toContain(
        `hq infra secrets set sessionKey --config ${h.cfg} --stage staging`,
      );
      expect(h.text()).toContain(
        `hq infra secrets set zoneId --config ${h.cfg} --stage staging`,
      );
    }
    expect(calls).toEqual([]);
  });

  it("lets the diff through once the names are held", async () => {
    const dir = repo();
    const { io } = fakeStore({ sessionKey: "a", zoneId: "b" });
    const h = harness(dir, io);
    expect(await h.verb("diff")).toBe(0);
    expect(h.text()).toContain("shop/staging: 0 step(s), policy ok");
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
    expect(await h.verb("diff")).toBe(0);
    expect(h.text()).toContain(
      "update cloudflare:index/workersScript:WorkersScript marketplace-script (bindings, compatibilityDate)",
    );
    expect(h.text()).toContain("shop/staging: 1 step(s), policy ok");
  });

  it("does nothing for a repository whose secrets block is empty", async () => {
    const dir = repo("static-site");
    const { io } = fakeStore();
    expect(await harness(dir, io).verb("diff")).toBe(0);
  });
});
