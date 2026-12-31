import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { ROOT } from "./helpers/repository.ts";
import { HostSpecSchema } from "../packages/orchestrator/src/schema/host.ts";
import { requiredSecrets } from "../packages/orchestrator/src/schema/preflight.ts";
import { runtimeOf } from "../packages/orchestrator/src/runtime/index.ts";

/**
 * NO committed secret of any kind: no ciphertext blob and no plaintext
 * credential, anywhere a host spec, an example, a doc or a workflow lives.
 * Credentials live in the orchestrator's own encrypted store (beside the
 * host's state, in the owner's own Cloudflare account); the repository holds
 * only `secret:NAME` references to them. What is refused is therefore both a
 * `secure:` blob (the retired committed-ciphertext form) and a PLAINTEXT
 * credential: a GitHub token, an API key, a Tailscale key, a 40-hex
 * Cloudflare token — the shapes a paste produces. Every name a host spec
 * references must be written down in the docs, so a name the operator has never
 * heard of cannot be a silent MissingSecretsError at the first `host up`
 * (this repository's own table is tests/no-committed-blobs-hosts.test.ts).
 *
 * Scanned as TEXT, not just as YAML: a token inside a comment or a string
 * literal is still a token someone pasted, and the whole point is that the
 * question "is there a plaintext secret in this file" must never need a
 * parser to answer.
 */

/** Where a PLAINTEXT credential shape is refused. Docs and workflows carry git SHAs (the 40-hex shape) legitimately, so they get the ciphertext check only. */
const SCANNED_DIRS = [".hq", "examples"] as const;
const BLOB_DIRS = [".hq", "examples", "docs", ".github"] as const;

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out.sort();
}

const files = SCANNED_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
const blobFiles = BLOB_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
const rel = (f: string) => path.relative(ROOT, f);

/** Credential SHAPES a paste produces. Each is anchored on a boundary so a `secret:ghp_token`-style NAME cannot trip it. */
const PLAINTEXT_SHAPES: [string, RegExp][] = [
  ["a GitHub token", /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
  ["a fine-grained GitHub token", /\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  [
    "an OpenAI/Stripe/Anthropic-style key",
    /\b(sk|rk|pk)[-_](live|test|ant|proj)?[-_]?[A-Za-z0-9]{16,}\b/,
  ],
  ["a Tailscale key", /\btskey-(auth|api|client)-[A-Za-z0-9]{6,}\b/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ["an AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["a Hetzner-shaped 64-char token", /\b[A-Za-z0-9]{64}\b/],
  // A 40-hex string is a Cloudflare API token or a bare SHA; the ONLY
  // 40-hex value that belongs in these trees is a git SHA in a `uses:`-style
  // pin, and none of these files carries one.
  ["a 40-hex token", /\b[0-9a-f]{40}\b/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

describe("credential text under .hq/ and examples/", () => {
  it("scans at least the generic example (vacuity floor)", () => {
    assert.ok(files.map(rel).includes("examples/.hq/hosts/acme.yml"));
  });

  it("there is no committed stack directory: nothing of the retired state service is kept in the tree", () => {
    assert.equal(fs.existsSync(path.join(ROOT, "pulumi")), false);
  });

  for (const abs of files)
    it(`${rel(abs)} carries no PLAINTEXT credential-shaped value`, () => {
      const text = fs.readFileSync(abs, "utf8");
      for (const [what, shape] of PLAINTEXT_SHAPES)
        assert.deepEqual(
          { what, hit: shape.exec(text)?.[0] ?? null },
          {
            what,
            hit: null,
          },
        );
    });

  for (const abs of blobFiles)
    it(`${rel(abs)} carries no ciphertext blob (a \`secure:\` value: the retired committed form)`, () => {
      const text = fs.readFileSync(abs, "utf8");
      assert.deepEqual(
        text
          .split("\n")
          .filter((l) => /^\s*[\w:.-]+:\s*\{?\s*secure\s*:/.test(l)),
        [],
      );
    });

  it("the shape list is not vacuous: each shape matches its own paste", () => {
    const pastes = [
      "ghp_" + "A".repeat(36),
      "github_pat_" + "B".repeat(60),
      "sk-" + "C".repeat(48),
      "tskey-auth-kAbCdEf1CNTRL-" + "D".repeat(30),
      "xoxb-" + "1234567890-abcdef",
      "AKIA" + "E".repeat(16),
      "G".repeat(64),
      "0".repeat(40),
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    ];
    for (const paste of pastes)
      assert.deepEqual(
        {
          paste,
          matched: PLAINTEXT_SHAPES.some(([, s]) => s.test(paste)),
        },
        { paste, matched: true },
      );
  });
});

describe("every host spec names credentials only as `secret:NAME` references", () => {
  const hostFiles = files.filter(
    (f) =>
      f.startsWith(path.join(ROOT, ".hq", "hosts")) ||
      f.startsWith(path.join(ROOT, "examples", ".hq", "hosts")),
  );
  it("scans the generic example", () => {
    assert.ok(hostFiles.map(rel).includes("examples/.hq/hosts/acme.yml"));
  });
  for (const abs of hostFiles)
    it(`${rel(abs)}`, () => {
      const doc = yaml.parse(fs.readFileSync(abs, "utf8"));
      const walkValues = (v: unknown, at: string): void => {
        if (v && typeof v === "object") {
          for (const [k, child] of Object.entries(v as Record<string, unknown>))
            walkValues(child, `${at}.${k}`);
        } else if (
          typeof v === "string" &&
          /(token|secret|key|password|from)$/i.test(at.split(".").pop() ?? "")
        ) {
          // Any key whose NAME says credential must hold a reference, not a value.
          assert.match(`${at}=${v}`, /=secret:[A-Za-z_][A-Za-z0-9_]*$/);
        }
      };
      walkValues(doc, path.basename(abs));
      // The host's secrets live in the orchestrator's own store beside its state.
      if (abs.startsWith(path.join(ROOT, ".hq", "hosts")))
        assert.deepEqual(doc.secrets, { provider: "orchestrator" });
    });
});

describe("every `secret:NAME` an example host spec references is in the docs", () => {
  it("is named in a page of docs/", () => {
    const docs = walk(path.join(ROOT, "docs"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => fs.readFileSync(f, "utf8"))
      .join("\n");
    const specs = walk(path.join(ROOT, "examples", ".hq", "hosts")).filter(
      (f) => /\.ya?ml$/.test(f),
    );
    assert.ok(specs.length >= 1);
    const missing: string[] = [];
    for (const file of specs) {
      const spec = HostSpecSchema.parse(
        yaml.parse(fs.readFileSync(file, "utf8")),
      );
      // A runtime not built yet refuses the providers (they are asked only of a host the engine can run), so its
      // names are the `secret:NAME` references the file itself holds: the same names, read from the text.
      const names = runtimeOf(spec).built
        ? requiredSecrets(spec).map((s) => s.name)
        : [
            ...fs
              .readFileSync(file, "utf8")
              .matchAll(/secret:([A-Za-z_][A-Za-z0-9_]*)/g),
          ].flatMap((m) => (m[1] ? [m[1]] : []));
      for (const name of names)
        if (!docs.includes(name)) missing.push(`${rel(file)}: ${name}`);
    }
    assert.deepEqual(missing, []);
  });
});
