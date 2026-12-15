import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../../src/cli.js";
import { initRepo } from "../../src/init.js";
import type { SstRunner } from "../../src/infra/driver.js";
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

interface Store {
  stage: Record<string, string>;
  fallback: Record<string, string>;
  /** The values stored. */
  sets: { stored: string; fallback: boolean; input: string }[];
  /** The records of when each was stored (a `Meta…` entry, infra/secret-meta.ts): no value in them. */
  records: { stored: string; fallback: boolean; input: string }[];
}

function fakeStore(initial: Record<string, string> = {}) {
  const store: Store = {
    stage: Object.fromEntries(
      Object.entries(initial).map(([k, v]) => [encodeSecretName(k), v]),
    ),
    fallback: {},
    sets: [],
    records: [],
  };
  const runner: SstRunner = async (args, o) => {
    if (args[0] === "secret" && args[1] === "list") {
      const lines = (m: Record<string, string>) =>
        Object.entries(m).map(([k, v]) => `${k}=${v}`);
      return {
        code: 0,
        stderr: "",
        stdout: [
          "# fallback",
          ...lines(store.fallback),
          "",
          "# app/stage",
          ...lines(store.stage),
        ].join("\n"),
      };
    }
    if (args[0] === "secret" && args[1] === "set") {
      const fb = args.includes("--fallback");
      (args[2]!.startsWith("Meta") ? store.records : store.sets).push({
        stored: args[2]!,
        fallback: fb,
        input: o.input ?? "",
      });
      (fb ? store.fallback : store.stage)[args[2]!] = o.input ?? "";
    }
    return {
      code: 0,
      stderr: "",
      stdout: args[0] === "diff" ? "[]" : "",
    };
  };
  return { store, runner };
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

function harness(dir: string, runner: SstRunner) {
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
    infraRun: runner,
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
    const { store, runner } = fakeStore();
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "check")).toBe(1);
    const t = h.text();
    expect(t).toContain("2 required secrets are not set for shop/staging");
    expect(t).toContain("sessionKey");
    expect(t).toContain("zoneId");
    expect(t).toContain(
      `orchestrator infra secrets set sessionKey --config ${h.cfg} --stage staging`,
    );
    expect(t).toContain(
      `orchestrator infra secrets set zoneId --config ${h.cfg} --stage staging`,
    );
    expect(t).toContain("infra secrets ensure");
    expect(store.sets).toEqual([]);
  });

  it("is quiet and exits 0 when every required name is held (the app-wide fallback counts)", async () => {
    const dir = repo();
    const { store, runner } = fakeStore({ sessionKey: "S3CRET-VALUE-1" });
    store.fallback[encodeSecretName("zoneId")] = "zone-1";
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "check")).toBe(0);
    expect(h.text()).toContain("every required secret is set (2 of 2");
    expect(h.text()).not.toContain("S3CRET-VALUE-1");
  });

  it("an empty stored value is not set", async () => {
    const dir = repo();
    const { runner } = fakeStore({ sessionKey: "", zoneId: "z" });
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "check")).toBe(1);
    expect(h.text()).toContain("1 required secret is not set");
  });

  it("--json prints names only", async () => {
    const dir = repo();
    const { runner } = fakeStore({ zoneId: "VALUE-NOT-PRINTED" });
    const h = harness(dir, runner);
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
    const { runner } = fakeStore();
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "check")).toBe(1);
    expect(h.text()).toContain("declares no secrets");
  });
});

