// What may leave a pod in a diff or a log line (src/diff-safety.mjs): secret paths are withheld,
// credential-shaped text is redacted.
import test from "node:test";
import assert from "node:assert/strict";
import { isSecretPath, redactText } from "../src/diff-safety.mjs";

test("a path that looks like a secret is withheld, wherever it is; an ordinary file is not", () => {
  for (const p of [".env", ".env.local", "api/.env.production", ".npmrc", ".netrc", ".pgpass", "home/.ssh/id_ed25519", "id_rsa.pub", "certs/server.pem", "tls.key", "store.p12", "app.keystore", "aws-credentials.json", "config/credentials", "secrets.yml", "app/secret.json"]) {
    assert.equal(isSecretPath(p), true, p);
  }
  for (const p of ["README.md", "src/app.js", "envelope.js", "docs/environment.md", "keys.md", "src/env.ts", "", null, undefined]) {
    assert.equal(isSecretPath(p), false, String(p));
  }
});

test("credential-shaped text is redacted and the rest is kept", () => {
  assert.equal(redactText("Authorization: Bearer abc.def-123"), "Authorization: Bearer [redacted]");
  assert.equal(redactText("token ghp_abcdefghijklmnop and gho_ABCDEFGH12"), "token ghp_[redacted] and gho_[redacted]");
  assert.equal(redactText("github_pat_11ABCDEFG0123456789"), "github_pat_[redacted]");
  assert.equal(redactText("key sk-abcdefghijklmnopqrst"), "key sk-[redacted]");
  assert.equal(redactText("AKIAABCDEFGHIJKLMNOP"), "AKIA[redacted]");
  assert.equal(redactText("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----"), "[redacted private key]");
  assert.equal(redactText("-----BEGIN PRIVATE KEY-----\ncut short"), "[redacted private key]", "a key cut short is redacted to the end");
  assert.equal(redactText("https://x.example/cb?code=abc&state=xyz&page=2"), "https://x.example/cb?code=[redacted]&state=[redacted]&page=2");
  assert.equal(redactText("+const answer = 42;"), "+const answer = 42;");
  assert.equal(redactText(null), "");
  assert.equal(redactText(undefined), "");
});
