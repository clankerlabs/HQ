// What may leave a pod in a diff or a log line (src/board/diff-safety.ts): secret paths are withheld,
// credential-shaped text is redacted.
import test from "node:test";
import assert from "node:assert/strict";
import {
  isSecretPath,
  redactCredentials,
  redactText,
  settledText,
} from "../src/board/diff-safety.ts";

test("a path that looks like a secret is withheld, wherever it is; an ordinary file is not", () => {
  for (const p of [
    ".env",
    ".env.local",
    "api/.env.production",
    ".npmrc",
    ".netrc",
    ".pgpass",
    "home/.ssh/id_ed25519",
    "id_rsa.pub",
    "certs/server.pem",
    "tls.key",
    "store.p12",
    "app.keystore",
    "aws-credentials.json",
    "config/credentials",
    "secrets.yml",
    "app/secret.json",
  ]) {
    assert.equal(isSecretPath(p), true, p);
  }
  for (const p of [
    "README.md",
    "src/app.js",
    "envelope.js",
    "docs/environment.md",
    "keys.md",
    "src/env.ts",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isSecretPath(p), false, String(p));
  }
});

test("credential-shaped text is redacted and the rest is kept", () => {
  assert.equal(
    redactText("Authorization: Bearer abc.def-123"),
    "Authorization: Bearer [redacted]",
  );
  assert.equal(
    redactText("token ghp_abcdefghijklmnop and gho_ABCDEFGH12"),
    "token ghp_[redacted] and gho_[redacted]",
  );
  assert.equal(
    redactText("github_pat_11ABCDEFG0123456789"),
    "github_pat_[redacted]",
  );
  assert.equal(
    redactText("cbt_Ab-cdEfGh1234-ijklmnop and on"),
    "cbt_[redacted] and on",
    "a gateway token with a `-` in it goes whole",
  );
  assert.equal(redactText("key sk-abcdefghijklmnopqrst"), "key sk-[redacted]");
  assert.equal(redactText("AKIAABCDEFGHIJKLMNOP"), "AKIA[redacted]");
  assert.equal(
    redactText(
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
    ),
    "[redacted private key]",
  );
  assert.equal(
    redactText("-----BEGIN PRIVATE KEY-----\ncut short"),
    "[redacted private key]",
    "a key cut short is redacted to the end",
  );
  assert.equal(
    redactText("https://x.example/cb?code=abc&state=xyz&page=2"),
    "https://x.example/cb?code=[redacted]&state=[redacted]&page=2",
  );
  assert.equal(redactText("+const answer = 42;"), "+const answer = 42;");
  assert.equal(redactText(null), "");
  assert.equal(redactText(undefined), "");
});

// Made here, never written out: a key of the real shape in a file is what the credential scan refuses.
const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const body = (n: number, from = ALPHABET) =>
  Array.from({ length: n }, (_, i) => from[(i * 7) % from.length]).join("");
const upper = (n: number) => body(n, "A2C4E6G7I3K5M8OQ");
const hex = (n: number) => body(n, "0a1b2c3d4e5f6789");
const KEYS = [
  ["ghp_", body(36)],
  ["gho_", body(36)],
  ["ghs_", body(36)],
  ["github_pat_", `${body(22)}_${body(59)}`],
  ["cbt_", `${body(5)}-${body(20)}_${body(16)}`],
  ["sk-ant-", `api03-${body(40)}-${body(20)}`],
  ["sk-proj-", body(48)],
  ["sk-", body(48)],
  ["AKIA", upper(16)],
  ["ASIA", upper(16)],
  ["tskey-auth-", `${body(12)}-${body(32)}`],
  ["npm_", body(36)],
  ["xoxb-", `${hex(12)}-${body(24)}`],
  ["sk_live_", body(24)],
  ["whsec_", body(32)],
  ["cfut_", body(40)],
  ["AIza", body(35)],
  ["napi_", hex(44)],
  ["e2b_", hex(40)],
];

test("a credential in what an agent writes is redacted, in place, and the words around it are kept", () => {
  for (const [prefix, rest] of KEYS) {
    const key = prefix! + rest!;
    for (const [before, after] of [
      ["Use ", " for this."],
      ["`", "`"],
      ['{"token":"', '"}'],
      ["KEY=", "\nnext line"],
      ["", ""],
      ["(", ")."],
    ]) {
      assert.equal(
        redactCredentials(before + key + after),
        `${before}${prefix}[redacted]${after}`,
        prefix,
      );
    }
    assert.ok(
      redactCredentials(key).length <= key.length,
      `${prefix}: a text never grows`,
    );
    assert.equal(
      redactCredentials(redactCredentials(key)),
      redactCredentials(key),
      `${prefix}: redacting twice is redacting once`,
    );
  }
  const two = `${KEYS[0]!.join("")} and ${KEYS[5]!.join("")}`;
  assert.equal(redactCredentials(two), "ghp_[redacted] and sk-ant-[redacted]");
});

