import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * `.github/scripts/read-orchestrator-secret.mjs` EXECUTED. It is the one
 * bootstrap read a workflow makes before the engine is on the runner: it opens
 * the orchestrator's state bucket with nothing but REPLICATOR_STATE_TOKEN and
 * hands back stored values. Because a log command masks only ONE line, a
 * multi-line value (the GitHub App's private key) must be masked line by line;
 * and because the value is later an input of a `uses:` step, nothing but a
 * `::add-mask::` line may ever carry it.
 *
 * The Cloudflare API is faked by a preloaded `fetch` that serves a real
 * AES-256-GCM-sealed, gzipped store object and a passphrase object, laid out
 * the way the engine writes them (`secret/<app>/<stage>`,
 * `passphrase/<app>/<stage>`; names stored as `S` + the name, `Q` escapes).
 */

const SCRIPT = path.resolve(
  import.meta.dirname,
  "..",
  ".github",
  "scripts",
  "read-orchestrator-secret.mjs",
);
const APP = "example-host";
const STAGE = "dev-host";
const TOKEN = "state-token-value";
const ACCOUNT = "acct123";
const PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEowIBAAKCAQEAlinetwoofthekeyAAAA",
  "lineThreeOfTheKeyBBBBBBBBBBBBBBBBBB",
  "-----END RSA PRIVATE KEY-----",
].join("\n");
const PAT = "ghp_thisIsAFakeTokenForTheTest0123456789";
const LOOKS_WRAPPED = "b64:not-really-base64-but-a-real-value";

/** The engine's codec (packages/orchestrator/src/infra/names.ts), restated. */
function stored(name: string): string {
  let out = "S";
  for (const ch of name) {
    if (ch === "Q") out += "QQ";
    else if (/[A-Za-z0-9]/.test(ch)) out += ch;
    else out += `Q${ch.codePointAt(0)!.toString(16).padStart(2, "0")}`;
  }
  return out;
}

function sealedStore(values: Record<string, string>, key: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(values), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

let dir: string;

before(() => {
  dir = tempDir("read-secret-");
  const key = randomBytes(32);
  const fbKey = randomBytes(32);
  // As the engine stores them (infra/secrets.ts wrapValue): a value holding a
  // newline, or one that merely starts with `b64:`, as `b64:<base64>`.
  const wrap = (v: string) =>
    `b64:${Buffer.from(v, "utf8").toString("base64")}`;
  const values = {
    [stored("githubPat")]: PAT,
    [stored("gatewayAppId")]: "12345",
    [stored("gatewayAppPrivateKey")]: wrap(PEM),
    [stored("REDIS_URL")]: "redis://example",
    [stored("LOOKS_WRAPPED")]: wrap(LOOKS_WRAPPED),
  };
  // The passphrase is the key, base64.
  const files: Record<string, Buffer> = {
    [`passphrase/${APP}/${STAGE}`]: Buffer.from(key.toString("base64"), "utf8"),
    [`secret/${APP}/${STAGE}`]: sealedStore(values, key),
    // An app with app-wide fallback values (`secrets set --all-stages`, kept
    // by the engine as stage `_fallback`, under its own key).
    [`passphrase/app-fb/_fallback`]: Buffer.from(
      fbKey.toString("base64"),
      "utf8",
    ),
    [`secret/app-fb/_fallback`]: sealedStore(
      { [stored("shared")]: "from-fallback", [stored("both")]: "loses" },
      fbKey,
    ),
    [`passphrase/app-fb/prod`]: Buffer.from(key.toString("base64"), "utf8"),
    [`secret/app-fb/prod`]: sealedStore(
      { [stored("both")]: "from-stage" },
      key,
    ),
  };
  const preload = `
const files = ${JSON.stringify(
    Object.fromEntries(
      Object.entries(files).map(([k, v]) => [k, v.toString("base64")]),
    ),
  )};
globalThis.fetch = async (url, init) => {
  const auth = (init && init.headers && init.headers.authorization) || "";
  if (auth !== "Bearer ${TOKEN}") return new Response("nope", { status: 403 });
  const marker = "/accounts/${ACCOUNT}/r2/buckets/hq-state/objects/";
  const at = String(url).indexOf(marker);
  if (at < 0) return new Response("wrong url", { status: 404 });
  const file = files[String(url).slice(at + marker.length)];
  if (!file) return new Response("missing", { status: 404 });
  return new Response(Buffer.from(file, "base64"), { status: 200 });
};
`;
  fs.writeFileSync(path.join(dir, "fake-cloudflare.mjs"), preload);
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], token: string | undefined = TOKEN) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    NODE_OPTIONS: `--import ${pathToFileURL(path.join(dir, "fake-cloudflare.mjs")).href}`,
    ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
  };
  if (token !== undefined) env.REPLICATOR_STATE_TOKEN = token;
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    env,
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Every stdout line that is not a mask command: nothing here may carry a value. */
function unmasked(out: string): string {
  return out
    .split("\n")
    .filter((l) => !l.startsWith("::add-mask::"))
    .join("\n");
}

