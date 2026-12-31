import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { fleetJsonSchemaText } from "../src/schema/json-schema.ts";
import { validateFile } from "../src/validate/validate.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * A key that has never run on real infrastructure is labelled experimental: in the published schema's
 * descriptions and, when a spec uses one, in a plain note of `orchestrator validate` (never a warning, so
 * nothing that counts warnings changes). The list is the README's table.
 */
const EXAMPLES = path.join(REPO_ROOT, "examples", ".hq", "hosts");

let dir: string;
before(() => {
  dir = tempDir("experimental-");
  // A fleet names its host as `./hosts/<name>.yml`, next to the fleet file.
  fs.mkdirSync(path.join(dir, "hosts"));
  for (const f of fs.readdirSync(EXAMPLES))
    fs.copyFileSync(path.join(EXAMPLES, f), path.join(dir, "hosts", f));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function fleetFile(head: string, extraRepo = ""): string {
  const file = path.join(
    dir,
    `clanker-${Math.random().toString(36).slice(2)}.yml`,
  );
  fs.writeFileSync(
    file,
    `version: 1
${head}
pod:
  default: acme/web
repos:
  - url: acme/web
    ref: main
    access: { github: { users: [alice] } }
${extraRepo}`,
  );
  return file;
}

describe("the schema's descriptions", () => {
  const schema = fleetJsonSchemaText();

  it("carry the label on every experimental key and value of the list", () => {
    const text = JSON.parse(schema) as unknown;
    const found: string[] = [];
    const walk = (node: unknown, trail: string[]): void => {
      if (Array.isArray(node)) return node.forEach((n) => walk(n, trail));
      if (node === null || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) {
        if (
          k === "description" &&
          typeof v === "string" &&
          /experimental/i.test(v)
        )
          found.push(trail.join("."));
        else walk(v, k === "properties" ? trail : [...trail, k]);
      }
    };
    walk(text, []);
    const flat = found.join("\n");
    for (const key of [
      "hosts",
      "place",
      "isolated",
      "remote",
      "oidc",
      "backend",
    ])
      assert.match(flat, new RegExp(`(^|[.\\n])${key}($|[.\\n])`));
    // The providers carry it in the description of the provider key.
    for (const text of [
      "`existing` is experimental",
      "`local` is experimental",
      "`caddy-direct` is experimental",
      "`aws-secrets-manager` is experimental",
    ])
      assert.ok(schema.includes(text), schema);
  });

  it("does not label a key that has run live", () => {
    assert.doesNotMatch(schema, /`hetzner` is experimental/);
    assert.doesNotMatch(schema, /`cloudflare-tunnel` is experimental/);
  });
});

describe("orchestrator validate", () => {
  const note = async (file: string) =>
    (await validateFile(file, { offline: true })).notes ?? [];

  it("says nothing about a host spec that uses nothing experimental", async () => {
    const r = await validateFile(fleetFile(`host: ./hosts/acme.yml`), {
      offline: true,
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.notes, []);
  });

  for (const [example, key] of [
    ["ssh.yml", "machine.provider: existing"],
    ["caddy-direct.yml", "ingress.provider: caddy-direct"],
    ["aws-oidc.yml", "secrets.provider: aws-secrets-manager"],
    ["aws-oidc.yml", "state.backend: s3"],
  ] as [string, string][])
    it(`a note when ${example} uses ${key}, and it is not a warning`, async () => {
      const file = fleetFile(`host: ./hosts/${example}`);
      const r = await validateFile(file, { offline: true });
      assert.equal(r.ok, true);
      assert.equal(
        (r.notes ?? []).some((n) => n.includes(key)),
        true,
      );
      assert.equal(
        r.warnings.some((w) => /experimental/.test(w)),
        false,
      );
      for (const n of r.notes ?? [])
        assert.ok(n.includes("docs/known-limits.md"), n);
    });

  it("a note for `hosts` and `place` and one for `pod.isolated`", async () => {
    const acme = "./hosts/acme.yml";
    const several = await note(
      fleetFile(
        `hosts:\n  eu: ${acme}\n  us: ${acme}\nplace:\n  - host: eu\n    users: [alice]\n  - host: us`,
      ),
    );
    assert.equal(
      several.some((n) => n.includes("`hosts` and `place`")),
      true,
    );
    const isolated = await note(
      fleetFile(
        `host: ${acme}`,
        "  - url: acme/lab\n    ref: main\n    access: { github: { users: [alice] } }\n    pod: { isolated: true }\n",
      ),
    );
    assert.equal(
      isolated.some((n) => n.includes("`pod.isolated`")),
      true,
    );
  });
});