describe("infra secrets ensure", () => {
  it("generates what can be generated, takes the rest from a 0600 values file, prints no value", async () => {
    const dir = repo();
    const { store, runner } = fakeStore();
    const f = valuesFile(dir, "zoneId=ZONE-VALUE-123\n");
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "ensure", "--values-file", f)).toBe(0);
    const t = h.text();
    expect(t).toContain("set      sessionKey (generated)");
    expect(t).toContain("set      zoneId (values file)");
    expect(t).not.toContain("ZONE-VALUE-123");
    const generated = store.sets.find(
      (s) => s.stored === encodeSecretName("sessionKey"),
    )!;
    expect(generated.input).toMatch(/^[0-9a-f]{64}$/);
    expect(t).not.toContain(generated.input);
    expect(
      store.sets.find((s) => s.stored === encodeSecretName("zoneId"))!.input,
    ).toBe("ZONE-VALUE-123");
    // the value travels on stdin, never as an argument
    expect(store.sets.every((s) => s.stored.startsWith("S"))).toBe(true);
  });

  it("is idempotent: a name already set is kept, never rotated", async () => {
    const dir = repo();
    const { store, runner } = fakeStore({ sessionKey: "KEEP-ME" });
    const f = valuesFile(dir, "zoneId=z-1\nsessionKey=OTHER\n");
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "ensure", "--values-file", f)).toBe(0);
    expect(h.text()).toContain("kept     sessionKey (already set)");
    expect(store.stage[encodeSecretName("sessionKey")]).toBe("KEEP-ME");
    const again = harness(dir, runner);
    const before = store.sets.length;
    expect(await again.verb("secrets", "ensure", "--values-file", f)).toBe(0);
    expect(store.sets.length).toBe(before);
  });

  it("without the values file it sets what it can and exits 1 naming what is still missing, with the set command", async () => {
    const dir = repo();
    const { store, runner } = fakeStore();
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "ensure")).toBe(1);
    expect(store.sets.map((s) => s.stored)).toEqual([
      encodeSecretName("sessionKey"),
    ]);
    expect(h.text()).toContain("1 required secret is not set");
    expect(h.text()).toContain(
      `orchestrator infra secrets set zoneId --config ${h.cfg}`,
    );
  });

  it("refuses a values file others can read and sets nothing", async () => {
    const dir = repo();
    const { store, runner } = fakeStore();
    const f = valuesFile(dir, "zoneId=LEAKY-VALUE\n", 0o644);
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "ensure", "--values-file", f)).toBe(1);
    expect(h.text()).toMatch(/readable by other users/);
    expect(h.text()).not.toContain("LEAKY-VALUE");
    expect(store.sets).toEqual([]);
  });

  it("refuses a name the schema does not declare; --values-file belongs to ensure", async () => {
    const dir = repo();
    const { store, runner } = fakeStore();
    const f = valuesFile(dir, "typo=1\n");
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "ensure", "--values-file", f)).toBe(1);
    expect(h.text()).toContain("`typo` is not declared");
    expect(store.sets).toEqual([]);
    const c = harness(dir, runner);
    expect(await c.verb("secrets", "check", "--values-file", f)).toBe(2);
  });

  it("--all-stages stores as the app-wide fallback and looks only at it", async () => {
    const dir = repo();
    const { store, runner } = fakeStore({ sessionKey: "stage-own" });
    const f = valuesFile(dir, "zoneId=z\n");
    const h = harness(dir, runner);
    expect(
      await h.verb("secrets", "ensure", "--all-stages", "--values-file", f),
    ).toBe(0);
    expect(store.sets.every((s) => s.fallback)).toBe(true);
    expect(store.sets.map((s) => s.stored).sort()).toEqual(
      [encodeSecretName("sessionKey"), encodeSecretName("zoneId")].sort(),
    );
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
    const { store, runner } = fakeStore();
    const h = harness(dir, runner);
    expect(await h.verb("secrets", "ensure")).toBe(0);
    expect(h.text()).toContain("skipped  opt");
    expect(store.sets).toHaveLength(1);
    expect(store.sets[0]!.input).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("the preflight of infra diff and infra deploy", () => {
  it("fails naming every missing secret at once, with the exact set lines, before anything is planned", async () => {
    const dir = repo();
    const calls: string[] = [];
    const { runner } = fakeStore();
    const spy: SstRunner = async (args, o) => {
      calls.push(args[0]!);
      return runner(args, o);
    };
    for (const verb of ["diff", "deploy"]) {
      const h = harness(dir, spy);
      expect(await h.verb(verb)).toBe(1);
      expect(h.text()).toContain("2 required secrets are not set");
      expect(h.text()).toContain(
        `orchestrator infra secrets set sessionKey --config ${h.cfg} --stage staging`,
      );
      expect(h.text()).toContain(
        `orchestrator infra secrets set zoneId --config ${h.cfg} --stage staging`,
      );
    }
    expect(calls).not.toContain("diff");
    expect(calls).not.toContain("deploy");
  });

  it("lets the diff through once the names are held", async () => {
    const dir = repo();
    const { runner } = fakeStore({ sessionKey: "a", zoneId: "b" });
    const h = harness(dir, runner);
    expect(await h.verb("diff")).toBe(0);
    expect(h.text()).toContain("shop/staging: 0 step(s), policy ok");
  });

  it("names the properties an update changes, so a reviewer can read it", async () => {
    const dir = repo();
    const { runner: base } = fakeStore({ sessionKey: "a", zoneId: "b" });
    const urn =
      "urn:pulumi:staging::shop::cloudflare:index/workersScript:WorkersScript::marketplace-script";
    const runner: SstRunner = async (args, o) =>
      args[0] === "diff"
        ? {
            code: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                op: "update",
                type: "cloudflare:index/workersScript:WorkersScript",
                urn,
                diffs: ["bindings", "compatibilityDate"],
              },
            ]),
          }
        : base(args, o);
    const h = harness(dir, runner);
    expect(await h.verb("diff")).toBe(0);
    expect(h.text()).toContain(
      "update cloudflare:index/workersScript:WorkersScript marketplace-script (bindings, compatibilityDate)",
    );
    expect(h.text()).toContain("shop/staging: 1 step(s), policy ok");
  });

  it("does nothing for a repository whose secrets block is empty", async () => {
    const dir = repo("static-site");
    const { runner } = fakeStore();
    expect(await harness(dir, runner).verb("diff")).toBe(0);
  });
});
