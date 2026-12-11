import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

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
  __dirname,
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

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "read-secret-"));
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
  // The engine's home gzips what it writes; the passphrase is the key, base64.
  const files: Record<string, Buffer> = {
    [`passphrase/${APP}/${STAGE}`]: gzipSync(
      Buffer.from(key.toString("base64"), "utf8"),
    ),
    [`secret/${APP}/${STAGE}`]: gzipSync(sealedStore(values, key)),
    // An app with app-wide fallback values (`secrets set --all-stages`, kept
    // by the engine as stage `_fallback`, under its own key).
    [`passphrase/app-fb/_fallback`]: gzipSync(
      Buffer.from(fbKey.toString("base64"), "utf8"),
    ),
    [`secret/app-fb/_fallback`]: gzipSync(
      sealedStore(
        { [stored("shared")]: "from-fallback", [stored("both")]: "loses" },
        fbKey,
      ),
    ),
    [`passphrase/app-fb/prod`]: gzipSync(
      Buffer.from(key.toString("base64"), "utf8"),
    ),
    [`secret/app-fb/prod`]: gzipSync(
      sealedStore({ [stored("both")]: "from-stage" }, key),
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
  const marker = "/accounts/${ACCOUNT}/r2/buckets/sst-state/objects/";
  const at = String(url).indexOf(marker);
  if (at < 0) return new Response("wrong url", { status: 404 });
  const file = files[String(url).slice(at + marker.length)];
  if (!file) return new Response("missing", { status: 404 });
  return new Response(Buffer.from(file, "base64"), { status: 200 });
};
`;
  fs.writeFileSync(path.join(dir, "fake-cloudflare.mjs"), preload);
});

afterAll(() => {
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
    expect(r.status).toBe(0);
    const imports = fs
      .readFileSync(SCRIPT, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("import "));
    expect(imports.every((l) => /from "node:/.test(l))).toBe(true);
  });

  it("reads a stored value into a 0600 file and masks it before use", () => {
    const out = path.join(dir, "out-one");
    const r = run([APP, STAGE, "githubPat", "--out", out]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(out, "githubPat"), "utf8")).toBe(PAT);
    expect(fs.statSync(path.join(out, "githubPat")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(out).mode & 0o777).toBe(0o700);
    const lines = r.out.split("\n");
    const mask = lines.indexOf(`::add-mask::${PAT}`);
    const read = lines.findIndex((l) => l.startsWith("read githubPat"));
    expect(mask).toBeGreaterThanOrEqual(0);
    expect(read).toBeGreaterThan(mask);
    // Names and byte counts only, never the value.
    expect(unmasked(r.out)).not.toContain(PAT);
    expect(unmasked(r.out)).toContain(`read githubPat (${PAT.length} bytes)`);
  });

  it("reads the app-wide fallback values too, and the stage's own win", () => {
    const out = path.join(dir, "out-fallback");
    const r = run(["app-fb", "prod", "shared,both", "--out", out]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(out, "shared"), "utf8")).toBe(
      "from-fallback",
    );
    expect(fs.readFileSync(path.join(out, "both"), "utf8")).toBe("from-stage");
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
    expect(r.code).toBe(0);
    expect(
      fs.readFileSync(path.join(out, "gatewayAppPrivateKey"), "utf8"),
    ).toBe(PEM);
    const masked = r.out
      .split("\n")
      .filter((l) => l.startsWith("::add-mask::"))
      .map((l) => l.slice("::add-mask::".length));
    for (const line of PEM.split("\n")) expect(masked).toContain(line);
    expect(masked).toContain("12345");
    // No fragment of the key is printed anywhere but a mask command.
    for (const line of PEM.split("\n"))
      expect(unmasked(r.out)).not.toContain(line);
  });

  it("finds a name that needed escaping (REDIS_URL is stored as SREDISQ5fURL)", () => {
    const out = path.join(dir, "out-three");
    const r = run([APP, STAGE, "REDIS_URL", "--out", out]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(out, "REDIS_URL"), "utf8")).toBe(
      "redis://example",
    );
  });

  it("unwraps `b64:` values the way the engine does, including one that only looks wrapped", () => {
    const out = path.join(dir, "out-wrapped");
    const r = run([APP, STAGE, "LOOKS_WRAPPED", "--out", out]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(out, "LOOKS_WRAPPED"), "utf8")).toBe(
      LOOKS_WRAPPED,
    );
    // The wire form never reaches the log either.
    expect(r.out).not.toContain(Buffer.from(LOOKS_WRAPPED).toString("base64"));
  });

  it("fails on a name that is not stored", () => {
    const out = path.join(dir, "out-four");
    const r = run([APP, STAGE, "releaseAppId", "--out", out]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("releaseAppId is not stored for");
    expect(fs.existsSync(path.join(out, "releaseAppId"))).toBe(false);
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
    expect(r.code).toBe(0);
    expect(r.out).toContain("releaseAppId is not stored");
    expect(r.out).toContain("(optional)");
    expect(fs.existsSync(path.join(out, "releaseAppId"))).toBe(false);
    expect(fs.readFileSync(path.join(out, "githubPat"), "utf8")).toBe(PAT);
  });

  it("--list prints the stored NAMES, decoded, and no value", () => {
    const r = run([APP, STAGE, "--list"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${APP}/${STAGE} stores 5 value(s):`);
    for (const name of [
      "LOOKS_WRAPPED",
      "REDIS_URL",
      "gatewayAppId",
      "gatewayAppPrivateKey",
      "githubPat",
    ])
      expect(r.out).toContain(`  ${name}`);
    expect(r.out).not.toContain("add-mask");
    for (const secret of [PAT, "12345", "redis://example", "BEGIN RSA"])
      expect(r.out).not.toContain(secret);
  });

  it("refuses without the state token, and on a refused bucket read", () => {
    const missing = run(
      [APP, STAGE, "githubPat", "--out", path.join(dir, "x")],
      "",
    );
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("REPLICATOR_STATE_TOKEN");
    const wrong = run(
      [APP, STAGE, "githubPat", "--out", path.join(dir, "y")],
      "not-the-token",
    );
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain("HTTP 403");
    expect(wrong.out + wrong.err).not.toContain(PAT);
  });

  it("refuses a name it cannot spell safely", () => {
    const r = run([APP, STAGE, "bad name;rm", "--out", path.join(dir, "z")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("letters, digits and _ only");
  });
});