test("a private key is redacted whole, with or without its end, and the words after it are kept", () => {
  const lines = [body(64), body(64), `${body(30)}==`];
  const begin = "-----BEGIN RSA PRIVATE KEY-----";
  const end = "-----END RSA PRIVATE KEY-----";
  assert.equal(
    redactCredentials(
      `here:\n${[begin, ...lines, end].join("\n")}\nand that is all`,
    ),
    "here:\n[redacted private key]\nand that is all",
  );
  assert.equal(
    redactCredentials(`"${[begin, ...lines, end].join("\\n")}"`),
    '"[redacted private key]"',
    "as one line of JSON",
  );
  assert.equal(
    redactCredentials(
      `${[begin, ...lines].join("\n")}\n\nThe file stops there.`,
    ),
    "[redacted private key]\n\nThe file stops there.",
  );
  assert.equal(
    redactCredentials([begin, lines[0]].join("\n")),
    "[redacted private key]",
  );
  assert.equal(
    redactCredentials([begin, lines[0], "abcd", end, "ok"].join("\n")),
    "[redacted private key]\nok",
    "a last line that is all letters is the key's",
  );
  assert.equal(
    redactCredentials([begin, lines[0], "The file stops there."].join("\n")),
    "[redacted private key]\nThe file stops there.",
  );
});

test("what an agent ordinarily writes comes back as it was", () => {
  const SK = "sk-"; // apart, so the credential scan does not read these names as keys
  for (const text of [
    "Pass the bearer token in the Authorization header.",
    'curl -H "authorization: Bearer $BOARD_TOKEN" https://api.example.com/b',
    "The issues are at /issues?state=open&page=2, and the callback is /cb?code=abc&state=xyz",
    `pip install ${SK}learn-contrib-tools-for-tabular-data-2`,
    `.${SK}fading-circle-container-with-12-dots { color: red }`,
    "Tokens start with ghp_, cbt_, sk-ant- or npm_; set GITHUB_TOKEN=ghp_...",
    "In the docs it is written ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.",
    "export npm_config_store_dir=/cache and run npm_lifecycle_event",
    `Fixed in ${hex(40)} (image sha256:${hex(64)})`,
    "Run 3f2b8c1e-9a4d-4c7e-8b1f-0d5e6a7c9b21 finished; const risk_live_updates = true;",
    "A PEM file starts with -----BEGIN PRIVATE KEY----- and ends with -----END PRIVATE KEY-----, then a newline.",
    "It begins `-----BEGIN PRIVATE KEY-----`. The rest of this answer is about something else entirely.",
    "| a | b |\n|---|---|\n| `x_y` | [link](https://example.com/a_b-c?d=e#f) |\n",
    "Ünïcödé 🎉 stays",
    "",
  ]) {
    assert.equal(redactCredentials(text), text);
  }
  assert.equal(redactCredentials(null), "");
  assert.equal(redactCredentials(undefined), "");
});

test("a long text is read quickly, whatever it holds", () => {
  const started = performance.now();
  for (const unit of [
    "-----BEGIN PRIVATE KEY-----",
    "sk-",
    "xoxb-",
    "cbt_",
    "A".repeat(39) + "\n",
    "ghp_a ",
    "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(39) + "\n",
  ])
    settledText(
      redactCredentials(unit.repeat(Math.ceil(64_000 / unit.length))) +
        unit.repeat(2000),
    );
  redactCredentials(`-----BEGIN PRIVATE KEY-----\n${"A".repeat(64_000)}!`);
  redactCredentials(`sk-${"a-".repeat(32_000)}`);
  assert.ok(
    performance.now() - started < 2000,
    `${performance.now() - started} ms`,
  );
});

test("a text shown while it is written never shows part of a key, only ever grows, and holds back nothing else", () => {
  const pem = [
    "-----BEGIN PRIVATE KEY-----",
    body(64),
    body(64),
    `${body(30)}==`,
    "-----END PRIVATE KEY-----",
  ].join("\n");
  const show = (t: string) => redactCredentials(settledText(t));
  for (const secret of [...KEYS.map((k) => k.join("")), pem]) {
    const whole = `First ${secret} then the rest of it.`;
    let last = "";
    for (let i = 1; i <= whole.length; i++) {
      const shown = show(whole.slice(0, i));
      assert.ok(
        shown.startsWith(last),
        `it only grows: ${JSON.stringify(last)} -> ${JSON.stringify(shown)}`,
      );
      last = shown;
    }
    assert.equal(last, redactCredentials(whole));
    assert.ok(
      last.startsWith("First ") &&
        last.endsWith(" then the rest of it.") &&
        last.includes("[redacted"),
    );
  }
  for (const text of [
    "plain words",
    "a skeleton",
    "-----BEGIN PRIVATE KEY-----. The rest of this answer",
    "你好世界",
    "ends in a hash 3f2b8c1e",
    "",
  ])
    assert.equal(settledText(text), text);
  assert.equal(
    settledText("it is ghp_abc"),
    "it is ghp_",
    "a word that may become a key waits for what follows it",
  );
  assert.equal(settledText("it is ghp_abc and"), "it is ghp_abc and");
});