describe("read-orchestrator-secret.mjs", () => {
  it("is plain ES-module syntax with no dependency", () => {
    const r = spawnSync(process.execPath, ["--check", SCRIPT], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    const imports = fs
      .readFileSync(SCRIPT, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("import "));
    assert.equal(
      imports.every((l) => /from "node:/.test(l)),
      true,
    );
  });

  it("reads a stored value into a 0600 file and masks it before use", () => {
    const out = path.join(dir, "out-one");
    const r = run([APP, STAGE, "githubPat", "--out", out]);
    assert.equal(r.code, 0);
    assert.equal(fs.readFileSync(path.join(out, "githubPat"), "utf8"), PAT);
    assert.equal(fs.statSync(path.join(out, "githubPat")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(out).mode & 0o777, 0o700);
    const lines = r.out.split("\n");
    const mask = lines.indexOf(`::add-mask::${PAT}`);
    const read = lines.findIndex((l) => l.startsWith("read githubPat"));
    assert.ok(mask >= 0);
    assert.ok(read > mask);
    // Names and byte counts only, never the value.
    assert.ok(!unmasked(r.out).includes(PAT));
    assert.ok(unmasked(r.out).includes(`read githubPat (${PAT.length} bytes)`));
  });

  it("reads the app-wide fallback values too, and the stage's own win", () => {
    const out = path.join(dir, "out-fallback");
    const r = run(["app-fb", "prod", "shared,both", "--out", out]);
    assert.equal(r.code, 0);
    assert.equal(
      fs.readFileSync(path.join(out, "shared"), "utf8"),
      "from-fallback",
    );
    assert.equal(fs.readFileSync(path.join(out, "both"), "utf8"), "from-stage");
  });

  it("masks a multi-line value line by line and writes it intact", () => {
    const out = path.join(dir, "out-two");
    const r = run([
      APP,
      STAGE,
      "gatewayAppId,gatewayAppPrivateKey",
      "--out",
      out,
    ]);
    assert.equal(r.code, 0);
    assert.equal(
      fs.readFileSync(path.join(out, "gatewayAppPrivateKey"), "utf8"),
      PEM,
    );
    const masked = r.out
      .split("\n")
      .filter((l) => l.startsWith("::add-mask::"))
      .map((l) => l.slice("::add-mask::".length));
    for (const line of PEM.split("\n")) assert.ok(masked.includes(line));
    assert.ok(masked.includes("12345"));
    // No fragment of the key is printed anywhere but a mask command.
    for (const line of PEM.split("\n"))
      assert.ok(!unmasked(r.out).includes(line));
  });

  it("finds a name that needed escaping (REDIS_URL is stored as SREDISQ5fURL)", () => {
    const out = path.join(dir, "out-three");
    const r = run([APP, STAGE, "REDIS_URL", "--out", out]);
    assert.equal(r.code, 0);
    assert.equal(
      fs.readFileSync(path.join(out, "REDIS_URL"), "utf8"),
      "redis://example",
    );
  });

  it("unwraps `b64:` values the way the engine does, including one that only looks wrapped", () => {
    const out = path.join(dir, "out-wrapped");
    const r = run([APP, STAGE, "LOOKS_WRAPPED", "--out", out]);
    assert.equal(r.code, 0);
    assert.equal(
      fs.readFileSync(path.join(out, "LOOKS_WRAPPED"), "utf8"),
      LOOKS_WRAPPED,
    );
    // The wire form never reaches the log either.
    assert.ok(
      !r.out.includes(Buffer.from(LOOKS_WRAPPED).toString("base64")),
      r.out,
    );
  });

  it("fails on a name that is not stored", () => {
    const out = path.join(dir, "out-four");
    const r = run([APP, STAGE, "releaseAppId", "--out", out]);
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("releaseAppId is not stored for"), r.err);
    assert.equal(fs.existsSync(path.join(out, "releaseAppId")), false);
  });

  it("--optional skips a missing name and still writes the others", () => {
    const out = path.join(dir, "out-five");
    const r = run([
      APP,
      STAGE,
      "releaseAppId,githubPat",
      "--out",
      out,
      "--optional",
    ]);
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("releaseAppId is not stored"), r.out);
    assert.ok(r.out.includes("(optional)"), r.out);
    assert.equal(fs.existsSync(path.join(out, "releaseAppId")), false);
    assert.equal(fs.readFileSync(path.join(out, "githubPat"), "utf8"), PAT);
  });

  it("--list prints the stored NAMES, decoded, and no value", () => {
    const r = run([APP, STAGE, "--list"]);
    assert.equal(r.code, 0);
    assert.ok(r.out.includes(`${APP}/${STAGE} stores 5 value(s):`), r.out);
    for (const name of [
      "LOOKS_WRAPPED",
      "REDIS_URL",
      "gatewayAppId",
      "gatewayAppPrivateKey",
      "githubPat",
    ])
      assert.ok(r.out.includes(`  ${name}`), r.out);
    assert.ok(!r.out.includes("add-mask"), r.out);
    for (const secret of [PAT, "12345", "redis://example", "BEGIN RSA"])
      assert.ok(!r.out.includes(secret), r.out);
  });

  it("refuses without the state token, and on a refused bucket read", () => {
    const missing = run(
      [APP, STAGE, "githubPat", "--out", path.join(dir, "x")],
      "",
    );
    assert.equal(missing.code, 1);
    assert.ok(missing.err.includes("REPLICATOR_STATE_TOKEN"), missing.err);
    const wrong = run(
      [APP, STAGE, "githubPat", "--out", path.join(dir, "y")],
      "not-the-token",
    );
    assert.equal(wrong.code, 1);
    assert.ok(wrong.err.includes("HTTP 403"), wrong.err);
    assert.ok(!(wrong.out + wrong.err).includes(PAT));
  });

  it("refuses a name it cannot spell safely", () => {
    const r = run([APP, STAGE, "bad name;rm", "--out", path.join(dir, "z")]);
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("letters, digits and _ only"), r.err);
  });
});
